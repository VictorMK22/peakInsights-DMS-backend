import { Response, NextFunction } from "express";
import mongoose from "mongoose";
import { AuthRequest } from "../types/auth";
import { User } from "../models/User";
import { EmailLog } from "../models/EmailLog";
import { ScheduledEmail } from "../models/ScheduledEmail";
import { canSendTo } from "./messageController";
import {
  parseIdList,
  parseRecipientIds,
  parseStringList,
  MAX_THREAD_CC,
  GROUP_MAX_RECIPIENTS,
} from "./emailController";
import {
  parseUploadRefs,
  resolveDirectUploads,
  discardDirectUploads,
} from "../services/emailAttachmentService";
import { isThreadParticipant } from "../services/emailThreadService";
import { getTeamMembers, getUsersForTeamKeys } from "../utils/team";
import {
  checkScheduleTime,
  recipientLabelFor,
  claimForSendNow,
  dispatchScheduledEmail,
  finishScheduledEmail,
  discardScheduledAttachments,
  MAX_PENDING_PER_USER,
} from "../services/scheduledEmailService";

// =====================================================
// ⏰ SCHEDULED EMAILS
//   POST   /emails/schedule              create one
//   GET    /emails/scheduled             my waiting / failed ones
//   PATCH  /emails/scheduled/:id         change time / subject / message
//   DELETE /emails/scheduled/:id         cancel (or dismiss a failed one)
//   POST   /emails/scheduled/:id/send-now
// Actual sending happens in services/scheduledEmailService.ts, driven by the
// cron endpoint POST /api/cron/send-scheduled-emails.
// =====================================================

const MODES = ["direct", "reply", "group", "team", "everyone"] as const;
type Mode = (typeof MODES)[number];

/** What the client sees. Never exposes attachment S3 keys. */
const present = (d: any) => ({
  _id: String(d._id),
  kind: d.kind,
  status: d.status,
  scheduledFor: d.scheduledFor,
  subject: d.subject,
  body: d.body,
  bodyPreview: String(d.body ?? "").slice(0, 200),
  recipientLabel: d.recipientLabel,
  recipientCount: d.recipientCount,
  receiverId: d.receiverId ? String(d.receiverId) : undefined,
  ccIds: (d.ccIds ?? []).map(String),
  parentId: d.parentId ? String(d.parentId) : undefined,
  recipientIds: (d.recipientIds ?? []).map(String),
  teamKeys: d.teamKeys ?? [],
  attachments: (d.attachments ?? []).map((a: any) => ({
    _id: String(a._id),
    filename: a.filename,
    mimeType: a.mimeType,
    size: a.size,
  })),
  error: d.error,
  createdAt: d.createdAt,
});

export const createScheduledEmail = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  const senderId = req.user!.userId;
  const senderRole = req.user!.role;
  const uploadRefs = parseUploadRefs(req.body?.uploads);
  // Files the browser already put in S3 are deleted if we reject the request,
  // so a refused schedule doesn't leave orphans behind.
  const bail = async (status: number, message: string) => {
    await discardDirectUploads(senderId, uploadRefs);
    return res.status(status).json({ success: false, message });
  };

  try {
    const mode = String(req.body?.mode ?? "direct") as Mode;
    if (!MODES.includes(mode)) return bail(400, "Unknown email type");

    const when = checkScheduleTime(req.body?.scheduledFor);
    if (!when.ok) return bail(400, when.message);

    const body = String(req.body?.body ?? "").trim();
    if (!body) return bail(400, "Email body cannot be empty");
    let subject = String(req.body?.subject ?? "").trim();

    const pending = await ScheduledEmail.countDocuments({
      senderId,
      status: "scheduled",
    });
    if (pending >= MAX_PENDING_PER_USER) {
      return bail(
        400,
        `You can have at most ${MAX_PENDING_PER_USER} scheduled emails waiting. Send or cancel some first.`,
      );
    }

    const fields: Record<string, unknown> = {};
    let recipientLabel = "";
    let recipientCount = 1;

    // ── validate recipients exactly like an immediate send would ──
    if (mode === "direct") {
      const receiverId = String(req.body?.receiverId ?? "");
      if (!mongoose.Types.ObjectId.isValid(receiverId))
        return bail(400, "Choose who to send this to");
      const { allowed, message } = await canSendTo(
        senderId,
        senderRole,
        receiverId,
      );
      if (!allowed) return bail(403, message ?? "Not allowed");
      const receiver = await User.findById(receiverId)
        .select("name email")
        .lean();
      if (!receiver?.email) return bail(404, "Recipient not found");
      if (!subject) return bail(400, "Subject is required");

      const cc = [...new Set(parseIdList(req.body?.ccIds))].filter(
        (id) =>
          mongoose.Types.ObjectId.isValid(id) &&
          id !== senderId &&
          id !== receiverId,
      );
      if (cc.length > 10)
        return bail(400, "You can add at most 10 people to the Cc at once");
      for (const id of cc) {
        const r = await canSendTo(senderId, senderRole, id);
        if (!r.allowed) return bail(403, `Cannot CC this person: ${r.message}`);
      }
      fields.receiverId = receiverId;
      if (cc.length) fields.ccIds = cc;
      recipientLabel = receiver.name || receiver.email;
    } else if (mode === "reply") {
      const parentId = String(req.body?.parentId ?? "");
      if (!mongoose.Types.ObjectId.isValid(parentId))
        return bail(404, "Parent email not found");
      const fieldsList =
        "senderId externalSender receiverId ccIds threadParticipantIds parentId subject";
      const parent = await EmailLog.findById(parentId).select(fieldsList);
      const root = parent?.parentId
        ? await EmailLog.findById(parent.parentId).select(fieldsList)
        : parent;
      if (!root) return bail(404, "Parent email not found");
      if (!isThreadParticipant(root, senderId))
        return bail(403, "Not part of this conversation");

      const cc = [...new Set(parseIdList(req.body?.ccIds))].filter(
        (id) => mongoose.Types.ObjectId.isValid(id) && id !== senderId,
      );
      if (cc.length > 10)
        return bail(400, "You can add at most 10 people to the Cc at once");
      for (const id of cc) {
        const r = await canSendTo(senderId, senderRole, id);
        if (!r.allowed) return bail(403, `Cannot CC this person: ${r.message}`);
      }
      if (cc.length > MAX_THREAD_CC)
        return bail(400, `A conversation can have at most ${MAX_THREAD_CC} people on Cc`);

      // The subject is derived from the thread, never trusted from the client.
      subject = `Re: ${String(root.subject ?? "").replace(/^Re:\s*/i, "")}`.trim();
      fields.parentId = String(root._id);
      if (cc.length) fields.ccIds = cc;
      recipientLabel = "Reply to conversation";
    } else if (mode === "group") {
      if (!subject) return bail(400, "Subject is required");
      const ids = parseRecipientIds(req.body?.recipientIds).filter(
        (id) => id !== senderId,
      );
      if (ids.length < 2)
        return bail(400, "Select at least two people (use a normal email for one)");
      if (GROUP_MAX_RECIPIENTS > 0 && ids.length > GROUP_MAX_RECIPIENTS)
        return bail(400, `You can email at most ${GROUP_MAX_RECIPIENTS} people at once`);
      const users = await User.find({
        _id: { $in: ids },
        isActive: true,
        email: { $exists: true, $ne: "" },
      })
        .select("name email")
        .lean();
      if (users.length !== ids.length)
        return bail(
          400,
          "Some selected people were not found, are inactive, or have no email address",
        );
      const denied: string[] = [];
      for (const u of users) {
        const r = await canSendTo(senderId, senderRole, String(u._id));
        if (!r.allowed) denied.push(u.name);
      }
      if (denied.length) return bail(403, `You can't email: ${denied.join(", ")}`);
      fields.recipientIds = ids;
      recipientCount = users.length;
      recipientLabel = recipientLabelFor(
        users.map((u) => u.name),
        users.length,
      );
    } else if (mode === "team") {
      if (!subject) return bail(400, "Subject is required");
      const teamKeys = parseStringList(req.body?.teamKeys);
      const useOrg = senderRole === "ceo" && teamKeys.length > 0;
      const members = useOrg
        ? await getUsersForTeamKeys(teamKeys, senderId)
        : (await getTeamMembers(senderId)).map((u: any) => ({
            _id: String(u._id),
          }));
      if (members.length === 0)
        return bail(400, "You don't have any team members to email yet");
      if (GROUP_MAX_RECIPIENTS > 0 && members.length > GROUP_MAX_RECIPIENTS)
        return bail(400, `You can email at most ${GROUP_MAX_RECIPIENTS} people at once`);
      if (useOrg) fields.teamKeys = teamKeys;
      recipientCount = members.length;
      recipientLabel = `Team (${members.length})`;
    } else {
      // everyone
      if (!subject) return bail(400, "Subject is required");
      const count = await User.countDocuments({
        _id: { $ne: senderId },
        isActive: true,
        email: { $exists: true, $ne: "" },
      });
      if (count === 0) return bail(400, "There is nobody to send this to");
      recipientCount = count;
      recipientLabel = `Everyone (${count})`;
    }

    // Only now that everything passed do we claim the uploaded files.
    const attachments = await resolveDirectUploads(senderId, uploadRefs);

    const doc = await ScheduledEmail.create({
      senderId,
      kind: mode,
      scheduledFor: when.date,
      status: "scheduled",
      subject,
      body,
      attachments: attachments.length ? attachments : undefined,
      recipientLabel,
      recipientCount,
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      ...fields,
    });

    return res.status(201).json({
      success: true,
      data: present(doc),
      message: "Email scheduled",
    });
  } catch (err) {
    await discardDirectUploads(senderId, uploadRefs).catch(() => {});
    next(err);
    return;
  }
};

export const listScheduledEmails = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const docs = await ScheduledEmail.find({
      senderId: req.user!.userId,
      // A failed delivery that left an EmailLog is shown in Sent (with Resend),
      // so it isn't repeated here.
      $or: [
        { status: { $in: ["scheduled", "sending"] } },
        { status: "failed", emailLogId: { $exists: false } },
      ],
    })
      .sort({ scheduledFor: 1 })
      .limit(200);
    res.json({ success: true, data: { emails: docs.map(present) } });
  } catch (err) {
    next(err);
  }
};

const ownedOr404 = async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(404).json({ success: false, message: "Scheduled email not found" });
    return null;
  }
  const doc = await ScheduledEmail.findOne({
    _id: id,
    senderId: req.user!.userId,
  });
  if (!doc) {
    res.status(404).json({ success: false, message: "Scheduled email not found" });
    return null;
  }
  return doc;
};

export const updateScheduledEmail = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const doc = await ownedOr404(req, res);
    if (!doc) return;
    if (doc.status === "sending")
      return res
        .status(409)
        .json({ success: false, message: "This email is being sent right now" });
    if (doc.status !== "scheduled" && !(doc.status === "failed" && !doc.emailLogId))
      return res
        .status(400)
        .json({ success: false, message: "This email can no longer be changed" });

    const set: Record<string, unknown> = {};
    if (req.body?.scheduledFor !== undefined) {
      const when = checkScheduleTime(req.body.scheduledFor);
      if (!when.ok)
        return res.status(400).json({ success: false, message: when.message });
      set.scheduledFor = when.date;
    }
    if (req.body?.subject !== undefined && doc.kind !== "reply") {
      const subject = String(req.body.subject).trim();
      if (!subject)
        return res.status(400).json({ success: false, message: "Subject is required" });
      set.subject = subject;
    }
    if (req.body?.body !== undefined) {
      const body = String(req.body.body).trim();
      if (!body)
        return res
          .status(400)
          .json({ success: false, message: "Email body cannot be empty" });
      set.body = body;
    }
    // Editing a failed one puts it back in the queue.
    if (doc.status === "failed") {
      if (!set.scheduledFor)
        return res
          .status(400)
          .json({ success: false, message: "Choose a new time to try again" });
      set.status = "scheduled";
    }

    const updated = await ScheduledEmail.findOneAndUpdate(
      // Guard against the cron claiming it between our read and this write.
      { _id: doc._id, status: doc.status },
      { $set: set, ...(doc.status === "failed" ? { $unset: { error: "" } } : {}) },
      { new: true },
    );
    if (!updated)
      return res
        .status(409)
        .json({ success: false, message: "This email was just sent or changed" });
    return res.json({ success: true, data: present(updated), message: "Schedule updated" });
  } catch (err) {
    next(err);
    return;
  }
};

export const cancelScheduledEmail = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const doc = await ownedOr404(req, res);
    if (!doc) return;
    if (doc.status === "sending")
      return res
        .status(409)
        .json({ success: false, message: "This email is being sent right now" });
    if (doc.status !== "scheduled" && doc.status !== "failed")
      return res
        .status(400)
        .json({ success: false, message: "This email was already sent" });

    const cancelled = await ScheduledEmail.findOneAndUpdate(
      { _id: doc._id, status: doc.status },
      { $set: { status: "cancelled" } },
      { new: true },
    );
    if (!cancelled)
      return res
        .status(409)
        .json({ success: false, message: "This email was just sent or changed" });
    // It will never go out, so its uploaded files are no longer needed.
    if (!doc.emailLogId) await discardScheduledAttachments(doc);
    return res.json({ success: true, message: "Scheduled email cancelled" });
  } catch (err) {
    next(err);
    return;
  }
};

export const sendScheduledEmailNow = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const doc = await ownedOr404(req, res);
    if (!doc) return;
    const claimed = await claimForSendNow(String(doc._id), req.user!.userId);
    if (!claimed)
      return res.status(409).json({
        success: false,
        message: "This email is no longer waiting to be sent",
      });

    // Awaited: a serverless function is frozen once it responds.
    const result = await dispatchScheduledEmail(claimed);
    await finishScheduledEmail(claimed, result);
    if (!result.ok) {
      return res.status(502).json({
        success: false,
        message: `Couldn't send: ${result.error}`,
      });
    }
    return res.json({
      success: true,
      message: result.note ? `Sent. ${result.note}` : "Email sent",
    });
  } catch (err) {
    next(err);
    return;
  }
};