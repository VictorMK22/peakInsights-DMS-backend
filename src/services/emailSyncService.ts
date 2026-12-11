import crypto from "crypto";
import {
  bodyHasInlineImageRefs,
  hasUnresolvedInlineImages,
  planSyncedAttachments,
} from "./emailAttachmentService";
import {
  EmailIntegrationModel,
  IEmailIntegration,
  getAccessToken,
  getRefreshToken,
  setTokens,
} from "../models/EmailIntegration";
import { ClientModel } from "../models/Client";
import { ClientEmailModel } from "../models/ClientEmail";
import { User } from "../models/User";
import { EmailLog } from "../models/EmailLog";
import { uploadBufferToS3, isS3Configured } from "./s3Storage";
import { getCompanyGroupAddress } from "./emailService";
import { findHubOriginal, isHubAddress } from "./hubMailService";
import {
  refreshZohoAccessToken,
  listFolders,
  listMessages,
  getMessageContent,
  listMessageAttachments,
  downloadAttachment,
  downloadInlineImage,
  ZohoMessageSummary,
} from "./zohoMailService";

const MAX_SYNCED_ATTACHMENTS = 10;
// Images embedded in the body (signatures etc.) have their own allowance so
// they never crowd out the real attachments.
const MAX_SYNCED_INLINE_IMAGES = 10;
const MAX_SYNCED_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Refreshes the stored access token if it's expired or about to be. */
async function ensureFreshToken(
  integration: IEmailIntegration,
): Promise<string> {
  const fiveMinutesFromNow = Date.now() + 5 * 60 * 1000;
  if (integration.tokenExpiresAt.getTime() > fiveMinutesFromNow) {
    return getAccessToken(integration);
  }
  const refreshed = await refreshZohoAccessToken(getRefreshToken(integration));
  setTokens(
    integration,
    refreshed.access_token,
    // Zoho doesn't always return a new refresh token on refresh — keep the old one if so
    refreshed.refresh_token || getRefreshToken(integration),
    refreshed.expires_in,
  );
  await integration.save();
  return refreshed.access_token;
}

/** Extracts the "other party" email address from a message, given which
 *  folder it came from (Inbox = client is the sender, Sent = client is
 *  the recipient). Handles Zoho's "Name <email>" formatting. */
function extractCounterpartEmail(raw: string): string {
  const match = raw.match(/<([^>]+)>/);
  return (match ? match[1] : raw).trim().toLowerCase();
}

/** Every address in a header like `"A" <a@x.com>, b@y.com` (lower-cased). */
function extractAllEmails(raw: string): string[] {
  return [
    ...new Set(
      (raw.match(/[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) ?? []).map((e) =>
        e.toLowerCase(),
      ),
    ),
  ];
}

/** Content fingerprint for a CLIENT email. The same message reaches every
 *  connected mailbox it was addressed to (e.g. a client replying to one
 *  accountant with two colleagues Cc'd) under a different provider message id
 *  in each, so this — not the provider id — is what keeps it logged once.
 *  Rounded to the minute because the copies' receive times can differ slightly. */
function computeClientDedupeKey(
  clientId: unknown,
  direction: "inbound" | "outbound",
  subject: string,
  epochMs: number,
): string {
  const normalized = [
    String(clientId),
    direction,
    subject.trim().toLowerCase(),
    Math.floor(epochMs / 60000),
  ].join("::");
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

/** Content fingerprint used to dedupe an internal staff-to-staff email
 *  that may get synced independently from both participants' mailboxes.
 *  Rounds the timestamp to the minute since the two copies of the same
 *  message can have slightly different stored receivedTime values. */
function computeInternalDedupeKey(
  participantEmails: string[],
  subject: string,
  epochMs: number,
): string {
  const normalized = [
    [...participantEmails]
      .map((e) => e.toLowerCase())
      .sort()
      .join("|"),
    subject.trim().toLowerCase(),
    Math.floor(epochMs / 60000),
  ].join("::");
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

/** Content fingerprint that identifies the MESSAGE itself, not whose mailbox it
 *  was read from. An email sent to a company/group address lands in every
 *  member's mailbox under a different provider id, but with the same sender,
 *  recipients, subject and send time — so all those copies share this key and
 *  are logged once instead of once per member. (The pair-based key above
 *  includes the mailbox owner, which is what used to split one group email
 *  into one row per recipient.) */
function computeMessageDedupeKey(msg: ZohoMessageSummary): string {
  const recipients = new Set([
    ...extractAllEmails(msg.toAddress),
    ...extractAllEmails(msg.ccAddress ?? ""),
  ]);
  const normalized = [
    extractAllEmails(msg.fromAddress).join("|"),
    [...recipients].sort().join("|"),
    msg.subject.trim().toLowerCase(),
    // sentTime is the sender's own timestamp, identical in every copy;
    // receivedTime can differ slightly per mailbox, hence the minute rounding.
    Math.floor(Number(msg.sentTime ?? msg.receivedTime) / 60000),
  ].join("::");
  return crypto.createHash("sha256").update(`msg::${normalized}`).digest("hex");
}

/** When the message really arrived, as epoch ms.
 *
 *  NOT Zoho's `sentDateInGMT`: despite its name it is shifted by the mailbox
 *  account's timezone offset (for a US-Pacific account it reads 8 hours AHEAD),
 *  which put emails in the future and made the same message carry a different
 *  time in each mailbox. `receivedTime` is the real UTC instant. Never returns
 *  a time later than now, so a bad value can't produce a future-dated email. */
function deliveredAtMs(msg: ZohoMessageSummary): number {
  const t = Number(msg.receivedTime);
  return Number.isFinite(t) ? Math.min(t, Date.now()) : Date.now();
}

// Copies of one message (hub-sent row, sender's Sent copy, each recipient's
// Inbox copy) are stamped seconds apart, never hours.
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
const escapeRegexSync = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Finds an email we already logged for this same message, however it got
 *  there. The exact-fingerprint check misses mail sent from the hub itself
 *  (those rows have no fingerprint, so the sync logged the delivered copy a
 *  second time) and copies whose timestamps differ between mailboxes. Same
 *  sender + same subject + close in time + at least one shared address. */
async function findLoggedCopy(opts: {
  senderId: unknown;
  subject: string;
  whenMs: number;
  addresses: string[]; // To + Cc of the message, plus the mailbox owner
  excludeId?: unknown; // ignore this row (used to look for a rival of a row just saved)
  olderThanId?: string; // only rows with a lower _id (the race winner is the lowest)
}): Promise<LoggedEmailRef | null> {
  const win = {
    $gte: new Date(opts.whenMs - DUPLICATE_WINDOW_MS),
    $lte: new Date(opts.whenMs + DUPLICATE_WINDOW_MS),
  };
  const candidates = await EmailLog.find({
    parentId: null,
    senderId: opts.senderId,
    ...(opts.excludeId ? { _id: { $ne: opts.excludeId } } : {}),
    subject: new RegExp(`^${escapeRegexSync(opts.subject.trim())}$`, "i"),
    // createdAt too: rows synced before the timestamp fix carry a shifted sentAt.
    $or: [{ sentAt: win }, { createdAt: win }],
  })
    .select("senderId receiverId isRead toEmail toAddresses ccEmails")
    .limit(20);

  const wanted = new Set(opts.addresses.map((a) => a.toLowerCase()));
  return (
    candidates.find((c) =>
      (!opts.olderThanId || String(c._id) < opts.olderThanId) &&
      [c.toEmail, ...(c.toAddresses ?? []), ...(c.ccEmails ?? [])].some((a) =>
        wanted.has(String(a).toLowerCase()),
      ),
    ) ?? null
  );
}

/** An announcement sent from the hub is ALREADY stored once per recipient (each
 *  with their own read state and reply thread). It also goes out as one real
 *  email to the company group address, and the group fans a copy into every
 *  member's mailbox — "<Sender> via PeakInsights Hub", sent FROM the group
 *  address. The sync used to log that fanned-out copy as a brand-new email
 *  (its sender looks like the hub's shared address, so it never matched the
 *  announcement's real sender), giving everyone the same minutes twice.
 *
 *  This recognises that copy and returns the announcement row it belongs to, so
 *  the caller can skip it. Matches only on the group address, the subject and
 *  the send time, never on who the sender is. */
async function findBroadcastCopy(
  integration: IEmailIntegration,
  msg: ZohoMessageSummary,
): Promise<LoggedEmailRef | null> {
  const group = getCompanyGroupAddress().trim().toLowerCase();
  if (!group) return null;
  const involved = [
    ...extractAllEmails(msg.fromAddress),
    ...extractAllEmails(msg.toAddress),
    ...extractAllEmails(msg.ccAddress ?? ""),
  ];
  if (!involved.includes(group)) return null;

  const whenMs = deliveredAtMs(msg);
  const win = {
    $gte: new Date(whenMs - DUPLICATE_WINDOW_MS),
    $lte: new Date(whenMs + DUPLICATE_WINDOW_MS),
  };
  const uid = integration.userId;
  return EmailLog.findOne({
    parentId: null,
    broadcastId: { $exists: true },
    // This mailbox's owner either received the announcement or sent it.
    $or: [{ receiverId: uid }, { senderId: uid }],
    subject: new RegExp(`^${escapeRegexSync(msg.subject.trim())}$`, "i"),
    $and: [{ $or: [{ sentAt: win }, { createdAt: win }] }],
  }).select("senderId receiverId isRead");
}

/** Plain-text preview of an HTML email body: drops <style>/<script>/<head>,
 *  strips tags, decodes common entities, collapses whitespace. */
function htmlToPreview(html: string, max = 200): string {
  return html
    .replace(/<(style|script|head|title)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li)>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export interface SyncResult {
  messagesFound: number;
  messagesSynced: number;
  /** Older emails that just got their attachments filled in by the backfill. */
  attachmentsRestored?: number;
  /** True while the backfill still has older emails left to check (sync again to continue). */
  backfillPending?: boolean;
}

async function syncOneMailbox(
  integration: IEmailIntegration,
  opts: { backfillUntil?: number; deadline?: number } = {},
): Promise<SyncResult> {
  // When this mailbox must stop starting new work (epoch ms). Keeps a run
  // inside the function's time limit; whatever is left resumes next run.
  const deadline = opts.deadline ?? Date.now() + SYNC_TIME_BUDGET_MS;
  const accessToken = await ensureFreshToken(integration);
  const accountId = integration.providerAccountId;

  // Two lookups: known clients (external comms) and known staff (internal
  // comms). They decide HOW a message is filed. Inbox mail that matches
  // neither is still pulled in, as mail from an outside sender, so the hub
  // inbox mirrors the Zoho inbox.
  // A client can have several addresses (CEO, manager, HR…) — mail to or from
  // any of them belongs to the same client thread.
  const clients = await ClientModel.find({
    $or: [
      { email: { $exists: true, $ne: "" } },
      { "additionalEmails.0": { $exists: true } },
    ],
  }).select("email additionalEmails");
  const clientByEmail = new Map<string, (typeof clients)[number]["_id"]>();
  for (const c of clients) {
    if (c.email) clientByEmail.set(String(c.email).toLowerCase(), c._id);
    for (const a of c.additionalEmails ?? [])
      if (a.email && !clientByEmail.has(a.email.toLowerCase()))
        clientByEmail.set(a.email.toLowerCase(), c._id);
  }

  const staff = await User.find({
    _id: { $ne: integration.userId },
    email: { $exists: true, $ne: "" },
  }).select("email name");
  const staffByEmail = new Map(
    staff.map((s) => [String(s.email).toLowerCase(), s._id]),
  );

  let messagesFound = 0;
  let messagesSynced = 0;

  const folders = await listFolders(accessToken, accountId);
  const inbox = folders.find((f) =>
    /inbox/i.test(f.folderType || f.folderName),
  );
  const sent = folders.find((f) => /sent/i.test(f.folderType || f.folderName));

  const sinceEpochMs =
    integration.lastSyncedAt?.getTime() ??
    Date.now() - 30 * 24 * 60 * 60 * 1000; // first run: last 30 days
  let newestSeen = sinceEpochMs;
  // If a run stops early (budget below), the cursor must not move past the
  // first message it didn't get to, or that mail would never be picked up.
  let cursorCap = Number.POSITIVE_INFINITY;

  const targets: { folderId: string; direction: "inbound" | "outbound" }[] = [];
  if (inbox) targets.push({ folderId: inbox.folderId, direction: "inbound" });
  if (sent) targets.push({ folderId: sent.folderId, direction: "outbound" });

  for (const target of targets) {
    let messages: ZohoMessageSummary[] = [];
    try {
      messages =
        target.direction === "inbound"
          ? // The inbox carries every email now, so page through it rather
            // than trusting one page to hold everything since the last sync.
            await listSincePaged(
              accessToken,
              accountId,
              target.folderId,
              sinceEpochMs,
            )
          : await listMessages(
              accessToken,
              accountId,
              target.folderId,
              sinceEpochMs,
            );
      // Oldest first, so stopping early leaves only newer mail for next run.
      messages.sort((a, b) => Number(a.receivedTime) - Number(b.receivedTime));
    } catch (err) {
      console.error(
        `Zoho sync: failed to list messages for ${integration.emailAddress} (${target.direction}):`,
        err,
      );
      continue;
    }

    for (const msg of messages) {
      // An outgoing email can have several recipients (To + Cc) and the
      // client may be any of them — not just the first. Look at all of them,
      // preferring a client over a colleague, so no client email is missed.
      const candidates =
        target.direction === "inbound"
          ? extractAllEmails(msg.fromAddress)
          : [
              ...extractAllEmails(msg.toAddress),
              ...extractAllEmails(msg.ccAddress ?? ""),
            ];
      const counterpart =
        candidates.find((a) => clientByEmail.has(a)) ??
        candidates.find((a) => staffByEmail.has(a)) ??
        extractCounterpartEmail(
          target.direction === "inbound" ? msg.fromAddress : msg.toAddress,
        );

      const clientId = clientByEmail.get(counterpart);
      const staffUserId = staffByEmail.get(counterpart);

      if (!clientId && !staffUserId) {
        // Not a client or a colleague. Outgoing mail to strangers stays out of
        // the hub; anything RECEIVED in the inbox is brought in.
        if (target.direction !== "inbound") continue;
        if (!counterpart || counterpart === integration.emailAddress.toLowerCase())
          continue;
        // Each new email costs a content (+ attachment) download. Out of
        // time? Stop here and resume from this message on the next run.
        if (Date.now() >= deadline) {
          cursorCap = Math.min(cursorCap, Number(msg.receivedTime) - 1);
          break;
        }
        messagesFound++;
        const created = await syncExternalInboundMessage(
          integration,
          target.folderId,
          msg,
          counterpart,
          accessToken,
          accountId,
        );
        if (created) messagesSynced++;
        newestSeen = Math.max(newestSeen, Number(msg.receivedTime));
        continue;
      }

      messagesFound++;
      let wasLogged = false;
      if (clientId) {
        wasLogged = await syncClientMessage(
          integration,
          target.direction,
          target.folderId,
          msg,
          counterpart,
          clientId,
          accessToken,
          accountId,
        );
      } else if (staffUserId) {
        wasLogged = await syncInternalMessage(
          integration,
          target.direction,
          target.folderId,
          msg,
          counterpart,
          staffUserId,
          accessToken,
          accountId,
        );
      }
      if (wasLogged) messagesSynced++;

      newestSeen = Math.max(newestSeen, Number(msg.receivedTime));
    }
  }

  // One-time catch-up of older outside-sender mail (see backfillExternalInbox).
  // Runs after new mail so it never delays it; resumes next run if unfinished.
  if (
    inbox &&
    (integration.externalBackfillVersion ?? 0) < EXTERNAL_BACKFILL_VERSION
  ) {
    try {
      const bf = await backfillExternalInbox(
        integration,
        accessToken,
        accountId,
        inbox.folderId,
        clientByEmail,
        staffByEmail,
        deadline,
      );
      messagesSynced += bf.created;
      if (bf.complete) {
        integration.externalBackfillVersion = EXTERNAL_BACKFILL_VERSION;
      }
    } catch (err) {
      console.error(
        `Zoho sync: older-mail backfill failed for ${integration.emailAddress}:`,
        err,
      );
    }
  }

  // Keep read state and the real To line in step with Zoho. Best-effort.
  if (inbox) {
    try {
      await reconcileInboxState(integration, accessToken, accountId, inbox.folderId);
    } catch (err) {
      console.error(
        `Zoho sync: inbox state sync failed for ${integration.emailAddress}:`,
        err,
      );
    }
  }

  // One-time, automatic catch-up for internal emails synced before
  // attachments were supported. Best-effort: never fails the sync.
  let attachmentsRestored = 0;
  let backfillPending = false;
  try {
    const bf = await backfillInternalAttachments(
      integration,
      accessToken,
      accountId,
      targets,
      staffByEmail,
      clientByEmail,
      opts.backfillUntil,
    );
    attachmentsRestored = bf.restored;
    backfillPending = bf.pending;
  } catch (err) {
    console.error(
      `Zoho sync: attachment backfill failed for ${integration.emailAddress}:`,
      err,
    );
  }

  // Never park the cursor in the future, or new mail would be skipped until then.
  integration.lastSyncedAt = new Date(
    Math.min(newestSeen, cursorCap, Date.now()),
  );
  integration.status = "connected";
  integration.lastError = undefined;
  await integration.save();

  return {
    messagesFound,
    messagesSynced,
    attachmentsRestored,
    backfillPending,
  };
}

// ── Attachment backfill ───────────────────────────────────────────
// Internal emails synced before attachment support have none stored, and
// the normal incremental sync never looks at them again. This walks back
// through recent mail once per mailbox and fills them in. It is budgeted
// per run (serverless time limits) and resumes on the next sync until it
// has covered everything, then records the version it completed and stops.
// Bump BACKFILL_VERSION to make every mailbox and email be re-examined once
// (e.g. after fixing a bug in this logic) — older runs don't count.
// 3: re-run after S3-credential failures marked emails as given-up
// 4: re-run so emails whose inline images (signatures, pasted pictures) were
//    never fetched get them — earlier versions never asked Zoho for inline files
// 5: re-run — the lookup only matched the old pair-based dedupe key, so emails
//    stored under the message-level key were skipped even though the mailbox
//    was marked complete
// 6: client emails are now repaired too (they were skipped before)
const BACKFILL_VERSION = 6;
const BACKFILL_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const BACKFILL_MAX_FILLED_PER_RUN = 25;
const BACKFILL_TIME_BUDGET_MS = 25_000; // leave headroom under the serverless limit
const BACKFILL_MAX_PAGES = 6; // x50 messages per folder
const BACKFILL_MAX_ATTEMPTS = 3;

async function backfillInternalAttachments(
  integration: IEmailIntegration,
  accessToken: string,
  accountId: string,
  targets: { folderId: string; direction: "inbound" | "outbound" }[],
  staffByEmail: Map<string, unknown>,
  clientByEmail: Map<string, unknown>,
  hardDeadline?: number, // when many mailboxes sync in one run, the run-wide cutoff
): Promise<{ restored: number; pending: boolean }> {
  if ((integration.attachmentBackfillVersion ?? 0) >= BACKFILL_VERSION)
    return { restored: 0, pending: false };

  // Without S3 every download would fail and burn the retry attempts, so
  // wait (and say why) instead of giving up on the emails.
  if (!isS3Configured()) {
    console.warn(
      "Zoho backfill skipped: S3 is not configured (need AWS_REGION, S3_ACCESS_KEY, S3_SECRET_KEY, S3_BUCKET in this deployment's environment variables)",
    );
    return { restored: 0, pending: true };
  }

  const since = Date.now() - BACKFILL_WINDOW_MS;
  const deadline = Math.min(
    Date.now() + BACKFILL_TIME_BUDGET_MS,
    hardDeadline ?? Infinity,
  );
  // No time left in this run (other mailboxes used it) — try next sync.
  if (Date.now() >= deadline) return { restored: 0, pending: true };
  const stats = { scanned: 0, withFiles: 0, matched: 0, filled: 0, empty: 0, failed: 0 };
  let finished = true;

  outer: for (const target of targets) {
    for (let page = 0; page < BACKFILL_MAX_PAGES; page++) {
      const messages = await listMessages(
        accessToken,
        accountId,
        target.folderId,
        since,
        50,
        page * 50 + 1,
      );

      for (const msg of messages) {
        stats.scanned++;
        stats.withFiles++;
        const counterpart = extractCounterpartEmail(
          target.direction === "inbound" ? msg.fromAddress : msg.toAddress,
        );
        if (clientByEmail.has(counterpart)) {
          if (
            stats.filled + stats.failed >= BACKFILL_MAX_FILLED_PER_RUN ||
            Date.now() > deadline
          ) {
            finished = false;
            break outer;
          }
          const result = await repairClientEmailImages(
            accessToken,
            accountId,
            target.folderId,
            msg,
          );
          if (result !== "skipped") stats[result]++;
          // A failure must be retried, so don't mark the mailbox complete yet.
          if (result === "failed") finished = false;
          continue;
        }
        if (!staffByEmail.has(counterpart)) continue;

        const log = await EmailLog.findOne({
          // Emails are stored under the message-level key; only older rows
          // still carry the pair-based one. Looking up just the pair key meant
          // every newer email was skipped here — never repaired, yet the
          // mailbox was still marked "complete".
          dedupeKey: {
            $in: [
              computeMessageDedupeKey(msg),
              computeInternalDedupeKey(
                [integration.emailAddress, counterpart],
                msg.subject,
                Number(msg.receivedTime),
              ),
            ],
          },
          // $ne also matches emails that were never examined at all
          attachmentsBackfillVersion: { $ne: BACKFILL_VERSION },
        }).select("_id body attachments attachmentBackfillAttempts");
        if (!log) continue;
        // Inline images: emails synced before they were fetched have none (or
        // only their real files) stored, and their body still points at the
        // original, unreachable image. Zoho reports hasAttachment=false for a
        // signature-only message, so the body — not that flag — says whether
        // there is anything to fetch.
        const needsInline = hasUnresolvedInlineImages(
          log.body ?? "",
          (log.attachments ?? []) as any,
        );
        if (!msg.hasAttachment && !needsInline) continue;
        if (log.attachments?.length && !needsInline) continue;
        stats.matched++;

        if (
          stats.filled + stats.failed >= BACKFILL_MAX_FILLED_PER_RUN ||
          Date.now() > deadline
        ) {
          finished = false; // out of budget — pick up again on the next sync
          break outer;
        }

        try {
          // When the email already has its real files stored, fetch only the
          // inline images and add them — never re-download (and orphan) files.
          const alreadyHasFiles = !!log.attachments?.length;
          const attachments = await fetchAttachments(
            accessToken,
            accountId,
            target.folderId,
            msg,
            log.body ?? "",
            { inlineOnly: alreadyHasFiles },
          );
          // A clean answer — even "no files" — means we're done with this email.
          await EmailLog.updateOne(
            { _id: log._id },
            {
              $set: { attachmentsBackfillVersion: BACKFILL_VERSION },
              ...(attachments.length
                ? { $push: { attachments: { $each: attachments } } }
                : {}),
            },
          );
          attachments.length ? stats.filled++ : stats.empty++;
        } catch (err: any) {
          // Don't mark it checked on a failure — retry next sync, but give up
          // after a few attempts so one bad email can't block the rest.
          stats.failed++;
          const attempts = (log.attachmentBackfillAttempts ?? 0) + 1;
          await EmailLog.updateOne(
            { _id: log._id },
            {
              attachmentBackfillAttempts: attempts,
              ...(attempts >= BACKFILL_MAX_ATTEMPTS
                ? { attachmentsBackfillVersion: BACKFILL_VERSION }
                : {}),
            },
          );
          console.error(
            `Zoho backfill: attachments failed for "${msg.subject}" (attempt ${attempts}):`,
            err?.response?.status ?? "",
            err?.response?.data ?? err?.message ?? err,
          );
        }
      }

      // A short page means we've reached the end of the window.
      if (messages.length < 50) break;
    }
  }

  console.log(
    `Zoho backfill ${integration.emailAddress}: ${JSON.stringify(stats)} ${finished ? "— complete" : "— will continue next sync"}`,
  );
  if (finished) integration.attachmentBackfillVersion = BACKFILL_VERSION;
  return { restored: stats.filled, pending: !finished };
}

/** Fetches the embedded images of an already-synced client email that still shows broken ones. */
async function repairClientEmailImages(
  accessToken: string,
  accountId: string,
  folderId: string,
  msg: ZohoMessageSummary,
): Promise<"filled" | "empty" | "failed" | "skipped"> {
  const email = await ClientEmailModel.findOne({
    externalMessageId: msg.messageId,
    attachmentsBackfillVersion: { $ne: BACKFILL_VERSION },
  })
    .select("body attachments attachmentBackfillAttempts")
    .lean();
  if (!email) return "skipped";
  const existing = (email.attachments ?? []) as any[];
  if (!hasUnresolvedInlineImages(email.body, existing)) return "skipped";

  try {
    const fetched = await fetchAttachments(
      accessToken,
      accountId,
      folderId,
      msg,
      email.body,
      { inlineOnly: existing.length > 0 },
    );
    const merged = existing.map((a) => ({ ...a }));
    for (const file of fetched) {
      // Images stored before contentId was kept: label them instead of duplicating.
      const same = merged.find(
        (a) => !a.contentId && a.filename === file.filename && a.size === file.size,
      );
      if (same) same.contentId = file.contentId;
      else merged.push(file);
    }
    await ClientEmailModel.updateOne(
      { _id: email._id },
      { $set: { attachments: merged, attachmentsBackfillVersion: BACKFILL_VERSION } },
    );
    return fetched.length ? "filled" : "empty";
  } catch (err: any) {
    const attempts = (email.attachmentBackfillAttempts ?? 0) + 1;
    await ClientEmailModel.updateOne(
      { _id: email._id },
      {
        attachmentBackfillAttempts: attempts,
        ...(attempts >= BACKFILL_MAX_ATTEMPTS
          ? { attachmentsBackfillVersion: BACKFILL_VERSION }
          : {}),
      },
    );
    console.error(
      `Zoho backfill: images failed for client email "${msg.subject}" (attempt ${attempts}):`,
      err?.response?.status ?? err?.message ?? err,
    );
    return "failed";
  }
}

async function syncClientMessage(
  integration: IEmailIntegration,
  direction: "inbound" | "outbound",
  folderId: string,
  msg: ZohoMessageSummary,
  counterpart: string,
  clientId: any,
  accessToken: string,
  accountId: string,
): Promise<boolean> {
  // Idempotency: skip if we've already logged this exact message
  // (unique index also protects against a race, this just avoids
  // the extra failed insert + noisy error log).
  const dedupeKey = computeClientDedupeKey(
    clientId,
    direction,
    msg.subject,
    Number(msg.receivedTime),
  );
  const exists = await ClientEmailModel.exists({
    $or: [{ externalMessageId: msg.messageId }, { dedupeKey }],
  });
  if (exists) return false;

  let body = "";
  try {
    body = await getMessageContent(
      accessToken,
      accountId,
      folderId,
      msg.messageId,
    );
  } catch (err) {
    console.error(
      `Zoho sync: failed to fetch content for message ${msg.messageId}:`,
      err,
    );
  }

  const attachments = await syncAttachments(
    accessToken,
    accountId,
    folderId,
    msg,
    body,
  );

  try {
    await ClientEmailModel.create({
      clientId,
      authorId: integration.userId,
      direction,
      subject: msg.subject,
      body: body || "(no content)",
      fromEmail:
        direction === "inbound" ? counterpart : integration.emailAddress,
      toEmail:
        direction === "outbound" ? counterpart : integration.emailAddress,
      attachments,
      status: direction === "outbound" ? "sent" : "received",
      sentAt: new Date(Number(msg.receivedTime)),
      source: "external_sync",
      externalMessageId: msg.messageId,
      syncedFromUserId: integration.userId,
      dedupeKey,
    });
    return true;
  } catch (err: any) {
    // Duplicate key race (unique index) — safe to ignore
    if (err?.code !== 11000) {
      console.error(
        `Zoho sync: failed to save client message ${msg.messageId}:`,
        err,
      );
    }
    return false;
  }
}

type LoggedEmailRef = {
  _id: unknown;
  senderId?: unknown; // absent for mail from outside the hub
  receiverId?: unknown; // absent for a reply to someone outside the hub
  isRead?: boolean;
};

/**
 * An email we already have just turned up in another mailbox. Record what that
 * mailbox's owner adds: that they've read it, or that they're one more person
 * who received it (company/group address, extra To/Cc).
 */
async function recordMailboxOwner(
  log: LoggedEmailRef,
  userId: unknown,
  readInZoho: boolean,
): Promise<void> {
  const uid = String(userId);
  // Their own sent copy — nothing to add.
  if (String(log.senderId) === uid) return;

  // The recipient we logged it for: only their read state lives on isRead.
  if (String(log.receiverId) === uid) {
    if (readInZoho && !log.isRead) {
      await EmailLog.updateOne(
        { _id: log._id, isRead: false },
        { $set: { isRead: true, readAt: new Date() } },
      );
    }
    return;
  }

  // Another recipient of the same message. They go on the Cc list, which is
  // what gives each person their own inbox row and their own read state
  // (ccReadBy) without creating a second copy of the email.
  await EmailLog.updateOne({ _id: log._id } as any, {
    $addToSet: {
      ccIds: userId,
      ...(readInZoho ? { ccReadBy: userId } : {}),
    },
  } as any);
}

/**
 * Matches messages from a mailbox to the emails we already logged (by dedupe
 * key) and brings those up to date: fills in the real To line where it's
 * missing and — for inbox messages only, since a Sent copy is always "read" —
 * marks mail already opened in Zoho as read for the mailbox's owner. Only ever
 * goes read-ward. Returns how many emails changed.
 */
async function applyMailboxStateToLogs(
  uid: unknown,
  byKey: Map<string, ZohoMessageSummary>,
  isInbox: boolean,
): Promise<number> {
  const logs = await EmailLog.find({
    source: "external_sync",
    dedupeKey: { $in: [...byKey.keys()] },
  }).select("receiverId ccIds ccReadBy isRead dedupeKey toAddresses");

  const me = String(uid);
  const ops: any[] = [];
  for (const log of logs) {
    const msg = byKey.get(String(log.dedupeKey));
    if (!msg) continue;
    const set: Record<string, unknown> = {};
    const addToSet: Record<string, unknown> = {};

    if (log.toAddresses == null) set.toAddresses = extractAllEmails(msg.toAddress);

    if (isInbox && msg.isRead === true) {
      if (String(log.receiverId) === me) {
        if (!log.isRead) {
          set.isRead = true;
          set.readAt = new Date();
        }
      } else if (
        (log.ccIds ?? []).some((c) => String(c) === me) &&
        !(log.ccReadBy ?? []).some((c) => String(c) === me)
      ) {
        addToSet.ccReadBy = uid;
      }
    }

    const update: Record<string, unknown> = {};
    if (Object.keys(set).length) update.$set = set;
    if (Object.keys(addToSet).length) update.$addToSet = addToSet;
    if (Object.keys(update).length)
      ops.push({ updateOne: { filter: { _id: log._id }, update } });
  }
  if (ops.length) await EmailLog.bulkWrite(ops);
  return ops.length;
}

/**
 * Keeps emails already in the hub in step with the mailbox, from the newest
 * inbox messages (one API call per sync, skipped when there's nothing to do):
 *  - mail already opened in Zoho is marked read for this mailbox's owner (it
 *    only ever goes read-ward, never back to unread);
 *  - emails saved before we kept the real To line get it filled in.
 */
async function reconcileInboxState(
  integration: IEmailIntegration,
  accessToken: string,
  accountId: string,
  inboxFolderId: string,
): Promise<number> {
  const uid = integration.userId;
  const recent = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
  const [needsRead, needsTo] = await Promise.all([
    EmailLog.exists({
      source: "external_sync",
      $or: [
        { receiverId: uid, isRead: false },
        { ccIds: uid, ccReadBy: { $ne: uid } },
      ],
    }),
    EmailLog.exists({
      source: "external_sync",
      toAddresses: { $exists: false },
      sentAt: { $gte: recent },
      $or: [{ receiverId: uid }, { ccIds: uid }],
    }),
  ]);
  if (!needsRead && !needsTo) return 0;

  const messages = await listMessages(
    accessToken,
    accountId,
    inboxFolderId,
    0, // no "since" cut-off: this is about older mail, too
    200,
  );

  // Emails logged before the message-level key existed carry the old
  // pair-based key, so index every message under both.
  const byKey = new Map<string, ZohoMessageSummary>();
  for (const msg of messages) {
    byKey.set(computeMessageDedupeKey(msg), msg);
    byKey.set(
      computeInternalDedupeKey(
        [integration.emailAddress, extractCounterpartEmail(msg.fromAddress)],
        msg.subject,
        Number(msg.receivedTime),
      ),
      msg,
    );
  }
  if (!byKey.size) return 0;

  return applyMailboxStateToLogs(uid, byKey, true);
}

// Vercel Pro lets the API function run up to 300s (see vercel.json). A run
// stops starting new work after this much, leaving headroom to save state.
const SYNC_TIME_BUDGET_MS = 240_000;

// Older outside-sender mail is pulled in once per mailbox, going back this
// many days (override with EXTERNAL_BACKFILL_DAYS). Bump the version to make
// every mailbox do it again.
const EXTERNAL_BACKFILL_VERSION = 1;
const EXTERNAL_BACKFILL_DAYS = Number(process.env.EXTERNAL_BACKFILL_DAYS) || 90;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every message newer than `since`, newest page first, following Zoho's paging. */
async function listSincePaged(
  accessToken: string,
  accountId: string,
  folderId: string,
  since: number,
  maxPages = 25,
): Promise<ZohoMessageSummary[]> {
  const all: ZohoMessageSummary[] = [];
  for (let page = 0; page < maxPages; page++) {
    const batch = await listMessages(
      accessToken,
      accountId,
      folderId,
      since,
      200,
      1 + page * 200,
    );
    all.push(...batch);
    // listMessages drops anything not newer than `since`, so a short page
    // means we have reached the boundary.
    if (batch.length < 200) break;
    await sleep(200); // stay inside Zoho's rate limits
  }
  return all;
}

/**
 * One-time catch-up for inbox mail that arrived before outside senders were
 * synced. Only handles mail from senders who are not clients or colleagues
 * (that mail was always synced). Safe to repeat: already-stored emails are
 * recognised and skipped. Newest first, so if time runs out the most useful
 * mail is already in; returns complete=false and the next run continues.
 */
async function backfillExternalInbox(
  integration: IEmailIntegration,
  accessToken: string,
  accountId: string,
  inboxFolderId: string,
  clientByEmail: Map<string, unknown>,
  staffByEmail: Map<string, unknown>,
  deadline: number,
): Promise<{ created: number; complete: boolean }> {
  const cutoff = Date.now() - EXTERNAL_BACKFILL_DAYS * 24 * 60 * 60 * 1000;
  const messages = await listSincePaged(
    accessToken,
    accountId,
    inboxFolderId,
    cutoff,
    100, // up to 20,000 messages
  );
  messages.sort((a, b) => Number(b.receivedTime) - Number(a.receivedTime));

  const self = integration.emailAddress.toLowerCase();
  let created = 0;
  for (const msg of messages) {
    if (Date.now() >= deadline) return { created, complete: false };

    const candidates = extractAllEmails(msg.fromAddress);
    // From a client or colleague: the normal sync owns these.
    if (candidates.some((a) => clientByEmail.has(a) || staffByEmail.has(a)))
      continue;
    const sender = candidates[0] ?? extractCounterpartEmail(msg.fromAddress);
    if (!sender || sender === self) continue;

    if (
      await syncExternalInboundMessage(
        integration,
        inboxFolderId,
        msg,
        sender,
        accessToken,
        accountId,
      )
    )
      created++;
  }
  return { created, complete: true };
}

/**
 * An email in a connected inbox from someone who is neither a client nor a
 * colleague (suppliers, banks, newsletters, new enquiries…). It is stored
 * without a hub sender — `externalSender` carries who it came from — and is
 * delivered to the mailbox owner's hub inbox. Replying happens in Zoho.
 * Returns true when a new email was stored.
 */
async function syncExternalInboundMessage(
  integration: IEmailIntegration,
  folderId: string,
  msg: ZohoMessageSummary,
  senderEmail: string,
  accessToken: string,
  accountId: string,
): Promise<boolean> {
  const sentMs = deliveredAtMs(msg);
  // Same message-level key as internal mail: one email addressed to several
  // connected mailboxes is stored once and shared, not once per mailbox.
  const dedupeKey = computeMessageDedupeKey(msg);
  const readInZoho = msg.isRead === true;

  const existing = await EmailLog.findOne({ dedupeKey }).select(
    "senderId receiverId isRead",
  );
  if (existing) {
    await recordMailboxOwner(existing, integration.userId, readInZoho);
    return false;
  }

  // The group-address copy of an announcement sent from the hub: already stored.
  const announcement = await findBroadcastCopy(integration, msg);
  if (announcement) {
    await recordMailboxOwner(announcement, integration.userId, readInZoho);
    return false;
  }

  // The delivered copy of an email or reply sent from the hub: already stored.
  if (isHubAddress(senderEmail)) {
    const original = await findHubOriginal({
      ownerId: integration.userId,
      subject: msg.subject,
      whenMs: sentMs,
      senderName: msg.senderName,
    });
    if (original) {
      await recordMailboxOwner(original, integration.userId, readInZoho);
      return false;
    }
  }

  let body = "";
  try {
    body = await getMessageContent(
      accessToken,
      accountId,
      folderId,
      msg.messageId,
    );
  } catch (err) {
    console.error(
      `Zoho sync: failed to fetch content for message ${msg.messageId}:`,
      err,
    );
  }

  const attachments = await syncAttachments(
    accessToken,
    accountId,
    folderId,
    msg,
    body,
  );

  try {
    await EmailLog.create({
      receiverId: integration.userId,
      externalSender: {
        email: senderEmail,
        name: msg.senderName || undefined,
      },
      toEmail: integration.emailAddress,
      toAddresses: extractAllEmails(msg.toAddress),
      subject: msg.subject,
      body: body || "(no content)",
      bodyPreview: htmlToPreview(body || "(no content)"),
      status: "sent",
      isRead: readInZoho,
      readAt: readInZoho ? new Date() : undefined,
      sentAt: new Date(sentMs),
      lastMessageAt: new Date(sentMs),
      parentId: null,
      source: "external_sync",
      dedupeKey,
      attachments: attachments.length ? attachments : undefined,
    });
    return true;
  } catch (err: any) {
    if (err?.code === 11000) {
      // Another mailbox's sync stored the same message a moment ago — join it.
      const winner = await EmailLog.findOne({ dedupeKey }).select(
        "senderId receiverId isRead",
      );
      if (winner) await recordMailboxOwner(winner, integration.userId, readInZoho);
    } else {
      console.error(
        `Zoho sync: failed to save external message ${msg.messageId}:`,
        err,
      );
    }
    return false;
  }
}

async function syncInternalMessage(
  integration: IEmailIntegration,
  direction: "inbound" | "outbound",
  folderId: string,
  msg: ZohoMessageSummary,
  counterpart: string,
  otherUserId: any,
  accessToken: string,
  accountId: string,
): Promise<boolean> {
  const epochMs = Number(msg.receivedTime);
  const sentMs = deliveredAtMs(msg);
  const dedupeKey = computeMessageDedupeKey(msg);
  // Emails logged before the message-level key existed use the pair-based one.
  const legacyKey = computeInternalDedupeKey(
    [integration.emailAddress, counterpart],
    msg.subject,
    epochMs,
  );
  // Only a mailbox's owner can say whether THEY have read it, so Zoho's flag
  // counts for the inbox side. (Their Sent copy is always "read".)
  const readInZoho = direction === "inbound" && msg.isRead === true;

  const existing = await EmailLog.findOne({
    dedupeKey: { $in: [dedupeKey, legacyKey] },
  }).select("senderId receiverId isRead");
  if (existing) {
    await recordMailboxOwner(existing, integration.userId, readInZoho);
    return false;
  }

  // The group-address copy of an announcement sent from the hub: already stored.
  const announcement = await findBroadcastCopy(integration, msg);
  if (announcement) {
    await recordMailboxOwner(announcement, integration.userId, readInZoho);
    return false;
  }

  // Not seen by fingerprint — is it still a message we hold (sent from the hub,
  // or logged from another mailbox with a different timestamp)? Join it
  // instead of adding a second row.
  const loggedCopy = await findLoggedCopy({
    senderId: direction === "inbound" ? otherUserId : integration.userId,
    subject: msg.subject,
    whenMs: sentMs,
    addresses: [
      ...extractAllEmails(msg.toAddress),
      ...extractAllEmails(msg.ccAddress ?? ""),
      integration.emailAddress,
    ],
  });
  if (loggedCopy) {
    await recordMailboxOwner(loggedCopy, integration.userId, readInZoho);
    return false;
  }

  let body = "";
  try {
    body = await getMessageContent(
      accessToken,
      accountId,
      folderId,
      msg.messageId,
    );
  } catch (err) {
    console.error(
      `Zoho sync: failed to fetch content for message ${msg.messageId}:`,
      err,
    );
  }

  const attachments = await syncAttachments(
    accessToken,
    accountId,
    folderId,
    msg,
    body,
  );

  try {
    const created = await EmailLog.create({
      senderId: direction === "inbound" ? otherUserId : integration.userId,
      receiverId: direction === "inbound" ? integration.userId : otherUserId,
      toEmail:
        direction === "outbound" ? counterpart : integration.emailAddress,
      toAddresses: extractAllEmails(msg.toAddress),
      subject: msg.subject,
      body: body || "(no content)",
      bodyPreview: htmlToPreview(body || "(no content)"),
      status: "sent",
      isRead: readInZoho,
      readAt: readInZoho ? new Date() : undefined,
      sentAt: new Date(sentMs),
      lastMessageAt: new Date(sentMs),
      parentId: null,
      source: "external_sync",
      dedupeKey,
      attachments: attachments.length ? attachments : undefined,
    });

    // Race guard: two syncs running at the same moment (cron + the Sync button,
    // or two mailboxes) can both pass the check above and both insert. After
    // saving, look for a rival; the LOWEST _id wins, the other removes itself.
    const rival = await findLoggedCopy({
      senderId: created.senderId,
      subject: msg.subject,
      whenMs: sentMs,
      addresses: [
        ...extractAllEmails(msg.toAddress),
        ...extractAllEmails(msg.ccAddress ?? ""),
        integration.emailAddress,
      ],
      excludeId: created._id,
      olderThanId: String(created._id),
    });
    if (rival) {
      await EmailLog.deleteOne({ _id: created._id });
      await recordMailboxOwner(rival, integration.userId, readInZoho);
      return false;
    }
    return true;
  } catch (err: any) {
    if (err?.code === 11000) {
      // Another mailbox's sync logged the same message a moment ago (the
      // unique index caught the race). Join it instead of dropping out.
      const winner = await EmailLog.findOne({ dedupeKey }).select(
        "senderId receiverId isRead",
      );
      if (winner) await recordMailboxOwner(winner, integration.userId, readInZoho);
    } else {
      console.error(
        `Zoho sync: failed to save internal message ${msg.messageId}:`,
        err,
      );
    }
    return false;
  }
}

type SyncedAttachment = {
  filename: string;
  fileKey: string;
  size: number;
  mimeType: string;
  contentId?: string;
};

/** Downloads a message's attachments into S3. THROWS on failure so callers can tell "none" from "couldn't fetch". */
// Exported for unit tests.
export async function fetchAttachments(
  accessToken: string,
  accountId: string,
  folderId: string,
  msg: ZohoMessageSummary,
  body = "",
  opts: { inlineOnly?: boolean } = {},
): Promise<SyncedAttachment[]> {
  // Zoho often reports hasAttachment=false for messages whose only "attachment"
  // is an inline image (e.g. an email signature), so also look when the HTML
  // body points at inline images.
  if (!msg.hasAttachment && !bodyHasInlineImageRefs(body)) return [];
  const allMetas = await listMessageAttachments(
    accessToken,
    accountId,
    folderId,
    msg.messageId,
  );
  // Real files and inline images have separate caps; oversized files are
  // skipped rather than risk the serverless function timing out.
  const metas = planSyncedAttachments(
    allMetas,
    {
      maxFiles: MAX_SYNCED_ATTACHMENTS,
      maxInline: MAX_SYNCED_INLINE_IMAGES,
      maxBytes: MAX_SYNCED_ATTACHMENT_BYTES,
    },
    opts,
  );
  const results: SyncedAttachment[] = [];
  let inlineFailure: unknown;
  for (const meta of metas) {
    let buffer: Buffer;
    if (meta.inline) {
      // One broken signature image must not cost the email its real
      // attachments: skip it, and only report failure if nothing at all
      // could be stored (so the backfill knows to retry).
      try {
        buffer = await downloadInlineImage(
          accessToken,
          accountId,
          folderId,
          msg.messageId,
          meta.contentId ?? meta.attachmentId,
          meta.attachmentName,
        ).catch(() =>
          // Fall back to the ordinary attachment endpoint for this id.
          downloadAttachment(
            accessToken,
            accountId,
            folderId,
            msg.messageId,
            meta.attachmentId,
          ),
        );
      } catch (err) {
        inlineFailure = err;
        console.error(
          `Zoho sync: inline image "${meta.attachmentName}" of message ${msg.messageId} could not be downloaded:`,
          (err as any)?.response?.status ?? (err as any)?.message ?? err,
        );
        continue;
      }
    } else {
      buffer = await downloadAttachment(
        accessToken,
        accountId,
        folderId,
        msg.messageId,
        meta.attachmentId,
      );
    }
    const fileKey = await uploadBufferToS3(
      buffer,
      meta.attachmentName,
      meta.contentType,
    );
    results.push({
      filename: meta.attachmentName,
      fileKey,
      size: meta.attachmentSize,
      mimeType: meta.contentType,
      contentId: meta.contentId,
    });
  }
  if (inlineFailure && results.length === 0) throw inlineFailure;
  return results;
}

/** Best-effort wrapper used by the normal sync: a failure just means no attachments this time. */
async function syncAttachments(
  accessToken: string,
  accountId: string,
  folderId: string,
  msg: ZohoMessageSummary,
  body = "",
): Promise<SyncedAttachment[]> {
  try {
    return await fetchAttachments(accessToken, accountId, folderId, msg, body);
  } catch (err) {
    console.error(
      `Zoho sync: failed to sync attachments for message ${msg.messageId}:`,
      err,
    );
    return [];
  }
}

/**
 * One-off catch-up for emails older than the regular sync looks at (it only
 * checks the newest 200 inbox messages): pages back through each connected
 * mailbox's Inbox and Sent folders and fills in the real To line and read
 * state on emails already in the hub. Safe to re-run — it only fills gaps and
 * never creates, deletes or un-reads anything. Run from
 * scripts/backfillOldEmails.ts, not from the request/cron path.
 */
export async function backfillOldEmails(
  opts: { days?: number; maxPagesPerFolder?: number } = {},
): Promise<{
  mailboxes: number;
  failed: number;
  messagesScanned: number;
  emailsUpdated: number;
}> {
  const cutoff = Date.now() - (opts.days ?? 120) * 24 * 60 * 60 * 1000;
  const maxPages = opts.maxPagesPerFolder ?? 30; // 200 messages per page
  const integrations = await EmailIntegrationModel.find({
    status: { $ne: "disconnected" },
  });
  let failed = 0;
  let messagesScanned = 0;
  let emailsUpdated = 0;

  for (const integration of integrations) {
    try {
      const accessToken = await ensureFreshToken(integration);
      const accountId = integration.providerAccountId;
      const folders = await listFolders(accessToken, accountId);
      const inbox = folders.find((f) =>
        /inbox/i.test(f.folderType || f.folderName),
      );
      const sent = folders.find((f) =>
        /sent/i.test(f.folderType || f.folderName),
      );
      const targets = [
        ...(inbox ? [{ folder: inbox, isInbox: true }] : []),
        ...(sent ? [{ folder: sent, isInbox: false }] : []),
      ];

      for (const { folder, isInbox } of targets) {
        for (let page = 0; page < maxPages; page++) {
          const messages = await listMessages(
            accessToken,
            accountId,
            folder.folderId,
            0,
            200,
            1 + page * 200,
          );
          if (!messages.length) break;
          messagesScanned += messages.length;

          // Index each message under the message-level key and under every
          // pair-based key the older sync could have used for it.
          const byKey = new Map<string, ZohoMessageSummary>();
          for (const msg of messages) {
            byKey.set(computeMessageDedupeKey(msg), msg);
            const others = isInbox
              ? [extractCounterpartEmail(msg.fromAddress)]
              : [
                  ...extractAllEmails(msg.toAddress),
                  ...extractAllEmails(msg.ccAddress ?? ""),
                ];
            for (const other of others) {
              byKey.set(
                computeInternalDedupeKey(
                  [integration.emailAddress, other],
                  msg.subject,
                  Number(msg.receivedTime),
                ),
                msg,
              );
            }
          }
          emailsUpdated += await applyMailboxStateToLogs(
            integration.userId,
            byKey,
            isInbox,
          );

          const oldest = Math.min(...messages.map((m) => Number(m.receivedTime)));
          if (messages.length < 200 || oldest < cutoff) break;
          await sleep(300); // stay well inside Zoho's rate limits
        }
      }
    } catch (err) {
      failed++;
      console.error(`Backfill failed for ${integration.emailAddress}:`, err);
    }
  }

  return {
    mailboxes: integrations.length,
    failed,
    messagesScanned,
    emailsUpdated,
  };
}

/** Entry point called by the scheduled job (queue-backed or setInterval fallback). */
export async function syncAllConnectedMailboxes(): Promise<{
  mailboxesChecked: number;
  mailboxesFailed: number;
  messagesFound: number;
  messagesSynced: number;
}> {
  const integrations = await EmailIntegrationModel.find({
    status: { $ne: "disconnected" },
  });

  let mailboxesFailed = 0;
  let messagesFound = 0;
  let messagesSynced = 0;

  // The cron endpoint's time limit (300s on Vercel Pro) is shared by ALL
  // mailboxes. Attachment backfill is only allowed in the first 30s of the
  // run so it can never starve the normal "new mail" sync of later mailboxes.
  const backfillUntil = Date.now() + 30_000;
  const runDeadline = Date.now() + SYNC_TIME_BUDGET_MS;

  for (let i = 0; i < integrations.length; i++) {
    const integration = integrations[i];
    try {
      // Each mailbox gets an equal share of what time is left, so one with a
      // big backlog can't starve the rest (unused time rolls forward).
      const remaining = runDeadline - Date.now();
      const slice = Math.max(15_000, remaining / (integrations.length - i));
      const result = await syncOneMailbox(integration, {
        backfillUntil,
        deadline: Math.min(runDeadline, Date.now() + slice),
      });
      messagesFound += result.messagesFound;
      messagesSynced += result.messagesSynced;
    } catch (err: any) {
      mailboxesFailed++;
      console.error(`Zoho sync failed for ${integration.emailAddress}:`, err);
      integration.status = "error";
      integration.lastError = err?.message || "Unknown sync error";
      await integration.save().catch(() => undefined);
    }
  }

  const summary = {
    mailboxesChecked: integrations.length,
    mailboxesFailed,
    messagesFound,
    messagesSynced,
  };
  // On-success logging (everything else in this file only logs on error) —
  // without this, a Vercel log search after a cron run can't tell "ran
  // fine, nothing new" apart from "never actually ran".
  console.log("Zoho email sync summary:", summary);
  return summary;
}

/**
 * On-demand sync of ONE user's connected mailbox — powers the "Sync now"
 * button on the Emails page. The scheduled job only runs every ~10 minutes
 * (GitHub Actions cron), which is why the inbox could look stale.
 * Returns null if the user hasn't connected a mailbox.
 */
export async function syncMyMailbox(
  userId: string,
): Promise<SyncResult | null> {
  const integration = await EmailIntegrationModel.findOne({
    userId,
    status: { $ne: "disconnected" },
  });
  if (!integration) return null;
  try {
    // A person is waiting on the Sync button — keep it short; anything left
    // (a big backlog, the older-mail catch-up) carries on in the next run.
    return await syncOneMailbox(integration, {
      deadline: Date.now() + 40_000,
    });
  } catch (err: any) {
    integration.status = "error";
    integration.lastError = err?.message || "Unknown sync error";
    await integration.save().catch(() => undefined);
    throw err;
  }
}