import mongoose, { Document, Schema } from "mongoose";
import type { IEmailAttachment } from "./EmailLog";

/**
 * An email the user wrote now but asked us to send later.
 *
 * It lives in its own collection (not in EmailLog) on purpose: EmailLog rows
 * are real, already-sent (or being-sent) mail that show up in inboxes and Sent
 * lists. A scheduled email must stay invisible to recipients until the moment
 * it goes out, at which point the normal send pipeline creates the EmailLog
 * rows exactly as if the user had pressed Send then.
 *
 * Recipients are stored as INTENT (who was picked / which team) and resolved
 * again at send time, so someone deactivated in between is not emailed and
 * permissions are re-checked.
 */
export type ScheduledEmailKind =
  | "direct" // one person (+ optional Cc)
  | "reply" // reply on an existing thread
  | "group" // hand-picked people (2+)
  | "team" // my team / chosen org teams
  | "everyone"; // announcement

export type ScheduledEmailStatus =
  | "scheduled" // waiting for its time
  | "sending" // claimed by a worker right now
  | "sent" // delivered (or at least handed to the send pipeline)
  | "failed" // could not be sent — see `error`
  | "cancelled"; // user cancelled / dismissed

export interface IScheduledEmail extends Document {
  _id: mongoose.Types.ObjectId;
  senderId: mongoose.Types.ObjectId;
  kind: ScheduledEmailKind;

  /** The instant to send (UTC). */
  scheduledFor: Date;
  status: ScheduledEmailStatus;

  subject: string;
  body: string;
  attachments?: IEmailAttachment[];

  // ── who (intent, re-resolved at send time) ───────────────────
  receiverId?: mongoose.Types.ObjectId; // direct
  ccIds?: mongoose.Types.ObjectId[]; // direct / reply (people ADDED to Cc)
  parentId?: mongoose.Types.ObjectId; // reply: thread root
  recipientIds?: mongoose.Types.ObjectId[]; // group
  teamKeys?: string[]; // team (CEO picking org teams)
  /** Human text for lists, e.g. "Jane Doe", "Jane Doe +2 more", "Everyone". */
  recipientLabel: string;
  recipientCount: number;

  // ── request context for the audit trail ──────────────────────
  ipAddress?: string;
  userAgent?: string;

  // ── dispatch bookkeeping ─────────────────────────────────────
  lockedAt?: Date;
  attempts: number;
  sentAt?: Date;
  error?: string;
  /** The EmailLog row created when delivery was attempted and failed. */
  emailLogId?: mongoose.Types.ObjectId;

  createdAt: Date;
  updatedAt: Date;
}

const AttachmentSchema = new Schema(
  {
    fileKey: { type: String, required: true },
    filename: { type: String, required: true },
    mimeType: { type: String },
    size: { type: Number },
  },
  { _id: true },
);

const ScheduledEmailSchema = new Schema<IScheduledEmail>(
  {
    senderId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    kind: {
      type: String,
      enum: ["direct", "reply", "group", "team", "everyone"],
      required: true,
    },
    scheduledFor: { type: Date, required: true },
    status: {
      type: String,
      enum: ["scheduled", "sending", "sent", "failed", "cancelled"],
      default: "scheduled",
    },
    subject: { type: String, required: true, trim: true },
    body: { type: String, required: true },
    attachments: { type: [AttachmentSchema], default: undefined },

    receiverId: { type: Schema.Types.ObjectId, ref: "User" },
    ccIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "User" }],
      default: undefined,
    },
    parentId: { type: Schema.Types.ObjectId, ref: "EmailLog" },
    recipientIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "User" }],
      default: undefined,
    },
    teamKeys: { type: [String], default: undefined },
    recipientLabel: { type: String, default: "" },
    recipientCount: { type: Number, default: 1 },

    ipAddress: { type: String },
    userAgent: { type: String },

    lockedAt: { type: Date },
    attempts: { type: Number, default: 0 },
    sentAt: { type: Date },
    error: { type: String },
    emailLogId: { type: Schema.Types.ObjectId, ref: "EmailLog" },
  },
  { timestamps: true },
);

// The cron's "what is due?" query.
ScheduledEmailSchema.index({ status: 1, scheduledFor: 1 });
// A user's own list.
ScheduledEmailSchema.index({ senderId: 1, status: 1, scheduledFor: 1 });

export const ScheduledEmail = mongoose.model<IScheduledEmail>(
  "ScheduledEmail",
  ScheduledEmailSchema,
);