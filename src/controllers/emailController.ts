import { Response, NextFunction } from "express";
import { reportDeliveryFailure } from "../services/errorReportService";
import mongoose from "mongoose";
import { AuthRequest } from "../types/auth";

import {
  sendTrackedEmail,
  sendBroadcastEmail,
} from "../services/emailWorkflowService";
import {
  storeUploadedAttachments,
  toMailAttachments,
  loadMailAttachments,
  presentAttachments,
  resolveCidImages,
  parseUploadRefs,
  resolveDirectUploads,
  discardDirectUploads,
  createAttachmentUploads,
  allowPresign,
  MAX_DIRECT_FILES,
  MAX_DIRECT_TOTAL_BYTES,
} from "../services/emailAttachmentService";
import { canSendTo } from "./messageController";
import {
  FORWARD_NOTE_MAX,
  buildForwardedBody,
  checkExternalRateLimit,
  parseExternalAddress,
  parseExternalEmailList,
  validateExternalRecipients,
} from "../utils/externalRecipients";
import { User } from "../models/User";
import { EmailLog } from "../models/EmailLog";
import { sendDirectUserEmail } from "../services/emailService";
import { syncMyMailbox } from "../services/emailSyncService";
import { getTeamMembers, getUsersForTeamKeys } from "../utils/team";
import {
  idOf,
  isThreadParticipant,
  participantIdsOf,
  resolveReplyRecipients,
} from "../services/emailThreadService";

// Most people who can be on the Cc of one thread (replies inherit the whole
// thread's Cc list, so this also bounds how large a thread's audience grows).
export const MAX_THREAD_CC = 30;

// Anyone can send to everyone (the hourly cap below still applies).
const canBroadcast = (_role: string) => true;

const uploadedFiles = (req: AuthRequest) =>
  (req.files as Express.Multer.File[] | undefined) ?? [];

/**
 * Who may be emailed one-to-one. Same rules as Messages (canSendTo) with one
 * addition for email: any staff member may also email the CEO, on top of
 * their own supervisor. Messages keeps its stricter rule untouched.
 */
const canEmail = async (
  senderId: string,
  senderRole: string,
  receiverId: string,
) => canSendTo(senderId, senderRole, receiverId);

/**
 * Gathers everything attached to this request: files uploaded in-body
 * (small, multipart) and files the browser already put in S3 (direct).
 * Call only AFTER the request has passed validation.
 */
const collectAttachments = async (req: AuthRequest) => {
  const userId = req.user!.userId;
  const files = uploadedFiles(req);
  const direct = await resolveDirectUploads(
    userId,
    parseUploadRefs(req.body?.uploads),
  );
  const multipart = files.length ? await storeUploadedAttachments(files) : [];

  const total = [...multipart, ...direct].reduce(
    (sum, a) => sum + (a.size ?? 0),
    0,
  );
  if (total > MAX_DIRECT_TOTAL_BYTES) {
    await discardDirectUploads(userId, parseUploadRefs(req.body?.uploads));
    const err: any = new Error(
      `Attachments can total at most ${Math.round(MAX_DIRECT_TOTAL_BYTES / 1024 / 1024)} MB`,
    );
    err.statusCode = 400;
    throw err;
  }

  const attachments = [...multipart, ...direct];
  const mailAttachments = [
    ...toMailAttachments(files),
    ...(await loadMailAttachments(direct)),
  ];
  return {
    attachments: attachments.length ? attachments : undefined,
    mailAttachments: mailAttachments.length ? mailAttachments : undefined,
  };
};

/** ccIds can arrive as an array (JSON), a JSON string, or one id (multipart). */
export const parseIdList = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string" && v.trim()) {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed.map(String) : [String(parsed)];
    } catch {
      return [v];
    }
  }
  return [];
};

/** One announcement = one row: hide every broadcast copy except the lead. */
const notBroadcastDuplicate = {
  $or: [
    { broadcastId: { $exists: false } },
    { broadcastLead: true },
  ],
};

/** Shapes an email for the API. Thread views get signed URLs + resolved inline images. */
const serializeEmail = (e: any, full = false, viewerId?: string) => {
  const raw = typeof e.toObject === "function" ? e.toObject() : e;
  // Read receipts and the stored participant list stay server-side.
  const {
    ccReadBy,
    threadParticipantIds: _participants,
    externalSender,
    externalRecipient,
    ...obj
  } = raw;

  // Mail from outside the hub has no sender user. Present the real sender in
  // the same shape the app already renders, and flag it so the UI knows there
  // is nobody in the hub to reply to.
  const externalParty = (p: { email: string; name?: string }) => ({
    _id: `external:${p.email}`,
    name: p.name || p.email,
    email: p.email,
    role: "external",
  });
  const hasExternalSender = !obj.senderId && !!externalSender?.email;
  const hasExternalRecipient = !obj.receiverId && !!externalRecipient?.email;
  if (hasExternalSender) obj.senderId = externalParty(externalSender);
  if (hasExternalRecipient) obj.receiverId = externalParty(externalRecipient);
  const isExternal = hasExternalSender || hasExternalRecipient;

  // `isRead` is the RECIPIENT's read state. For someone who only got this
  // email as a Cc (or joined the thread later) it is their own state that
  // matters, so report that instead.
  let isRead = obj.isRead;
  if (
    viewerId &&
    idOf(obj.receiverId) !== viewerId &&
    idOf(obj.senderId) !== viewerId
  ) {
    const isCc = (obj.ccIds ?? []).some((c: any) => idOf(c) === viewerId);
    isRead = isCc
      ? (ccReadBy ?? []).some((r: any) => String(r) === viewerId)
      : true;
  }

  const attachments = presentAttachments(obj.attachments, obj.body);
  return {
    ...obj,
    ...(isExternal ? { isExternal: true } : {}),
    isRead,
    body: full ? resolveCidImages(obj.body, obj.attachments) : obj.body,
    attachments: full
      ? attachments
      : attachments.map(({ _id, filename, mimeType, size, isImage, inline }) => ({
          _id,
          filename,
          mimeType,
          size,
          isImage,
          inline,
        })),
  };
};

// =====================================================
// 📧 SEND DIRECT EMAIL
// Allows users to compose and send a real email to any
// contact's registered email address, directly from the
// PeakInsights interface. Uses the same SMTP transport
// as the notification emails but the sender controls the
// subject and body.
//
// Anyone can email any other active user (same rule as sendMessage).
// =====================================================

export const sendEmailDirect = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const senderId = req.user!.userId;
    const senderRole = req.user!.role;

    // Anything the browser already uploaded straight to S3 is deleted if this
    // request is rejected, so failed sends don't leave orphan files behind.
    const uploadRefs = parseUploadRefs(req.body?.uploads);
    const bail = async (status: number, message: string) => {
      await discardDirectUploads(senderId, uploadRefs);
      return res.status(status).json({ success: false, message });
    };

    const {
      receiverId: bodyReceiverId,
      subject,
      body,
      parentId,
      ccIds: bodyCcIdsRaw,
    } = req.body;
    const bodyCcIds = parseIdList(bodyCcIdsRaw);
    // People outside the hub: one typed To address instead of a hub person,
    // and/or typed Cc addresses (new emails only — see below).
    const bodyToExternal = parseExternalAddress(req.body?.toExternal);
    const bodyCcExternal = parseExternalEmailList(req.body?.ccExternal);

    if (!body?.trim()) {
      return bail(400, "body is required");
    }

    // The actual recipient. For a reply, this is ALWAYS derived from
    // the parent thread server-side — never trust the client-supplied
    // receiverId, or anyone in a thread could redirect a "reply" to a
    // third party and bypass canSendTo entirely. Same rule sendMessage
    // already follows for Messages.
    let receiverId = bodyReceiverId;
    // Set when the email goes to someone outside the hub (the sender of an
    // email that arrived from outside) instead of to a hub user.
    let receiverExternal: { email: string; name?: string } | undefined;

    // Replies work like "reply all": anyone on the thread (sender,
    // recipient or anyone Cc'd) can reply. The reply goes To the person who
    // wrote the last email and Cc's everyone else on the thread, so the
    // whole conversation stays together.
    let threadRootId: string | undefined;
    let replyToEmailId: string | undefined;
    let inheritedCcIds: string[] = [];

    if (parentId) {
      if (bodyToExternal) {
        return bail(
          400,
          "A reply goes to the people already on the conversation. Add outside people in Cc instead",
        );
      }
      if (!mongoose.Types.ObjectId.isValid(String(parentId))) {
        return bail(404, "Parent email not found");
      }
      const threadFields =
        "senderId externalSender receiverId externalRecipient ccIds threadParticipantIds parentId";
      const parent = await EmailLog.findById(parentId).select(threadFields);
      if (!parent) {
        return bail(404, "Parent email not found");
      }
      // Replies always hang off the thread's root.
      const root = parent.parentId
        ? await EmailLog.findById(parent.parentId).select(threadFields)
        : parent;
      if (!root) {
        return bail(404, "Parent email not found");
      }
      if (!isThreadParticipant(root, senderId)) {
        return bail(403, "Not part of this conversation");
      }
      const resolved = await resolveReplyRecipients(root, senderId);
      // For a thread that began outside the hub the reply goes to that
      // outside person's address — always taken from the stored thread, never
      // from the request, so a "reply" can't be redirected elsewhere.
      receiverId = resolved.toId ?? undefined;
      receiverExternal = resolved.toExternal;
      inheritedCcIds = resolved.ccIds;
      threadRootId = String(root._id);
      replyToEmailId = resolved.replyToEmailId;
      if (!receiverId && !receiverExternal) {
        return bail(
          400,
          "This message has nobody to reply to. Start a new email to the person instead",
        );
      }
    } else if (bodyToExternal) {
      // Outside the hub: no canSendTo (they aren't a user) — the address is
      // validated below instead (format, not a staff address, limits).
      if (receiverId) {
        return bail(
          400,
          "Choose either a person in the hub or an outside address, not both",
        );
      }
      receiverId = undefined;
      receiverExternal = bodyToExternal;
    } else {
      if (!receiverId) {
        return bail(400, "receiverId and body required");
      }
      const { allowed, message } = await canEmail(
        senderId,
        senderRole,
        receiverId,
      );
      if (!allowed) return bail(403, message ?? "Not allowed");
    }

    const [sender, receiverUser] = await Promise.all([
      User.findById(senderId).select("name email supervisorId").lean(),
      receiverExternal
        ? null
        : User.findById(receiverId).select("name email").lean(),
    ]);
    const receiver = receiverExternal
      ? {
          email: receiverExternal.email,
          name: receiverExternal.name || receiverExternal.email,
        }
      : receiverUser;

    if (!receiver?.email) {
      return bail(404, "Recipient not found");
    }

    // Anyone outside the hub (typed To and/or Cc): validate the addresses and
    // apply the hourly cap. Replies to an existing outside thread use the
    // address stored on that thread, so only the cap applies to them.
    if (receiverExternal || bodyCcExternal.length) {
      const problem = await validateExternalRecipients({
        to: parentId ? null : receiverExternal,
        cc: bodyCcExternal,
        senderEmail: sender?.email,
      });
      if (problem) return bail(400, problem);
      // On a reply the To address comes from the thread, so check it here.
      if (receiverExternal && bodyCcExternal.includes(receiverExternal.email.toLowerCase())) {
        return bail(400, "That address already receives this email");
      }
      const limited = await checkExternalRateLimit(senderId);
      if (limited) return bail(429, limited);
    }

    // ── CC ────────────────────────────────────────────────────────
    // Every CC'd person goes through the SAME canSendTo gate as the
    // main recipient — CC must not become a way around the RBAC rules.
    // On a reply, everyone already on the thread is Cc'd automatically
    // (they were let in when the thread started, so they are not re-gated).
    // Only people the sender ADDS now go through canSendTo.
    const inheritedSet = new Set(inheritedCcIds);
    const rawCc: string[] = Array.isArray(bodyCcIds)
      ? [...new Set(bodyCcIds.map(String))]
      : [];
    const ccFiltered = rawCc.filter(
      (id) =>
        mongoose.Types.ObjectId.isValid(id) &&
        id !== senderId &&
        id !== String(receiverId) &&
        !inheritedSet.has(id),
    );
    if (ccFiltered.length > 10) {
      return bail(400, "You can add at most 10 people to the Cc at once");
    }
    for (const ccId of ccFiltered) {
      const { allowed, message } = await canEmail(senderId, senderRole, ccId);
      if (!allowed) {
        return bail(403, `Cannot CC this person: ${message}`);
      }
    }
    const allCcIds = [...inheritedCcIds, ...ccFiltered];
    if (allCcIds.length > MAX_THREAD_CC) {
      return bail(
        400,
        `A conversation can have at most ${MAX_THREAD_CC} people on Cc`,
      );
    }
    const ccUsers = allCcIds.length
      ? (
          await User.find({ _id: { $in: allCcIds } })
            .select("name email isActive")
            .lean()
        )
          // Deactivated colleagues drop off the thread's Cc automatically.
          .filter((u) => !!u.email && (u as any).isActive !== false)
          .map((u) => ({ _id: String(u._id), email: u.email as string }))
      : [];

    // IMPORTANT (Vercel): this MUST be awaited. A serverless function
    // is frozen the moment the response is sent, so the old
    // fire-and-forget `sendTrackedEmail(...).catch(...)` was routinely
    // killed mid-SMTP-handshake — leaving emails stuck on "Queued" or
    // marked failed with "SMTP send failed". sendTrackedEmail already
    // records success/failure on the EmailLog, so we just report it.
    // Upload attachments only now that every check has passed, so a
    // rejected email never leaves orphan files in S3.
    const { attachments, mailAttachments } = await collectAttachments(req);

    let delivered = true;
    let failureReason: string | undefined;
    try {
      await sendTrackedEmail({
        senderId,
        receiverId,
        receiverEmail: receiver.email,
        receiverName: receiver.name,
        receiverExternal,
        ccUsers,
        ccExternalEmails: bodyCcExternal,
        senderName: sender?.name,
        senderEmail: sender?.email,
        subject: subject?.trim() || "(No subject)",
        body: body.trim(),
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
        supervisorId: sender?.supervisorId,
        parentId: threadRootId,
        replyToEmailId,
        attachments,
        mailAttachments,
      });
    } catch (err: any) {
      delivered = false;
      failureReason = err?.message || "Unknown email error";
      console.error("Email send failed:", err);
      reportDeliveryFailure({
        channel: "email",
        route: "POST /emails/send",
        error: err,
        requestId: res.locals["requestId"],
        user: { id: req.user!.userId, role: req.user!.role },
      });
    }

    return res.json({
      success: true,
      data: { status: delivered ? "sent" : "failed", error: failureReason },
      message: delivered
        ? parentId
          ? `Reply sent to ${receiver.name}`
          : `Email sent to ${receiver.name}`
        : `Saved, but delivery failed: ${failureReason}. Use Retry in Sent.`,
    });
  } catch (err) {
    next(err);
    return;
  }
};

// =====================================================
// ↪️ FORWARD EMAIL
// Forwards one email (any message in a thread you are part of) to a person
// in the hub or to an address outside it, as a NEW conversation. The forwarded
// text and its From/Date/Subject header are built here from the stored email —
// never from the request — and the original attachments go along unless the
// sender switches them off.
//
// Hub recipients pass the same canSendTo rule as any new email, so forwarding
// can't be used to reach someone the sender couldn't email directly.
// =====================================================

/** Attachments worth re-sending: not the inline images embedded in the HTML body. */
const forwardableAttachments = (email: any) => {
  const body = String(email.body ?? "").toLowerCase();
  return (email.attachments ?? [])
    .filter((a: any) => {
      if (!a.contentId) return true;
      const cid = String(a.contentId).replace(/^<|>$/g, "").toLowerCase();
      return !body.includes(`cid:${cid}`);
    })
    .map((a: any) => ({
      fileKey: a.fileKey,
      filename: a.filename,
      mimeType: a.mimeType,
      size: a.size,
    }));
};

export const forwardEmail = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const senderId = req.user!.userId;
    const senderRole = req.user!.role;

    const uploadRefs = parseUploadRefs(req.body?.uploads);
    const bail = async (status: number, message: string) => {
      await discardDirectUploads(senderId, uploadRefs);
      return res.status(status).json({ success: false, message });
    };

    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) {
      return bail(404, "Email not found");
    }
    const original = await EmailLog.findById(id)
      .populate("senderId", "name email")
      .populate("receiverId", "name email");
    if (!original) return bail(404, "Email not found");

    // Only people who are part of the conversation can forward from it.
    const threadFields =
      "senderId externalSender receiverId externalRecipient ccIds threadParticipantIds parentId";
    const root = original.parentId
      ? await EmailLog.findById(original.parentId).select(threadFields)
      : original;
    if (!root || !isThreadParticipant(root, senderId)) {
      return bail(403, "Not part of this conversation");
    }

    // ── who it goes to ───────────────────────────────────────────
    const toExternal = parseExternalAddress(req.body?.toExternal);
    const ccExternal = parseExternalEmailList(req.body?.ccExternal);
    const receiverId: string = req.body?.receiverId
      ? String(req.body.receiverId)
      : "";
    if (!receiverId && !toExternal) {
      return bail(400, "Choose who to forward this to");
    }
    if (receiverId && toExternal) {
      return bail(
        400,
        "Choose either a person in the hub or an outside address, not both",
      );
    }
    if (receiverId) {
      if (!mongoose.Types.ObjectId.isValid(receiverId)) {
        return bail(404, "Recipient not found");
      }
      const { allowed, message } = await canEmail(
        senderId,
        senderRole,
        receiverId,
      );
      if (!allowed) return bail(403, message ?? "Not allowed");
    }

    const note = String(req.body?.body ?? "");
    if (note.length > FORWARD_NOTE_MAX) {
      return bail(
        400,
        `Your note can be at most ${FORWARD_NOTE_MAX} characters`,
      );
    }

    const [sender, receiverUser] = await Promise.all([
      User.findById(senderId).select("name email supervisorId").lean(),
      receiverId
        ? User.findOne({ _id: receiverId, isActive: true })
            .select("name email")
            .lean()
        : null,
    ]);
    const receiver = toExternal
      ? { email: toExternal.email, name: toExternal.name || toExternal.email }
      : receiverUser;
    if (!receiver?.email) return bail(404, "Recipient not found");

    if (toExternal || ccExternal.length) {
      const problem = await validateExternalRecipients({
        to: toExternal,
        cc: ccExternal,
        senderEmail: sender?.email,
      });
      if (problem) return bail(400, problem);
      const limited = await checkExternalRateLimit(senderId);
      if (limited) return bail(429, limited);
    }

    // ── Cc (hub people go through the same canSendTo gate) ───────
    const ccFiltered = [...new Set(parseIdList(req.body?.ccIds).map(String))].filter(
      (cid) =>
        mongoose.Types.ObjectId.isValid(cid) &&
        cid !== senderId &&
        cid !== receiverId,
    );
    if (ccFiltered.length > 10) {
      return bail(400, "You can add at most 10 people to the Cc at once");
    }
    for (const ccId of ccFiltered) {
      const { allowed, message } = await canEmail(senderId, senderRole, ccId);
      if (!allowed) return bail(403, `Cannot CC this person: ${message}`);
    }
    const ccUsers = ccFiltered.length
      ? (
          await User.find({ _id: { $in: ccFiltered } })
            .select("name email isActive")
            .lean()
        )
          .filter((u) => !!u.email && (u as any).isActive !== false)
          .map((u) => ({ _id: String(u._id), email: u.email as string }))
      : [];

    // ── the forwarded text ───────────────────────────────────────
    const o: any = original;
    const origSubject: string = o.subject || "(No subject)";
    const subject = (
      String(req.body?.subject ?? "").trim() ||
      (/^fwd?:/i.test(origSubject) ? origSubject : `Fwd: ${origSubject}`)
    ).slice(0, 150);
    const toLine: string = o.toAddresses?.length
      ? o.toAddresses.join(", ")
      : o.receiverId?.email
        ? `${o.receiverId.name} <${o.receiverId.email}>`
        : (o.externalRecipient?.email ?? o.toEmail);
    const forwardedBody = buildForwardedBody(note, {
      fromName:
        o.senderId?.name ??
        o.externalSender?.name ??
        o.externalSender?.email ??
        "Unknown sender",
      fromEmail: o.senderId?.email ?? o.externalSender?.email,
      toLine,
      date: o.sentAt ?? o.createdAt,
      subject: origSubject,
      body: o.body ?? "",
    });

    // ── attachments: the original's (optional) + anything newly added ──
    // The forwarded copy points at the same stored files — nothing deletes
    // an email's files, so no second copy in S3 is needed.
    const includeOriginal =
      String(req.body?.includeAttachments ?? "true").toLowerCase() !== "false";
    const originalAtts = includeOriginal ? forwardableAttachments(o) : [];
    const originalBytes = originalAtts.reduce(
      (sum: number, a: any) => sum + (a.size ?? 0),
      0,
    );
    if (originalBytes > MAX_DIRECT_TOTAL_BYTES) {
      return bail(
        400,
        `The attachments are larger than the ${Math.round(MAX_DIRECT_TOTAL_BYTES / 1024 / 1024)} MB limit. Turn them off to forward the text only`,
      );
    }
    let originalMail: Awaited<ReturnType<typeof loadMailAttachments>> = [];
    if (originalAtts.length) {
      try {
        originalMail = await loadMailAttachments(originalAtts);
      } catch (err) {
        console.error("Forward: could not load original attachments", err);
        return bail(502, "Couldn't load the original attachments. Try again");
      }
    }
    const added = await collectAttachments(req);
    const attachments = [...originalAtts, ...(added.attachments ?? [])];
    const mailAttachments = [
      ...originalMail,
      ...(added.mailAttachments ?? []),
    ];

    let delivered = true;
    let failureReason: string | undefined;
    try {
      await sendTrackedEmail({
        senderId,
        receiverId: receiverId || undefined,
        receiverEmail: receiver.email,
        receiverName: receiver.name,
        receiverExternal: toExternal ?? undefined,
        ccUsers,
        ccExternalEmails: ccExternal,
        forwardedFromId: String(original._id),
        senderName: sender?.name,
        senderEmail: sender?.email,
        subject,
        body: forwardedBody,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
        supervisorId: sender?.supervisorId,
        attachments: attachments.length ? attachments : undefined,
        mailAttachments: mailAttachments.length ? mailAttachments : undefined,
      });
    } catch (err: any) {
      delivered = false;
      failureReason = err?.message || "Unknown email error";
      console.error("Forward failed:", err);
      reportDeliveryFailure({
        channel: "email",
        route: "POST /emails/:id/forward",
        error: err,
        requestId: res.locals["requestId"],
        user: { id: req.user!.userId, role: req.user!.role },
      });
    }

    return res.json({
      success: true,
      data: { status: delivered ? "sent" : "failed", error: failureReason },
      message: delivered
        ? `Forwarded to ${receiver.name}`
        : `Saved, but delivery failed: ${failureReason}. Use Retry in Sent.`,
    });
  } catch (err) {
    next(err);
    return;
  }
};

// ── Shared pagination helper — mirrors messageController's ──────────
const parsePage = (q: Record<string, string>) => ({
  page: Math.max(1, parseInt(q.page ?? "1", 10)),
  limit: Math.min(50, parseInt(q.limit ?? "20", 10)),
});

// ── Email search ────────────────────────────────────────────────────
// Optional query params on /emails/inbox and /emails/sent:
//   q       free text — matches subject, preview, addresses, and the names or
//           emails of the people on the email
//   from/to ISO dates — when the email was sent/received (inclusive)
// The inbox also takes unread=1 (see getInboxEmails).
// A match anywhere in a thread (a reply, not just the first email) brings
// that whole thread up, and the user's normal access rules still apply.
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface EmailSearch {
  q?: string;
  from?: Date;
  to?: Date;
}

const parseEmailSearch = (query: Record<string, unknown>): EmailSearch | null => {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const date = (v: unknown) => {
    const s = str(v);
    if (!s) return undefined;
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? undefined : d;
  };
  const q = str(query.q).slice(0, 100);
  const from = date(query.from);
  const to = date(query.to);
  if (!q && !from && !to) return null;
  return { q: q || undefined, from, to };
};

/**
 * Narrows a list's root filter to the threads that match the search.
 * rootFilter is applied first, so search can never reveal anything the
 * user couldn't already see in that list.
 */
const withEmailSearch = async (
  rootFilter: Record<string, unknown>,
  search: EmailSearch | null,
): Promise<Record<string, unknown>> => {
  if (!search) return rootFilter;

  const rootIds = await EmailLog.find(rootFilter).distinct("_id");
  const conditions: Record<string, unknown>[] = [];

  if (search.q) {
    const rx = new RegExp(escapeRegex(search.q), "i");
    const people = await User.find({ $or: [{ name: rx }, { email: rx }] })
      .select("_id")
      .limit(100)
      .lean();
    const personIds = people.map((p) => p._id);
    conditions.push({
      $or: [
        { subject: rx },
        { bodyPreview: rx },
        { toEmail: rx },
        { ccEmails: rx },
        // Mail from / replies to people outside the hub.
        { "externalSender.email": rx },
        { "externalSender.name": rx },
        { "externalRecipient.email": rx },
        ...(personIds.length
          ? [
              { senderId: { $in: personIds } },
              { receiverId: { $in: personIds } },
              { ccIds: { $in: personIds } },
            ]
          : []),
      ],
    });
  }

  if (search.from || search.to) {
    const range = {
      ...(search.from && { $gte: search.from }),
      ...(search.to && { $lte: search.to }),
    };
    // sentAt is the real send/receive time (synced emails get their original
    // one); createdAt is the fallback for anything not delivered yet.
    conditions.push({
      $or: [
        { sentAt: range },
        { sentAt: { $exists: false }, createdAt: range },
      ],
    });
  }

  const matches = await EmailLog.find({
    $and: [
      { $or: [{ _id: { $in: rootIds } }, { parentId: { $in: rootIds } }] },
      ...conditions,
    ],
  })
    .select("_id parentId")
    .lean();

  const matchedRootIds = [
    ...new Set(matches.map((m) => String(m.parentId ?? m._id))),
  ];
  return { $and: [rootFilter, { _id: { $in: matchedRootIds } }] };
};

export const getSentEmails = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user!.userId;
    const { page, limit } = parsePage(req.query as Record<string, string>);
    const skip = (page - 1) * limit;

    const baseFilter = {
      senderId: userId,
      parentId: null,
      ...notBroadcastDuplicate,
    };
    const rootFilter = await withEmailSearch(
      baseFilter,
      parseEmailSearch(req.query),
    );

    const [emails, total] = await Promise.all([
      EmailLog.find(rootFilter)
        // senderId is always the current user here (rootFilter pins it),
        // but it still needs populating — the frontend's thread view
        // reads senderId.name/.role generically for BOTH parties (it
        // doesn't special-case "I already know who I am"), so leaving
        // this unpopulated meant otherParty.name.charAt(0) crashed the
        // whole page the moment someone opened one of their own sent
        // emails. getInboxEmails right below already does this correctly.
        .populate("senderId", "name email role")
        .populate("receiverId", "name email role")
        .populate("ccIds", "name email role")
        .sort({ lastMessageAt: -1 })
        .skip(skip)
        .limit(limit),
      EmailLog.countDocuments(rootFilter),
    ]);

    res.json({
      success: true,
      data: { emails: emails.map((e) => serializeEmail(e, false, userId)) },
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    next(err);
  }
};

// =====================================================
// 📥 GET INBOX EMAILS
// Mirrors getSentEmails but for the recipient side, so the frontend
// can offer an Inbox view for Emails the same way Messages already
// has an inbox/sent split. Only root emails are returned — replies
// live under their thread and surface via hasUnreadReplies, exactly
// like getInbox does for Messages.
// =====================================================
export const getInboxEmails = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user!.userId;
    const { page, limit } = parsePage(req.query as Record<string, string>);
    const skip = (page - 1) * limit;

    // The inbox is mail OTHER people sent me (to me, Cc'd, or as a thread
    // participant). Mail I sent lives in Sent only — it must not appear here.
    // One exception keeps conversations working: when someone replies to a
    // thread I started, that thread surfaces here (it has a reply for me).
    const me = new mongoose.Types.ObjectId(userId);
    const threadsRepliedToMe = await EmailLog.distinct("parentId", {
      parentId: { $ne: null },
      senderId: { $ne: me },
      $or: [{ receiverId: me }, { ccIds: me }],
    });
    const baseFilter = {
      $or: [
        { receiverId: userId, parentId: null, senderId: { $ne: userId } },
        { ccIds: userId, parentId: null, senderId: { $ne: userId } },
        // Anyone else on the thread — e.g. added to the Cc of a later
        // reply — sees the conversation in their inbox too.
        {
          threadParticipantIds: userId,
          parentId: null,
          senderId: { $ne: userId },
          receiverId: { $ne: userId },
        },
        { _id: { $in: threadsRepliedToMe }, parentId: null },
      ],
    };
    // ?unread=1 — only conversations with something I haven't opened: an
    // email addressed to me, one I'm Cc'd on, or a thread with an unread reply.
    let visibleFilter: Record<string, unknown> = baseFilter;
    if (req.query.unread === "1") {
      const unreadForMe = [
        { receiverId: userId, isRead: false },
        { ccIds: userId, ccReadBy: { $ne: userId } },
      ];
      const threadsWithUnreadReplies = await EmailLog.distinct("parentId", {
        parentId: { $ne: null },
        $or: unreadForMe,
      });
      visibleFilter = {
        $and: [
          baseFilter,
          { $or: [...unreadForMe, { _id: { $in: threadsWithUnreadReplies } }] },
        ],
      };
    }
    const rootFilter = await withEmailSearch(
      visibleFilter,
      parseEmailSearch(req.query),
    );

    const [emails, total] = await Promise.all([
      EmailLog.find(rootFilter)
        .populate("senderId", "name email role")
        .populate("receiverId", "name email role")
        .populate("ccIds", "name email role")
        .sort({ lastMessageAt: -1 })
        .skip(skip)
        .limit(limit),
      EmailLog.countDocuments(rootFilter),
    ]);

    const threadIds = emails.map((e) => e._id);
    const unreadReplyCounts = threadIds.length
      ? await EmailLog.aggregate([
          {
            $match: {
              parentId: { $in: threadIds },
              // Unread for me as the recipient, or as someone Cc'd.
              $or: [
                { receiverId: me, isRead: false },
                { ccIds: me, ccReadBy: { $ne: me } },
              ],
            },
          },
          { $group: { _id: "$parentId", count: { $sum: 1 } } },
        ])
      : [];
    const unreadByThread = new Map(
      unreadReplyCounts.map((r) => [r._id.toString(), r.count]),
    );
    // A thread I started surfaces here only because someone replied. Showing my
    // OWN original in the Inbox would list the same email in Sent and Inbox, so
    // describe the row by the newest reply I RECEIVED instead (the card shows
    // that; opening it still opens the whole thread).
    const ownRootIds = emails
      .filter((e) => idOf((e as any).senderId) === userId)
      .map((e) => e._id);
    const latestIncomingByThread = new Map<string, any>();
    if (ownRootIds.length) {
      const incoming = await EmailLog.find({
        parentId: { $in: ownRootIds },
        senderId: { $ne: me },
        $or: [{ receiverId: me }, { ccIds: me }],
      })
        .populate("senderId", "name email role")
        .sort({ sentAt: -1, createdAt: -1 });
      for (const r of incoming) {
        const key = String(r.parentId);
        if (!latestIncomingByThread.has(key)) latestIncomingByThread.set(key, r);
      }
    }
    const emailsWithUnread = emails.map((e) => {
      const base = serializeEmail(e, false, userId);
      const reply = latestIncomingByThread.get(e._id.toString());
      const unreadReplies = unreadByThread.get(e._id.toString()) ?? 0;
      if (!reply) {
        return { ...base, hasUnreadReplies: unreadReplies > 0 };
      }
      const r = serializeEmail(reply, false, userId);
      return {
        ...base,
        // The row itself is the reply, so its own read state says it all.
        isRead: unreadReplies === 0,
        hasUnreadReplies: false,
        latestIncoming: {
          senderId: r.senderId,
          subject: r.subject || base.subject,
          body: r.body,
          attachments: r.attachments,
          sentAt: r.sentAt,
          createdAt: r.createdAt,
          source: r.source,
          isRead: unreadReplies === 0,
        },
      };
    });

    res.json({
      success: true,
      data: { emails: emailsWithUnread },
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    next(err);
  }
};

// =====================================================
// 🧵 GET EMAIL THREAD
// Returns the root email plus its paginated replies (oldest first),
// exactly mirroring getThread for Messages.
// =====================================================
export const getEmailThread = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;
    const { page, limit } = parsePage(req.query as Record<string, string>);
    const skip = (page - 1) * limit;

    const parent = await EmailLog.findById(id)
      .populate("senderId", "name email role")
      .populate("receiverId", "name email role")
      .populate("ccIds", "name email role");

    if (!parent) {
      return res
        .status(404)
        .json({ success: false, message: "Email not found" });
    }

    // Sender, recipient, anyone Cc'd, or anyone added to the thread later.
    if (!isThreadParticipant(parent, userId)) {
      return res
        .status(403)
        .json({ success: false, message: "Not part of this conversation" });
    }

    const [replies, totalReplies] = await Promise.all([
      EmailLog.find({ parentId: id })
        .populate("senderId", "name email role")
        .populate("receiverId", "name email role")
        .populate("ccIds", "name email role")
        .sort({ createdAt: 1 })
        .skip(skip)
        .limit(limit),
      EmailLog.countDocuments({ parentId: id }),
    ]);

    // Everyone in the conversation, and exactly who a reply from this
    // person would go To / Cc — so the UI can show it before they send.
    const reply = await resolveReplyRecipients(parent, userId);
    const people = await User.find({
      _id: {
        $in: [
          ...new Set(
            [...participantIdsOf(parent), reply.toId].filter(
              (id): id is string => !!id,
            ),
          ),
        ],
      },
    })
      .select("name email role")
      .lean();
    const byId = new Map(people.map((u) => [String(u._id), u]));
    const pick = (uid: string | null) => (uid ? byId.get(uid) : undefined);

    res.json({
      success: true,
      data: {
        parent: serializeEmail(parent, true, userId),
        replies: replies.map((r) => serializeEmail(r, true, userId)),
        participants: participantIdsOf(parent)
          .map(pick)
          .filter((u): u is NonNullable<typeof u> => !!u),
        replyTo: {
          to: reply.toExternal
            ? {
                _id: `external:${reply.toExternal.email}`,
                name: reply.toExternal.name || reply.toExternal.email,
                email: reply.toExternal.email,
                role: "external",
              }
            : (pick(reply.toId) ?? null),
          cc: reply.ccIds
            .map(pick)
            .filter((u): u is NonNullable<typeof u> => !!u),
        },
      },
      pagination: {
        page,
        limit,
        total: totalReplies,
        totalPages: Math.ceil(totalReplies / limit),
      },
    });
    return;
  } catch (err) {
    next(err);
    return;
  }
};

// =====================================================
// ✅ MARK EMAIL READ
// Only the recipient can mark their own inbox email as read.
// =====================================================
export const markEmailRead = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;

    const email = await EmailLog.findById(id).select(
      "receiverId ccIds isRead readAt",
    );
    if (!email) {
      return res
        .status(404)
        .json({ success: false, message: "Email not found" });
    }

    // Someone who was only Cc'd keeps their own read state, separate from
    // the recipient's — opening the email must not mark it read for them.
    if (
      String(email.receiverId) !== userId &&
      (email.ccIds ?? []).some((c) => String(c) === userId)
    ) {
      await EmailLog.updateOne(
        { _id: email._id },
        { $addToSet: { ccReadBy: userId } },
      );
      res.json({ success: true });
      return;
    }

    if (String(email.receiverId) !== userId) {
      return res
        .status(403)
        .json({ success: false, message: "Not your email" });
    }

    email.isRead = true;
    email.readAt = new Date();
    await email.save();

    res.json({ success: true });
    return;
  } catch (err) {
    next(err);
    return;
  }
};

// =====================================================
// 🔢 UNREAD EMAIL COUNT
// Used to drive the sidebar badge on the (now-separate) Emails page,
// same pattern as Messages' unread-count.
// =====================================================
export const getUnreadEmailCount = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user!.userId;
    // Emails addressed to me, plus emails I'm Cc'd on and haven't opened.
    const [addressed, copied] = await Promise.all([
      EmailLog.countDocuments({ receiverId: userId, isRead: false }),
      EmailLog.countDocuments({ ccIds: userId, ccReadBy: { $ne: userId } }),
    ]);
    res.json({ success: true, data: { unreadCount: addressed + copied } });
  } catch (err) {
    next(err);
  }
};

export const retryEmail = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { id } = req.params;

    const email = await EmailLog.findById(id).populate("senderId receiverId");

    if (!email) {
      return res
        .status(404)
        .json({ success: false, message: "Email not found" });
    }

    // Only the original sender (or CEO) may retry — previously any
    // logged-in user who guessed an id could re-fire someone's email.
    const retrier = req.user!;
    const senderOwnerId = String(
      (email.senderId as any)?._id ?? email.senderId,
    );
    if (retrier.role !== "ceo" && senderOwnerId !== retrier.userId) {
      return res
        .status(403)
        .json({ success: false, message: "Not your email" });
    }

    if (email.status !== "failed") {
      return res
        .status(400)
        .json({ success: false, message: "Only failed emails can be retried" });
    }

    // Announcement: retry every copy that failed, in one BCC send.
    if (email.broadcastId) {
      const failedCopies = await EmailLog.find({
        broadcastId: email.broadcastId,
        status: "failed",
      }).select("_id toEmail");
      try {
        const result = await sendDirectUserEmail({
          toEmail:
            (email.senderId as any)?.email || process.env.SMTP_USER || "",
          bccEmails: failedCopies.map((c) => c.toEmail),
          fromName: (email.senderId as any)?.name ?? "PeakInsights",
          fromEmail: (email.senderId as any)?.email,
          subject: email.subject,
          body: email.body,
          attachments: await loadMailAttachments(email.attachments),
          broadcast: true,
        });
        await EmailLog.updateMany(
          { _id: { $in: failedCopies.map((c) => c._id) } },
          {
            status: "sent",
            error: null,
            sentAt: new Date(),
            messageId: result?.messageId,
          },
        );
        res.json({
          success: true,
          message: `Announcement re-sent to ${failedCopies.length} recipient(s)`,
        });
        return;
      } catch (sendErr: any) {
        const reason = sendErr?.message || "Unknown email error";
        reportDeliveryFailure({
          channel: "email",
          route: "POST /emails/:id/retry",
          error: sendErr,
          requestId: res.locals["requestId"],
          user: { id: req.user!.userId, role: req.user!.role },
        });
        await EmailLog.updateMany(
          { _id: { $in: failedCopies.map((c) => c._id) } },
          { error: reason },
        );
        return res
          .status(502)
          .json({ success: false, message: `Retry failed: ${reason}` });
      }
    }

    let result: { messageId?: string };
    try {
      result = await sendDirectUserEmail({
        toEmail: email.toEmail,
        ccEmails: email.ccEmails ?? undefined,
        toName:
          (email.receiverId as any)?.name ??
          email.externalRecipient?.name ??
          email.externalRecipient?.email,
        fromName: (email.senderId as any)?.name ?? "PeakInsights",
        fromEmail: (email.senderId as any)?.email,
        subject: email.subject,
        body: email.body,
        attachments: await loadMailAttachments(email.attachments),
      });
    } catch (sendErr: any) {
      const reason = sendErr?.message || "Unknown email error";
      reportDeliveryFailure({
        channel: "email",
        route: "POST /emails/:id/retry",
        error: sendErr,
        requestId: res.locals["requestId"],
        user: { id: req.user!.userId, role: req.user!.role },
      });
      await EmailLog.findByIdAndUpdate(id, { error: reason });
      return res.status(502).json({
        success: false,
        message: `Retry failed: ${reason}`,
      });
    }

    await EmailLog.findByIdAndUpdate(id, {
      status: "sent",
      error: null,
      sentAt: new Date(),
      messageId: result?.messageId,
    });

    res.json({ success: true, message: "Email retried successfully" });
    return;
  } catch (err) {
    next(err);
    return;
  }
};

export const getEmailAnalytics = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const match =
      req.user?.role === "ceo" || req.user?.role === "tech"
        ? { senderId: { $exists: true } }
        : { senderId: req.user!.userId };

    const stats = await EmailLog.aggregate([
      { $match: match },

      {
        $facet: {
          statusBreakdown: [{ $group: { _id: "$status", count: { $sum: 1 } } }],

          volumeOverTime: [
            {
              $group: {
                _id: {
                  $dateToString: { format: "%Y-%m", date: "$createdAt" },
                },
                sent: { $sum: { $cond: [{ $eq: ["$status", "sent"] }, 1, 0] } },
                failed: {
                  $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] },
                },
              },
            },
            { $sort: { _id: 1 } },
          ],

          topSenders: [
            {
              $group: {
                _id: "$senderId",
                total: { $sum: 1 },
                failed: {
                  $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] },
                },
              },
            },
            { $sort: { total: -1 } },
            { $limit: 10 },
            {
              $lookup: {
                from: "users",
                localField: "_id",
                foreignField: "_id",
                as: "user",
              },
            },
            { $unwind: "$user" },
          ],

          failureRate: [
            {
              $group: {
                _id: null,
                total: { $sum: 1 },
                failed: {
                  $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] },
                },
              },
            },
            {
              $project: {
                failureRate: {
                  $divide: ["$failed", "$total"],
                },
              },
            },
          ],
        },
      },
    ]);

    res.json({
      success: true,
      data: stats[0],
    });
  } catch (err) {
    next(err);
  }
};

// =====================================================
// 🔄 SYNC NOW
// Pulls the caller's own connected mailbox immediately instead of
// waiting for the next scheduled run. Throttled per user so the button
// can't hammer the mail provider.
// =====================================================
const lastManualSync = new Map<string, number>();
const MANUAL_SYNC_COOLDOWN_MS = 20_000;

export const syncEmailsNow = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user!.userId;
    const last = lastManualSync.get(userId) ?? 0;
    if (Date.now() - last < MANUAL_SYNC_COOLDOWN_MS) {
      return res.json({
        success: true,
        data: { throttled: true, connected: true },
        message: "Just synced — try again in a few seconds",
      });
    }
    lastManualSync.set(userId, Date.now());

    const result = await syncMyMailbox(userId);
    if (!result) {
      return res.json({
        success: true,
        data: { connected: false },
        message: "No mailbox connected — connect Zoho in your profile to sync",
      });
    }
    return res.json({
      success: true,
      data: { connected: true, ...result },
      message:
        `Synced — ${result.messagesSynced} new email(s)` +
        (result.attachmentsRestored
          ? `, attachments restored on ${result.attachmentsRestored} older email(s)`
          : "") +
        (result.backfillPending
          ? ". Older emails are still being checked — press refresh again"
          : ""),
    });
  } catch (err) {
    next(err);
    return;
  }
};

// =====================================================
// 📣 ANNOUNCEMENT AUDIENCE
// Tells the compose screen whether to offer "Send to everyone"
// and how many people it would reach.
// =====================================================
const getBroadcastAudienceUsers = (senderId: string) =>
  User.find({
    _id: { $ne: senderId },
    isActive: true,
    email: { $exists: true, $ne: "" },
  })
    .select("name email")
    .lean();

export const getBroadcastAudience = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const allowed = canBroadcast(req.user!.role);
    const recipientCount = allowed
      ? await User.countDocuments({
          _id: { $ne: req.user!.userId },
          isActive: true,
          email: { $exists: true, $ne: "" },
        })
      : 0;
    res.json({ success: true, data: { allowed, recipientCount } });
  } catch (err) {
    next(err);
  }
};

// =====================================================
// 📣 SEND TO EVERYONE
// General information for all users. Each person gets their own
// inbox copy (so they can read, and reply privately to the sender);
// delivery is one BCC email per batch so addresses aren't exposed.
// =====================================================
// Announcements per user per hour. Keeps one person from flooding everyone —
// and from getting the shared SMTP account flagged. 0 disables the limit.
const BROADCAST_MAX_PER_HOUR =
  Number(process.env.EMAIL_BROADCAST_MAX_PER_HOUR ?? 10);

export const sendBroadcast = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const senderId = req.user!.userId;
    const uploadRefs = parseUploadRefs(req.body?.uploads);
    const bail = async (status: number, message: string) => {
      await discardDirectUploads(senderId, uploadRefs);
      return res.status(status).json({ success: false, message });
    };
    if (!canBroadcast(req.user!.role)) {
      return bail(403, "You are not allowed to email all users");
    }

    const { subject, body } = req.body;
    if (!subject?.trim() || !body?.trim()) {
      return bail(400, "Subject and message are required");
    }

    if (BROADCAST_MAX_PER_HOUR > 0) {
      const recent = await EmailLog.countDocuments({
        senderId,
        broadcastLead: true,
        createdAt: { $gte: new Date(Date.now() - 60 * 60 * 1000) },
      });
      if (recent >= BROADCAST_MAX_PER_HOUR) {
        return bail(
          429,
          `You can send at most ${BROADCAST_MAX_PER_HOUR} announcements per hour`,
        );
      }
    }

    const [sender, users] = await Promise.all([
      User.findById(senderId).select("name email supervisorId").lean(),
      getBroadcastAudienceUsers(senderId),
    ]);
    if (users.length === 0) {
      return bail(400, "There is nobody to send this to");
    }

    const { attachments, mailAttachments } = await collectAttachments(req);

    const result = await sendBroadcastEmail({
      senderId,
      senderName: sender?.name,
      senderEmail: sender?.email,
      recipients: users.map((u) => ({
        _id: String(u._id),
        email: u.email as string,
      })),
      subject: subject.trim(),
      body: body.trim(),
      attachments,
      mailAttachments,
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      supervisorId: sender?.supervisorId,
    });

    if (result.failed > 0)
      reportDeliveryFailure({
        channel: "email",
        route: `${req.method} /emails/broadcast`,
        reason: result.firstError ?? "Some recipients failed",
        requestId: res.locals["requestId"],
        user: { id: req.user!.userId, role: req.user!.role },
      });
    const allFailed = result.sent === 0;
    return res.json({
      success: true,
      data: {
        status: allFailed ? "failed" : result.failed ? "partial" : "sent",
        total: result.total,
        sent: result.sent,
        failed: result.failed,
        error: result.firstError,
      },
      message: allFailed
        ? `Saved, but delivery failed: ${result.firstError}. Use Retry in Sent.`
        : result.failed
          ? `Sent to ${result.sent} of ${result.total} people — ${result.failed} failed. Use Retry in Sent.`
          : `Announcement sent to ${result.total} people`,
    });
  } catch (err) {
    next(err);
    return;
  }
};

// =====================================================
// 👥 SEND TO SELECTED PEOPLE
// One email to a hand-picked group (2+ people). Same delivery model as
// "everyone" — each person gets their own inbox copy and can reply
// privately — but every recipient is checked with the same canEmail rule
// as a one-to-one email, so nobody can be reached through this that
// couldn't be emailed directly.
// =====================================================
export const GROUP_MAX_RECIPIENTS =
  Number(process.env.EMAIL_GROUP_MAX_RECIPIENTS ?? 50);

/** recipientIds arrives as a JSON array, a repeated field, or CSV (multipart). */
export const parseRecipientIds = (raw: unknown): string[] => {
  let list: unknown = raw;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (s.startsWith("[")) {
      try {
        list = JSON.parse(s);
      } catch {
        list = [];
      }
    } else {
      list = s.split(",");
    }
  }
  if (!Array.isArray(list)) return [];
  const ids = list
    .map((v) => String(v).trim())
    .filter((v) => mongoose.Types.ObjectId.isValid(v));
  return [...new Set(ids)];
};

/** A list of plain strings arriving as a JSON array, repeated field, or CSV. */
export const parseStringList = (raw: unknown): string[] => {
  let list: unknown = raw;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t.startsWith("[")) {
      try {
        list = JSON.parse(t);
      } catch {
        list = [];
      }
    } else {
      list = t.split(",");
    }
  }
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((v) => String(v).trim()).filter(Boolean))];
};

export const sendToSelected = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const senderId = req.user!.userId;
    const uploadRefs = parseUploadRefs(req.body?.uploads);
    const bail = async (status: number, message: string) => {
      await discardDirectUploads(senderId, uploadRefs);
      return res.status(status).json({ success: false, message });
    };

    const { subject, body } = req.body;
    if (!subject?.trim() || !body?.trim()) {
      return bail(400, "Subject and message are required");
    }

    const audience: "selected" | "team" =
      (req as any)._groupAudience === "team" ? "team" : "selected";
    // The CEO belongs to every team, so they can pick any role group or
    // department (teamKeys). Everyone else emails their own team.
    const teamKeys = parseStringList(req.body?.teamKeys ?? req.body?.["teamKeys[]"]);
    const useOrgTeams =
      audience === "team" && req.user!.role === "ceo" && teamKeys.length > 0;
    const recipientIds =
      audience === "team"
        ? useOrgTeams
          ? (await getUsersForTeamKeys(teamKeys, senderId)).map((u) => u._id)
          : (await getTeamMembers(senderId)).map((u) => String(u._id))
        : parseRecipientIds(
            req.body?.recipientIds ?? req.body?.["recipientIds[]"],
          ).filter((id) => id !== senderId);
    if (audience === "team" && recipientIds.length === 0) {
      return bail(400, "You don't have any team members to email yet");
    }
    if (audience === "selected" && recipientIds.length < 2) {
      return bail(400, "Select at least two people (use a normal email for one)");
    }
    if (GROUP_MAX_RECIPIENTS > 0 && recipientIds.length > GROUP_MAX_RECIPIENTS) {
      return bail(
        400,
        `You can email at most ${GROUP_MAX_RECIPIENTS} people at once`,
      );
    }

    // Shares the announcement hourly cap so groups can't be used to flood.
    if (BROADCAST_MAX_PER_HOUR > 0) {
      const recent = await EmailLog.countDocuments({
        senderId,
        broadcastLead: true,
        createdAt: { $gte: new Date(Date.now() - 60 * 60 * 1000) },
      });
      if (recent >= BROADCAST_MAX_PER_HOUR) {
        return bail(
          429,
          `You can send at most ${BROADCAST_MAX_PER_HOUR} group emails per hour`,
        );
      }
    }

    const users = await User.find({
      _id: { $in: recipientIds },
      isActive: true,
      email: { $exists: true, $ne: "" },
    })
      .select("name email")
      .lean();
    if (users.length !== recipientIds.length) {
      return bail(
        400,
        "Some selected people were not found, are inactive, or have no email address",
      );
    }

    // Every recipient must pass the one-to-one rule.
    const checks = await Promise.all(
      users.map(async (u) => ({
        name: u.name,
        ...(await canEmail(senderId, req.user!.role, String(u._id))),
      })),
    );
    const denied = checks.filter((c) => !c.allowed).map((c) => c.name);
    if (denied.length) {
      return bail(403, `You can't email: ${denied.join(", ")}`);
    }

    const sender = await User.findById(senderId)
      .select("name email supervisorId")
      .lean();
    const { attachments, mailAttachments } = await collectAttachments(req);

    const result = await sendBroadcastEmail({
      senderId,
      senderName: sender?.name,
      senderEmail: sender?.email,
      audience,
      recipients: users.map((u) => ({
        _id: String(u._id),
        email: u.email as string,
      })),
      subject: subject.trim(),
      body: body.trim(),
      attachments,
      mailAttachments,
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      supervisorId: sender?.supervisorId,
    });

    if (result.failed > 0)
      reportDeliveryFailure({
        channel: "email",
        route: `${req.method} /emails/broadcast`,
        reason: result.firstError ?? "Some recipients failed",
        requestId: res.locals["requestId"],
        user: { id: req.user!.userId, role: req.user!.role },
      });
    const allFailed = result.sent === 0;
    return res.json({
      success: true,
      data: {
        status: allFailed ? "failed" : result.failed ? "partial" : "sent",
        total: result.total,
        sent: result.sent,
        failed: result.failed,
        error: result.firstError,
      },
      message: allFailed
        ? `Saved, but delivery failed: ${result.firstError}. Use Retry in Sent.`
        : result.failed
          ? `Sent to ${result.sent} of ${result.total} people — ${result.failed} failed. Use Retry in Sent.`
          : `Email sent to ${result.total} people`,
    });
  } catch (err) {
    next(err);
    return;
  }
};

/** Email to my team members — same flow as a selected group, with the
 *  recipients worked out on the server. */
export const sendToTeam = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  (req as any)._groupAudience = "team";
  return sendToSelected(req, res, next);
};

// =====================================================
// 📎 DIRECT-TO-S3 ATTACHMENT UPLOADS
// Step 1 of 2: the browser asks for upload slots, PUTs the files straight to
// S3, then sends the email with the returned references (`uploads`).
// =====================================================
export const getAttachmentLimits = (
  _req: AuthRequest,
  res: Response,
) => {
  res.json({
    success: true,
    data: {
      maxFiles: MAX_DIRECT_FILES,
      maxTotalBytes: MAX_DIRECT_TOTAL_BYTES,
    },
  });
};

export const presignAttachmentUploads = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!allowPresign(req.user!.userId)) {
      return res.status(429).json({
        success: false,
        message: "Too many upload requests — try again in a few minutes",
      });
    }
    const uploads = await createAttachmentUploads(
      req.user!.userId,
      req.body?.files,
    );
    return res.json({ success: true, data: { uploads } });
  } catch (err) {
    next(err);
    return;
  }
};

// =====================================================
// 👥 EMAIL CONTACTS
// People the caller can email one-to-one. Matches canEmail: admins see
// everyone, supervisors see their team + admins, and every other staff
// role sees their supervisor AND the CEO.
// =====================================================
export const getEmailContacts = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    // Anyone can email anyone: every other active user with an email address.
    const contacts = await User.find({
      _id: { $ne: req.user!.userId },
      isActive: true,
      email: { $exists: true, $ne: "" },
    })
      .select("_id name email role profilePicture department")
      .sort({ name: 1 })
      .lean();

    res.json({ success: true, data: { contacts } });
  } catch (err) {
    next(err);
  }
};