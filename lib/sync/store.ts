import { randomUUID } from "node:crypto";

import { and, eq, gt, inArray, ne, notInArray, sql } from "drizzle-orm";

import { embeddingsEnabled } from "@/lib/ai";
import { applyParticipation } from "@/lib/classify/participation";
import { wantsSummary } from "@/lib/classify/summary";
import type { Db } from "@/lib/db";
import {
  attachments,
  jobs,
  messages,
  senderAccounts,
  senders,
  threads,
  type Account,
} from "@/lib/db/schema";
import { parseGmailMessage, type ParsedMessage } from "@/lib/mail/mime";
import { rewriteCidImages } from "@/lib/mail/remote";

import { INITIAL_WINDOW_DAYS } from "./changes";
import type { GmailSyncPort } from "./gmail";
import { PRIORITY_LIVE, enqueueClassify, enqueueEmbed, enqueueSummary, enqueueWriteback } from "./jobs";
import { LABEL, initialBucket, isInbound, mirrorState, nextSeenAt, nextTrashedAt, starChange } from "./mirror";
import { accountProjectLabels, projectFromLabels } from "./projects";
import { linkTwins, reconcileGroup, starGroup } from "./twins";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type IngestResult =
  | { status: "skipped" }
  | { status: "gone"; threadId: string | null }
  | { status: "stored"; threadId: string; created: boolean; newMessages: number; classify: boolean };

type ThreadMessage = {
  date: Date;
  fromName: string | null;
  fromEmail: string;
  subject: string | null;
  isInbound: boolean;
  senderId: string | null;
};

const MAX_PARTICIPANTS = 3;

// Thread columns that follow from its messages, ordered oldest first.
export function deriveThreadFields(rows: ThreadMessage[]) {
  const sorted = [...rows].sort((a, b) => a.date.getTime() - b.date.getTime());
  const names: string[] = [];
  for (const m of sorted) {
    const name = m.isInbound ? m.fromName || m.fromEmail.split("@")[0] : "me";
    if (!names.includes(name)) names.push(name);
  }
  const firstInbound = sorted.find((m) => m.isInbound);
  const last = sorted.at(-1);
  return {
    subject: sorted.find((m) => m.subject)?.subject ?? null,
    lastMessageAt: last?.date ?? new Date(0),
    senderId: firstInbound?.senderId ?? null,
    participantsSummary:
      names.slice(0, MAX_PARTICIPANTS).join(", ") + (names.length > MAX_PARTICIPANTS ? ` +${names.length - MAX_PARTICIPANTS}` : ""),
    hasInbound: Boolean(firstInbound),
    // The user wrote in it (a reply, a forward): participation beats the screener.
    hasOutbound: sorted.some((m) => !m.isInbound),
  };
}

function domainOf(email: string) {
  return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
}

async function upsertSender(tx: Tx, accountId: string, m: ParsedMessage): Promise<string> {
  const [row] = await tx
    .insert(senders)
    .values({ email: m.from.email, domain: domainOf(m.from.email), displayName: m.from.name, firstSeenAt: m.date })
    .onConflictDoUpdate({
      target: senders.email,
      set: {
        displayName: sql`coalesce(${senders.displayName}, excluded.display_name)`,
        firstSeenAt: sql`least(${senders.firstSeenAt}, excluded.first_seen_at)`,
      },
    })
    .returning({ id: senders.id });
  await tx
    .insert(senderAccounts)
    .values({ senderId: row.id, accountId, seenCount: 1, lastSeenAt: m.date })
    .onConflictDoUpdate({
      target: [senderAccounts.senderId, senderAccounts.accountId],
      set: {
        seenCount: sql`${senderAccounts.seenCount} + 1`,
        lastSeenAt: sql`greatest(${senderAccounts.lastSeenAt}, excluded.last_seen_at)`,
      },
    });
  return row.id;
}

// A new thread gets one classify call, unless it joined a group the user already placed. With
// `classifyArchived` off (the full-history import), archived old mail keeps the bucket from Gmail's
// categories: no AI call, and with no classify job no writeback, so Gmail stays as it was.
export function shouldClassify(t: {
  created: boolean;
  joined: boolean;
  woken: boolean;
  hasInbound: boolean;
  trashed: boolean;
  spam: boolean;
  inGmailInbox: boolean;
  classifyArchived: boolean;
}): boolean {
  if (!t.created || t.joined || t.woken || !t.hasInbound || t.trashed || t.spam) return false;
  return t.classifyArchived || t.inGmailInbox;
}

// Old mail woken up in Gmail: a thread we never stored, reported because a label or a star changed
// on it, though its newest message is older than the first sync's window. It is history, not news:
// stored archived and read, never classified into a bucket view. The backfills import old mail on
// purpose and turn this off.
export function isWokenHistory(newest: Date | undefined, now: Date, windowDays = INITIAL_WINDOW_DAYS): boolean {
  return !!newest && newest.getTime() < now.getTime() - windowDays * 86_400_000;
}

// A reply: inbound mail newer than everything the thread held. Older mail filling in (a backfill
// meeting a thread sync already stored) is not one.
export function isReply(newestInbound: Date | undefined, lastMessageAt: Date | null | undefined): boolean {
  return !!newestInbound && (!lastMessageAt || newestInbound.getTime() > lastMessageAt.getTime());
}

// A queued writeback means our state is ahead of Gmail's; mirroring now would undo the user.
async function hasPendingWriteback(db: Db | Tx, threadId: string) {
  const [row] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.dedupeKey, `writeback:${threadId}`),
        inArray(jobs.status, ["pending", "running"]),
      ),
    )
    .limit(1);
  return Boolean(row);
}

// Bring one Gmail thread into Postgres: new messages in full, label state for the rest.
export async function ingestThread(
  db: Db,
  gmail: GmailSyncPort,
  account: Pick<Account, "id" | "email">,
  gmailThreadId: string,
  now = new Date(),
  {
    classifyPriority = PRIORITY_LIVE,
    classifyArchived = true,
    quietOldMail = true,
  }: { classifyPriority?: number; classifyArchived?: boolean; quietOldMail?: boolean } = {},
): Promise<IngestResult> {
  const [existing] = await db
    .select({ id: threads.id, bucket: threads.bucket, lastMessageAt: threads.lastMessageAt, seenAt: threads.seenAt, starredAt: threads.starredAt, projectId: threads.projectId, trashed: threads.trashed, trashedAt: threads.trashedAt })
    .from(threads)
    .where(and(eq(threads.accountId, account.id), eq(threads.gmailThreadId, gmailThreadId)));

  const remote = await gmail.getThreadLabels(gmailThreadId);
  if (!remote) {
    // Deleted forever in Gmail. Keep our copy, out of sight.
    if (existing) await db.update(threads).set({ trashed: true, trashedAt: nextTrashedAt(true, existing, now) }).where(eq(threads.id, existing.id));
    return { status: "gone", threadId: existing?.id ?? null };
  }

  const live = remote.messages.filter((m) => !m.labelIds.includes(LABEL.draft));
  if (live.length === 0) return { status: "skipped" };

  const local = existing
    ? await db
        .select({ id: messages.id, gmailMessageId: messages.gmailMessageId, gmailLabels: messages.gmailLabels })
        .from(messages)
        .where(eq(messages.threadId, existing.id))
    : [];
  const localById = new Map(local.map((m) => [m.gmailMessageId, m]));

  const fetched: ParsedMessage[] = [];
  for (const m of live) {
    if (localById.has(m.id)) continue;
    const full = await gmail.getMessage(m.id);
    if (full) fetched.push(parseGmailMessage(full));
  }

  const liveIds = live.map((m) => m.id);
  const inGmailInbox = live.some((m) => m.labelIds.includes(LABEL.inbox));
  // Old mail archived in Gmail stays archived here, whichever bucket its categories give it.
  const archivedHistory = !classifyArchived && !inGmailInbox;
  // A project label put on in Gmail moves the thread into that project; taken off, out of it.
  const labelProject = projectFromLabels(
    live.flatMap((m) => m.labelIds),
    await accountProjectLabels(db, account.id),
    existing?.projectId ?? null,
  );
  const project = labelProject === undefined ? (existing?.projectId ?? null) : labelProject;
  const mirror = mirrorState(
    live.map((m) => m.labelIds),
    existing?.bucket ?? initialBucket(live.flatMap((m) => m.labelIds)),
    !!project,
  );
  // Before the stored labels are updated below.
  const star = starChange(existing ? local.map((m) => m.gmailLabels) : null, live.map((m) => m.labelIds));
  const newest = fetched.reduce<Date | undefined>((max, m) => (!max || m.date > max ? m.date : max), undefined);
  const woken = quietOldMail && !existing && isWokenHistory(newest, now);

  return db.transaction(async (tx) => {
    const parsed = fetched.map((m) => ({
      m,
      inbound: isInbound(m.labelIds, m.from.email, account.email),
    }));
    const senderIds = new Map<string, string>();
    for (const { m, inbound } of parsed) {
      if (inbound) senderIds.set(m.gmailMessageId, await upsertSender(tx, account.id, m));
    }

    let threadId = existing?.id;
    let created = false;
    if (!threadId) {
      const first = parsed.map((p) => p.m).sort((a, b) => a.date.getTime() - b.date.getTime())[0];
      const bucket = initialBucket(live.flatMap((m) => m.labelIds));
      const [row] = await tx
        .insert(threads)
        .values({
          accountId: account.id,
          gmailThreadId,
          subject: first?.subject ?? null,
          lastMessageAt: first?.date ?? now,
          bucket,
          archived: woken || archivedHistory || (mirror.archived ?? false),
          trashed: mirror.trashed,
          trashedAt: nextTrashedAt(mirror.trashed, null, now),
          spam: mirror.spam,
          seenAt: woken ? now : nextSeenAt(mirror.unread, null, now),
          // A Gmail star on woken mail is kept as it is, not read as the owner starring it now.
          ...(woken && star === "star" ? { starredAt: now } : {}),
          ...(project ? { projectId: project, projectSource: "user" as const } : {}),
        })
        // Backfill and live sync can meet on the same new thread; the second one just joins it.
        .onConflictDoNothing()
        .returning({ id: threads.id });
      if (row) {
        threadId = row.id;
        created = true;
      } else {
        const [other] = await tx
          .select({ id: threads.id })
          .from(threads)
          .where(and(eq(threads.accountId, account.id), eq(threads.gmailThreadId, gmailThreadId)));
        threadId = other.id;
      }
    }

    let inserted = 0;
    let insertedInbound = 0;
    for (const { m, inbound } of parsed) {
      const files = m.attachments.map((a) => ({ ...a, id: randomUUID() }));
      const byContentId = new Map(
        files.flatMap((f) => (f.contentId ? [[f.contentId.toLowerCase(), f.id] as const] : [])),
      );
      const html = m.htmlSanitized && byContentId.size ? rewriteCidImages(m.htmlSanitized, byContentId) : m.htmlSanitized;
      const [row] = await tx
        .insert(messages)
        .values({
          threadId,
          accountId: account.id,
          gmailMessageId: m.gmailMessageId,
          senderId: senderIds.get(m.gmailMessageId) ?? null,
          fromEmail: m.from.email,
          fromName: m.from.name,
          to: m.to,
          cc: m.cc,
          bcc: m.bcc,
          subject: m.subject,
          date: m.date,
          snippet: m.snippet,
          htmlSanitized: html,
          text: m.text,
          isInbound: inbound,
          gmailLabels: m.labelIds,
          headers: m.headers,
        })
        .onConflictDoNothing()
        .returning({ id: messages.id });
      if (row) inserted++;
      if (row && inbound) insertedInbound++;
      if (row && files.length > 0) {
        await tx.insert(attachments).values(files.map((f) => ({ ...f, messageId: row.id })));
      }
    }

    // Label changes on messages we already have.
    for (const m of live) {
      const known = localById.get(m.id);
      if (known && known.gmailLabels.join(",") !== m.labelIds.join(",")) {
        await tx.update(messages).set({ gmailLabels: m.labelIds }).where(eq(messages.id, known.id));
      }
    }
    // Deleted forever in Gmail, or turned back into a draft.
    if (existing && local.length > 0) {
      await tx
        .delete(messages)
        .where(and(eq(messages.threadId, threadId), notInArray(messages.gmailMessageId, liveIds)));
    }

    const all = await tx
      .select({
        date: messages.date,
        fromName: messages.fromName,
        fromEmail: messages.fromEmail,
        subject: messages.subject,
        isInbound: messages.isInbound,
        senderId: messages.senderId,
      })
      .from(messages)
      .where(eq(messages.threadId, threadId));
    const derived = deriveThreadFields(all);

    const pending = !created && (await hasPendingWriteback(tx, threadId));
    const mirrored =
      created || pending
        ? {}
        : {
            ...(mirror.archived === undefined ? {} : { archived: mirror.archived }),
            trashed: mirror.trashed,
            trashedAt: nextTrashedAt(mirror.trashed, existing, now),
            spam: mirror.spam,
            seenAt: nextSeenAt(mirror.unread, existing?.seenAt ?? null, now),
            ...(labelProject === undefined ? {} : { projectId: labelProject, projectSource: labelProject ? ("user" as const) : null }),
          };

    await tx
      .update(threads)
      .set({
        subject: derived.subject,
        lastMessageAt: derived.lastMessageAt,
        senderId: derived.senderId,
        participantsSummary: derived.participantsSummary,
        ...mirrored,
      })
      .where(eq(threads.id, threadId));

    if (derived.hasOutbound && derived.hasInbound) await applyParticipation(tx, threadId);

    // A copy of a conversation another account already holds joins it, and a new copy takes the
    // state the user gave the others instead of being classified again.
    const link = inserted > 0 ? await linkTwins(tx, threadId) : null;
    const reconciled =
      link?.linked && link.groupId ? await reconcileGroup(tx, link.groupId, { joining: created ? [threadId] : [], now }) : null;
    const joined = created && !!reconciled && reconciled.source !== threadId;

    // A reply ends a snooze early: the thread resurfaces where it would at the snooze's end, on every copy.
    if (existing && insertedInbound > 0) {
      const copies = link?.groupId ? eq(threads.groupId, link.groupId) : eq(threads.id, threadId);
      await tx.update(threads).set({ snoozedUntil: now }).where(and(copies, gt(threads.snoozedUntil, now)));
    }

    // A reply brings an archived thread back, on every copy. Gmail's INBOX label only says so for the
    // Inbox bucket; in a project or another bucket nothing else would.
    const newestInbound = parsed.reduce<Date | undefined>((max, p) => (p.inbound && (!max || p.m.date > max) ? p.m.date : max), undefined);
    if (existing && insertedInbound > 0 && isReply(newestInbound, existing.lastMessageAt)) {
      const copies = link?.groupId ? eq(threads.groupId, link.groupId) : eq(threads.id, threadId);
      const back = await tx
        .update(threads)
        .set({ archived: false })
        .where(and(copies, eq(threads.archived, true), eq(threads.trashed, false), eq(threads.spam, false), ne(threads.bucket, "out")))
        .returning({ id: threads.id, accountId: threads.accountId });
      for (const t of back) await enqueueWriteback(tx, t);
    }

    // A star added or removed in Gmail stars or unstars the whole group. Gmail never stars trash or spam here.
    if (star && !pending && !woken && !(star === "star" && (mirror.trashed || mirror.spam))) await starGroup(tx, threadId, star, now);

    // Out of Gmail's inbox too, or the next change on it would read the INBOX label as unarchiving it.
    if (woken && created && !joined && inGmailInbox) await enqueueWriteback(tx, { id: threadId, accountId: account.id });

    const classify = shouldClassify({
      created,
      joined,
      woken,
      hasInbound: derived.hasInbound,
      trashed: mirror.trashed,
      spam: mirror.spam,
      inGmailInbox,
      classifyArchived,
    });
    if (classify) await enqueueClassify(tx, { id: threadId, accountId: account.id }, classifyPriority);
    // A new message in a known thread makes its summary stale.
    else if (existing && inserted > 0 && derived.hasInbound && wantsSummary(existing.bucket) && !mirror.spam) {
      await enqueueSummary(tx, { id: threadId, accountId: account.id }, classifyPriority);
    }
    if (inserted > 0 && embeddingsEnabled() && !mirror.spam && !mirror.trashed) {
      await enqueueEmbed(tx, { id: threadId, accountId: account.id }, PRIORITY_LIVE);
    }

    return { status: "stored" as const, threadId, created, newMessages: parsed.length, classify };
  });
}
