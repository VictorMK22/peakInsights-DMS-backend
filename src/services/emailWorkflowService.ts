import mongoose from "mongoose";
import { EmailLog, IEmailAttachment } from "../models/EmailLog";
import {
  getCompanyGroupAddress,
  getDefaultFromAddress,
  sendDirectUserEmail,
} from "./emailService";
import { AuditLog } from "../models/AuditLog";
import { MailAttachment } from "./emailAttachmentService";
import { addThreadParticipants } from "./emailThreadService";

// Recipients per message for announcements. Providers cap recipients per
// message, so a big announcement is split into several BCC batches.
const BROADCAST_BATCH_SIZE =
  Number(process.env.EMAIL_BROADCAST_BATCH_SIZE) || 40;

export async function sendTrackedEmail({
  senderId,
  receiverId,
  receiverEmail,
  receiverName,
  receiverExternal,
  ccUsers,
  ccExternalEmails,
  forwardedFromId,
  senderName,
  senderEmail,
  subject,
  body,
  ipAddress,
  userAgent,
  supervisorId,
  parentId,
  replyToEmailId,
  attachments,
  mailAttachments,
}: any) {
  const now = new Date();
  const cc: { _id: string; email: string }[] = ccUsers ?? [];
  // Outside-the-hub Cc addresses (typed, not hub users) ride along on the same
  // delivery; they are stored apart so the UI/limits can tell them from staff.
  const ccExternal: string[] = ccExternalEmails ?? [];
  const allCcEmails = [...cc.map((c) => c.email), ...ccExternal];
  const isOutbound = !!receiverExternal || ccExternal.length > 0;

  // For a reply, pull the immediate parent so we can (a) build the
  // real RFC 2822 threading headers (In-Reply-To / References) and
  // (b) quote what they actually wrote underneath our reply — this
  // is what makes it land in the recipient's real inbox as a normal
  // threaded email reply instead of a fresh, unrelated message.
  let inReplyTo: string | undefined;
  let references: string[] | undefined;
  let quoted: { fromName: string; date: string; body: string } | undefined;

  // `parentId` is the thread's root; `replyToEmailId` is the email being
  // answered (the latest one in the thread) — that is the one we quote and
  // chain the References headers from. Defaults to the root.
  if (parentId) {
    const parent = await EmailLog.findById(replyToEmailId || parentId)
      .populate("senderId", "name")
      .select(
        "senderId externalSender subject body messageId references createdAt",
      );

    if (parent) {
      inReplyTo = parent.messageId;
      references = [...(parent.references ?? []), parent.messageId].filter(
        (v): v is string => !!v,
      );
      quoted = {
        fromName:
          (parent.senderId as any)?.name ??
          parent.externalSender?.name ??
          parent.externalSender?.email ??
          "Someone",
        date: new Date(parent.createdAt).toLocaleString("en-US", {
          dateStyle: "medium",
          timeStyle: "short",
        }),
        body: parent.body,
      };
    }
  }

  // 1. create log FIRST
  const log = await EmailLog.create({
    senderId,
    // A reply to an outside person has no hub user to point at.
    receiverId: receiverId || undefined,
    externalRecipient: receiverExternal
      ? { email: receiverExternal.email, name: receiverExternal.name }
      : undefined,
    toEmail: receiverEmail,
    ccIds: cc.length ? cc.map((c) => c._id) : undefined,
    ccEmails: allCcEmails.length ? allCcEmails : undefined,
    externalCcEmails: ccExternal.length ? ccExternal : undefined,
    forwardedFromId: forwardedFromId || undefined,
    subject,
    body,
    bodyPreview: body.slice(0, 200),
    status: "pending",
    parentId: parentId || undefined,
    lastMessageAt: now,
    attachments: attachments?.length ? attachments : undefined,
    // A new conversation starts with everyone on it as a participant, so
    // CC'd people can follow it from their inbox right away.
    threadParticipantIds: parentId
      ? undefined
      : [senderId, receiverId, ...cc.map((c) => c._id)].filter(Boolean),
  });

  // A reply landed — bump the root thread's lastMessageAt so the
  // conversation resurfaces to the top of the inbox/sent list, same
  // as Messages does.
  if (parentId) {
    await EmailLog.findByIdAndUpdate(parentId, {
      lastMessageAt: now,
      hasReplies: true,
    });
    // Anyone newly added to the CC of this reply joins the conversation.
    await addThreadParticipants(
      parentId,
      [
        String(senderId),
        ...(receiverId ? [String(receiverId)] : []),
        ...cc.map((c) => c._id),
      ],
    );
  }

  try {
    const result = await sendDirectUserEmail({
      toEmail: receiverEmail,
      ccEmails: allCcEmails,
      toName: receiverName,
      fromName: senderName,
      fromEmail: senderEmail,
      subject,
      body,
      inReplyTo,
      references,
      quoted,
      attachments: mailAttachments,
    });

    log.status = "sent";
    log.sentAt = new Date();
    log.messageId = result?.messageId;
    // Carry the ancestor chain forward (without this log's own
    // messageId — the next reply appends that itself from `parent.messageId`),
    // so References always accumulates correctly down the thread.
    log.references = references;
    await log.save();


    await AuditLog.create({
      actorId: senderId,
      action: "email_sent",
      targetUserId: receiverId || undefined,
      supervisorIdAtTime: supervisorId,
      details: {
        toEmail: receiverEmail,
        subject,
        ...(isOutbound ? { external: true, ccExternal } : {}),
        ...(forwardedFromId ? { forwardedFrom: String(forwardedFromId) } : {}),
      },
      ipAddress,
      userAgent,
    });
    return log;
  } catch (err: any) {
    log.status = "failed";
    log.error = err?.message || "Unknown email error";
    await log.save();
    // Lets a caller that isn't the request handler (the scheduled-send cron)
    // point at the failed row the user can Resend from Sent.
    try {
      (err as any).emailLogId = String(log._id);
    } catch {
      /* frozen error object — not important */
    }

    await AuditLog.create({
      actorId: senderId,
      action: "email_failed",
      targetUserId: receiverId || undefined,
      supervisorIdAtTime: supervisorId,
      details: {
        toEmail: receiverEmail,
        subject,
        error: log.error,
        ...(isOutbound ? { external: true } : {}),
      },
      ipAddress,
      userAgent,
    });

    throw err;
  }
}

// ═════════════════════════════════════════════════════════════════
// ANNOUNCEMENT ("send to everyone")
// ═════════════════════════════════════════════════════════════════
export interface BroadcastRecipient {
  _id: string;
  email: string;
}

export async function sendBroadcastEmail({
  senderId,
  senderName,
  senderEmail,
  recipients,
  subject,
  body,
  attachments,
  mailAttachments,
  ipAddress,
  userAgent,
  supervisorId,
  audience = "everyone",
}: {
  senderId: string;
  senderName?: string;
  senderEmail?: string;
  audience?: "everyone" | "selected" | "team";
  recipients: BroadcastRecipient[];
  subject: string;
  body: string;
  attachments?: IEmailAttachment[];
  mailAttachments?: MailAttachment[];
  ipAddress?: string;
  userAgent?: string;
  supervisorId?: unknown;
}) {
  const now = new Date();
  const broadcastId = new mongoose.Types.ObjectId();

  // One log per recipient so each person gets their own inbox copy,
  // read state and reply thread. Only the first ("lead") is listed in
  // the sender's Sent view.
  await EmailLog.insertMany(
    recipients.map((r, i) => ({
      senderId,
      receiverId: r._id,
      toEmail: r.email,
      subject,
      body,
      bodyPreview: body.slice(0, 200),
      status: "pending",
      lastMessageAt: now,
      attachments: attachments?.length ? attachments : undefined,
      broadcastId,
      broadcastLead: i === 0,
      broadcastAudience: audience,
      broadcastRecipientCount: recipients.length,
    })),
  );

  let sent = 0;
  let failed = 0;
  let firstError: string | undefined;

  // "Everyone" goes out as ONE email to the company group address — the
  // group fans it out to every member's mailbox — instead of one email per
  // user. The per-recipient EmailLog rows above stay so each person still has
  // their own in-app copy, read state and private reply thread.
  const groupAddress = audience === "everyone" ? getCompanyGroupAddress() : "";
  if (groupAddress) {
    const ids = recipients.map((r) => r._id);
    try {
      const result = await sendDirectUserEmail({
        toEmail: groupAddress,
        fromName: senderName,
        fromEmail: senderEmail,
        subject,
        body,
        attachments: mailAttachments,
        broadcast: true,
      });
      await EmailLog.updateMany(
        { broadcastId, receiverId: { $in: ids } },
        {
          status: "sent",
          sentAt: new Date(),
          messageId: result?.messageId,
          toAddresses: [groupAddress],
        },
      );
      sent = recipients.length;
    } catch (err: any) {
      const reason = err?.message || "Unknown email error";
      firstError ??= reason;
      await EmailLog.updateMany(
        { broadcastId, receiverId: { $in: ids } },
        { status: "failed", error: reason },
      );
      failed = recipients.length;
    }
  } else {
    // Hand-picked groups and teams: one BCC email per batch, so addresses
    // aren't exposed.
    // Anchor address for the visible "To:" — recipients are all BCC'd.
    const anchor = senderEmail || getDefaultFromAddress();

    for (let i = 0; i < recipients.length; i += BROADCAST_BATCH_SIZE) {
      const batch = recipients.slice(i, i + BROADCAST_BATCH_SIZE);
      const ids = batch.map((r) => r._id);
      try {
        const result = await sendDirectUserEmail({
          toEmail: anchor,
          bccEmails: batch.map((r) => r.email),
          fromName: senderName,
          fromEmail: senderEmail,
          subject,
          body,
          attachments: mailAttachments,
          broadcast: false,
        });
        await EmailLog.updateMany(
          { broadcastId, receiverId: { $in: ids } },
          { status: "sent", sentAt: new Date(), messageId: result?.messageId },
        );
        sent += batch.length;
      } catch (err: any) {
        const reason = err?.message || "Unknown email error";
        firstError ??= reason;
        await EmailLog.updateMany(
          { broadcastId, receiverId: { $in: ids } },
          { status: "failed", error: reason },
        );
        failed += batch.length;
      }
    }
  }

  await AuditLog.create({
    actorId: senderId,
    action: "email_broadcast_sent",
    supervisorIdAtTime: supervisorId,
    details: {
      subject,
      audience,
      recipientCount: recipients.length,
      sent,
      failed,
    },
    ipAddress,
    userAgent,
  });

  return { broadcastId, total: recipients.length, sent, failed, firstError };
}