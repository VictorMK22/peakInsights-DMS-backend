import mongoose from "mongoose";
import { ScheduledEmail, IScheduledEmail } from "../models/ScheduledEmail";
import { EmailLog } from "../models/EmailLog";
import { User } from "../models/User";
import {
  sendTrackedEmail,
  sendBroadcastEmail,
} from "./emailWorkflowService";
import { loadMailAttachments, MailAttachment } from "./emailAttachmentService";
import {
  isThreadParticipant,
  resolveReplyRecipients,
} from "./emailThreadService";
import { canSendTo } from "../controllers/messageController";
import { getTeamMembers, getUsersForTeamKeys } from "../utils/team";
import { createNotification } from "./notificationService";
import { deleteFromS3 } from "./s3Storage";

// ═════════════════════════════════════════════════════════════════
// SCHEDULED SEND
//
// Vercel functions are frozen the moment a response is sent, so nothing can
// "wait" until 8:00 tomorrow. Instead the email is stored in ScheduledEmail
// and an external scheduler calls POST /api/cron/send-scheduled-emails every
// minute (see routes/cron.ts); that run picks up everything that is due.
// ═════════════════════════════════════════════════════════════════

/** Earliest a user may schedule: guards against "now" and clock skew. */
export const MIN_SCHEDULE_LEAD_MS = 60 * 1000;
/** Furthest ahead an email may be scheduled. */
export const MAX_SCHEDULE_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;
/** Scheduled (not yet sent) emails one person may have waiting. */
export const MAX_PENDING_PER_USER = 50;
/** A claimed email stuck in "sending" this long is assumed to have died. */
export const STALE_SENDING_MS = 10 * 60 * 1000;

const GROUP_MAX_RECIPIENTS =
  Number(process.env.EMAIL_GROUP_MAX_RECIPIENTS ?? 50);

export type ScheduleTimeCheck =
  | { ok: true; date: Date }
  | { ok: false; message: string };

/** Validates a requested send time. Pure — takes `now` so it is testable. */
export function checkScheduleTime(
  raw: unknown,
  now: Date = new Date(),
): ScheduleTimeCheck {
  if (typeof raw !== "string" && !(raw instanceof Date)) {
    return { ok: false, message: "Choose when to send this email" };
  }
  const date = new Date(raw as string);
  if (Number.isNaN(date.getTime())) {
    return { ok: false, message: "That send time isn't a valid date" };
  }
  if (date.getTime() < now.getTime() + MIN_SCHEDULE_LEAD_MS) {
    return {
      ok: false,
      message: "Pick a time at least a minute from now",
    };
  }
  if (date.getTime() > now.getTime() + MAX_SCHEDULE_AHEAD_MS) {
    return {
      ok: false,
      message: "You can schedule an email at most one year ahead",
    };
  }
  return { ok: true, date };
}

/** "Jane", "Jane +2 more" — what the Scheduled list shows as the recipient. */
export function recipientLabelFor(names: string[], total = names.length) {
  if (names.length === 0) return `${total} people`;
  if (total <= 1) return names[0];
  return `${names[0]} +${total - 1} more`;
}

class DispatchError extends Error {
  emailLogId?: string;
  constructor(message: string, emailLogId?: string) {
    super(message);
    this.emailLogId = emailLogId;
  }
}

export interface DispatchResult {
  ok: boolean;
  error?: string;
  /** Set when delivery was attempted and failed (row is in Sent → Resend). */
  emailLogId?: string;
  note?: string;
}

const activeUserWithEmail = (id: unknown) =>
  User.findOne({
    _id: id,
    isActive: true,
    email: { $exists: true, $ne: "" },
  })
    .select("name email")
    .lean();

/** Cc'd people who are still active, still allowed, and have an address. */
async function resolveCc(senderId: string, role: string, ids: string[]) {
  const out: { _id: string; email: string }[] = [];
  for (const id of ids) {
    if (!mongoose.Types.ObjectId.isValid(id)) continue;
    const u = await activeUserWithEmail(id);
    if (!u) continue;
    const { allowed } = await canSendTo(senderId, role, id);
    if (allowed) out.push({ _id: String(u._id), email: u.email as string });
  }
  return out;
}

/** Sends one claimed ScheduledEmail through the normal pipeline. Never throws. */
export async function dispatchScheduledEmail(
  doc: IScheduledEmail,
): Promise<DispatchResult> {
  try {
    const senderId = String(doc.senderId);
    const sender = await User.findById(senderId)
      .select("name email role supervisorId isActive")
      .lean();
    if (!sender || (sender as any).isActive === false) {
      throw new DispatchError("Your account is no longer active");
    }
    const role = String((sender as any).role ?? "");

    const attachments = doc.attachments?.length
      ? doc.attachments.map((a) => ({
          fileKey: a.fileKey,
          filename: a.filename,
          mimeType: a.mimeType,
          size: a.size,
        }))
      : undefined;
    let mailAttachments: MailAttachment[] | undefined;
    if (attachments) {
      try {
        mailAttachments = await loadMailAttachments(attachments);
      } catch {
        throw new DispatchError(
          "An attachment could no longer be found, so the email was not sent",
        );
      }
    }

    const common = {
      senderId,
      senderName: sender.name,
      senderEmail: sender.email,
      subject: doc.subject,
      body: doc.body,
      ipAddress: doc.ipAddress,
      userAgent: doc.userAgent,
      supervisorId: (sender as any).supervisorId,
      attachments,
      mailAttachments,
    };

    // ── one person / a reply ──────────────────────────────────
    if (doc.kind === "direct" || doc.kind === "reply") {
      let receiverId: string | undefined;
      let receiverExternal: { email: string; name?: string } | undefined;
      let threadRootId: string | undefined;
      let replyToEmailId: string | undefined;
      let inheritedCcIds: string[] = [];

      if (doc.kind === "reply") {
        const fields =
          "senderId externalSender receiverId ccIds threadParticipantIds parentId";
        const root = await EmailLog.findById(doc.parentId).select(fields);
        if (!root) throw new DispatchError("The conversation no longer exists");
        if (!isThreadParticipant(root, senderId)) {
          throw new DispatchError("You are no longer part of this conversation");
        }
        const resolved = await resolveReplyRecipients(root, senderId);
        receiverId = resolved.toId ?? undefined;
        receiverExternal = resolved.toExternal;
        inheritedCcIds = resolved.ccIds;
        threadRootId = String(root._id);
        replyToEmailId = resolved.replyToEmailId;
      } else {
        receiverId = String(doc.receiverId);
        const { allowed, message } = await canSendTo(
          senderId,
          role,
          receiverId,
        );
        if (!allowed) throw new DispatchError(message ?? "Not allowed");
      }

      const receiver = receiverExternal
        ? {
            email: receiverExternal.email,
            name: receiverExternal.name || receiverExternal.email,
          }
        : await activeUserWithEmail(receiverId);
      if (!receiver?.email) {
        throw new DispatchError(
          "The recipient is no longer active or has no email address",
        );
      }

      const extra = (doc.ccIds ?? [])
        .map(String)
        .filter(
          (id) =>
            id !== senderId &&
            id !== String(receiverId) &&
            !inheritedCcIds.includes(id),
        );
      const ccUsers = [
        ...(await resolveCc(senderId, role, [...inheritedCcIds, ...extra])),
      ];

      try {
        await sendTrackedEmail({
          senderId,
          receiverId,
          receiverEmail: receiver.email,
          receiverName: receiver.name,
          receiverExternal,
          ccUsers,
          senderName: sender.name,
          senderEmail: sender.email,
          subject: doc.subject,
          body: doc.body,
          ipAddress: doc.ipAddress,
          userAgent: doc.userAgent,
          supervisorId: (sender as any).supervisorId,
          parentId: threadRootId,
          replyToEmailId,
          attachments,
          mailAttachments,
        });
      } catch (err: any) {
        throw new DispatchError(
          err?.message || "Delivery failed",
          err?.emailLogId,
        );
      }
      return { ok: true };
    }

    // ── group / team / everyone ───────────────────────────────
    let recipientIds: string[] = [];
    let audience: "selected" | "team" | "everyone" = "selected";

    if (doc.kind === "everyone") {
      audience = "everyone";
      const users = await User.find({
        _id: { $ne: senderId },
        isActive: true,
        email: { $exists: true, $ne: "" },
      })
        .select("_id")
        .lean();
      recipientIds = users.map((u) => String(u._id));
    } else if (doc.kind === "team") {
      audience = "team";
      recipientIds =
        role === "ceo" && doc.teamKeys?.length
          ? (await getUsersForTeamKeys(doc.teamKeys, senderId)).map(
              (u) => u._id,
            )
          : (await getTeamMembers(senderId)).map((u: any) => String(u._id));
    } else {
      audience = "selected";
      recipientIds = (doc.recipientIds ?? []).map(String);
    }

    recipientIds = recipientIds.filter((id) => id !== senderId);
    if (GROUP_MAX_RECIPIENTS > 0 && recipientIds.length > GROUP_MAX_RECIPIENTS && audience !== "everyone") {
      throw new DispatchError(
        `You can email at most ${GROUP_MAX_RECIPIENTS} people at once`,
      );
    }

    const users = await User.find({
      _id: { $in: recipientIds },
      isActive: true,
      email: { $exists: true, $ne: "" },
    })
      .select("name email")
      .lean();

    const recipients: { _id: string; email: string }[] = [];
    for (const u of users) {
      if (audience === "everyone") {
        recipients.push({ _id: String(u._id), email: u.email as string });
        continue;
      }
      const { allowed } = await canSendTo(senderId, role, String(u._id));
      if (allowed)
        recipients.push({ _id: String(u._id), email: u.email as string });
    }
    if (recipients.length === 0) {
      throw new DispatchError(
        "None of the recipients can be emailed any more (inactive or no address)",
      );
    }

    const result = await sendBroadcastEmail({
      ...common,
      audience,
      recipients,
    });
    if (result.sent === 0) {
      throw new DispatchError(result.firstError ?? "Delivery failed");
    }
    const skipped = recipientIds.length - recipients.length;
    const notes: string[] = [];
    if (result.failed > 0)
      notes.push(
        `Delivered to ${result.sent} of ${result.total}; ${result.failed} failed — use Resend in Sent`,
      );
    if (skipped > 0)
      notes.push(`${skipped} recipient(s) skipped (inactive or not allowed)`);
    return { ok: true, note: notes.join(". ") || undefined };
  } catch (err: any) {
    const e = err instanceof DispatchError ? err : null;
    return {
      ok: false,
      error: err?.message || "Unknown error",
      emailLogId: e?.emailLogId,
    };
  }
}

/** Applies a dispatch outcome to the ScheduledEmail row and tells the sender. */
export async function finishScheduledEmail(
  doc: IScheduledEmail,
  result: DispatchResult,
): Promise<void> {
  if (result.ok) {
    await ScheduledEmail.updateOne(
      { _id: doc._id },
      {
        $set: {
          status: "sent",
          sentAt: new Date(),
          ...(result.note ? { error: result.note } : {}),
        },
        $unset: { lockedAt: "" },
      },
    );
  } else {
    await ScheduledEmail.updateOne(
      { _id: doc._id },
      {
        $set: {
          status: "failed",
          error: result.error,
          ...(result.emailLogId
            ? { emailLogId: new mongoose.Types.ObjectId(result.emailLogId) }
            : {}),
        },
        $unset: { lockedAt: "" },
      },
    );
  }

  try {
    await createNotification(
      String(doc.senderId),
      result.ok
        ? `Your scheduled email "${doc.subject}" was sent${result.note ? ` (${result.note})` : ""}`
        : `Your scheduled email "${doc.subject}" could not be sent: ${result.error}`,
      result.ok ? "email_scheduled_sent" : "email_scheduled_failed",
      { scheduledEmailId: String(doc._id) },
    );
  } catch (err) {
    // A missing notification must never undo or hide the send itself.
    console.error("Scheduled email notification failed:", err);
  }
}

/** Atomically takes ownership of one due email so two workers never send it twice. */
const claimNextDue = (now: Date) =>
  ScheduledEmail.findOneAndUpdate(
    { status: "scheduled", scheduledFor: { $lte: now } },
    { $set: { status: "sending", lockedAt: now }, $inc: { attempts: 1 } },
    { sort: { scheduledFor: 1 }, new: true },
  );

/** Same, for "Send now" on one specific email (owner only). */
export const claimForSendNow = (id: string, ownerId: string) =>
  ScheduledEmail.findOneAndUpdate(
    { _id: id, senderId: ownerId, status: "scheduled" },
    { $set: { status: "sending", lockedAt: new Date() }, $inc: { attempts: 1 } },
    { new: true },
  );

/**
 * A worker that died mid-send leaves the row in "sending". We cannot know if
 * the email actually left, so re-sending could duplicate it. Mark it failed
 * (and tell the sender to check Sent) rather than guess.
 */
export async function failStaleSending(now: Date = new Date()) {
  const stale = await ScheduledEmail.find({
    status: "sending",
    lockedAt: { $lt: new Date(now.getTime() - STALE_SENDING_MS) },
  });
  for (const doc of stale) {
    await finishScheduledEmail(doc, {
      ok: false,
      error:
        "Sending was interrupted. Check your Sent folder before trying again, in case it went out.",
    });
  }
  return stale.length;
}

export interface SweepSummary {
  processed: number;
  sent: number;
  failed: number;
  staleFailed: number;
}

/** Cron entry point: sends everything that is due. */
export async function processDueScheduledEmails(
  opts: { maxEmails?: number; budgetMs?: number } = {},
): Promise<SweepSummary> {
  const maxEmails = opts.maxEmails ?? 25;
  const deadline = Date.now() + (opts.budgetMs ?? 200_000);
  const summary: SweepSummary = {
    processed: 0,
    sent: 0,
    failed: 0,
    staleFailed: await failStaleSending(),
  };

  while (summary.processed < maxEmails && Date.now() < deadline) {
    const doc = await claimNextDue(new Date());
    if (!doc) break;
    const result = await dispatchScheduledEmail(doc);
    await finishScheduledEmail(doc, result);
    summary.processed++;
    if (result.ok) summary.sent++;
    else summary.failed++;
  }
  return summary;
}

/** Deletes the S3 files of a scheduled email that will never be sent. */
export async function discardScheduledAttachments(doc: IScheduledEmail) {
  await Promise.all(
    (doc.attachments ?? []).map((a) => deleteFromS3(a.fileKey).catch(() => {})),
  );
}