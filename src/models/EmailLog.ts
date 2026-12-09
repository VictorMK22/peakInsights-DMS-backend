import mongoose, { Document, Schema } from "mongoose";

export type EmailStatus = "pending" | "sent" | "failed";

// A file attached to an email — either uploaded by the sender in the app, or
// pulled from a synced mailbox. `fileKey` is the S3 key (never a URL; fresh
// signed URLs are built at read time, see services/emailAttachmentService.ts).
export interface IEmailAttachment {
  fileKey: string;
  filename: string;
  mimeType?: string;
  size?: number;
  // Content-ID for images embedded in an HTML body via <img src="cid:...">.
  // Synced emails use this so inline images can be resolved to a real URL.
  contentId?: string;
}

export interface IEmailLog extends Document {
  _id: mongoose.Types.ObjectId;

  // Absent only for mail that arrived from someone outside the hub (a person
  // or service that is neither staff nor a client) — see `externalSender`.
  senderId?: mongoose.Types.ObjectId;
  // Absent only for a reply sent to someone outside the hub (see
  // `externalRecipient`).
  receiverId?: mongoose.Types.ObjectId;

  // Who sent an email synced from a mailbox when they are not a hub user.
  // Such an email has no `senderId`; the API presents this as the sender.
  externalSender?: { email: string; name?: string };

  // Who a hub user's reply was sent to when that person is not a hub user
  // (the outside sender of the thread). No `receiverId` on those rows.
  externalRecipient?: { email: string; name?: string };

  toEmail: string;

  // The addresses on the email's real To line, for emails synced from a
  // mailbox. For mail sent to a company/group address this is that address —
  // receiverId is just whichever member's mailbox synced it first.
  toAddresses?: string[];

  // Carbon-copy recipients (staff users). CC'd users can see the email
  // in their inbox and open the thread, but replies still go to the
  // original sender/receiver pair.
  ccIds?: mongoose.Types.ObjectId[];
  ccEmails?: string[];
  // Outside-the-hub people on the Cc (typed addresses, not hub users). Also
  // included in `ccEmails`, which is the full delivery list used for retries.
  externalCcEmails?: string[];
  // Set when this email was created by forwarding another one.
  forwardedFromId?: mongoose.Types.ObjectId;

  // Which CC'd users have opened this email. CC'd people are not the
  // `receiverId`, so `isRead` can't track them — this does. Never sent to
  // the client (it would expose read receipts); the API turns it into a
  // plain `isRead` for whoever is asking.
  ccReadBy?: mongoose.Types.ObjectId[];

  // ROOT emails only: everyone who is part of the conversation — the
  // sender, the recipient, every CC, and anyone added to the CC of a later
  // reply. This is what lets a person who was CC'd (or added mid-thread)
  // open the thread, follow it, get it in their inbox and reply.
  threadParticipantIds?: mongoose.Types.ObjectId[];

  subject: string;
  body: string;
  bodyPreview: string;

  status: EmailStatus;
  error?: string;

  // Recipient-side read tracking, mirroring Message.isRead/readAt, so
  // the inbox view can show unread indicators the same way Messages does.
  isRead: boolean;
  readAt?: Date;

  sentAt?: Date;

  // Threading — mirrors Message.parentId/lastMessageAt so replies work
  // the same way they do for Messages. A root email has parentId
  // undefined; a reply has parentId pointing at the root.
  parentId?: mongoose.Types.ObjectId;
  lastMessageAt: Date;

  // Optional tracking (future-ready)
  messageId?: string; // SMTP / provider ID — used as In-Reply-To for the next reply
  references?: string[]; // accumulated Message-ID chain, sent as the References header

  // 'system' = composed through the app's own Emails page (real SMTP send).
  // 'external_sync' = automatically pulled in from a staff member's real
  // mailbox (Zoho) because the two of them emailed each other outside the
  // app entirely. This is what gives visibility into off-platform internal
  // communication (user↔user, user↔supervisor, user↔CEO, CEO↔supervisor).
  source: "system" | "external_sync";
  // Content fingerprint (hash of participants + subject + send-minute),
  // NOT the provider's own message ID — needed because when two staff
  // members email each other and BOTH have Zoho connected, the same
  // message is visible in both mailboxes with two different provider
  // IDs. This fingerprint is what lets the second sync run recognize
  // "I've already logged this" and skip it instead of creating a duplicate.
  dedupeKey?: string;

  attachments?: IEmailAttachment[];
  // Backfill version that has already handled this synced email (whether or
  // not it found files), so one that keeps failing can't starve the rest.
  attachmentsBackfillVersion?: number;
  // Failed download attempts by the backfill; after a few it gives up on
  // this email instead of retrying forever.
  attachmentBackfillAttempts?: number;

  // Announcement ("send to everyone") support. A broadcast is stored as one
  // EmailLog per recipient (so every person has their own inbox copy, read
  // state and reply thread), all sharing a broadcastId. Only the "lead" copy
  // is shown in the sender's Sent list, so one announcement = one row.
  broadcastId?: mongoose.Types.ObjectId;
  broadcastLead?: boolean;
  // "everyone" = company-wide announcement; "selected" = hand-picked group.
  broadcastAudience?: "everyone" | "selected" | "team";
  broadcastRecipientCount?: number;
  // Set once someone replies — lets a broadcaster's inbox surface the
  // recipient copies that actually received a reply.
  hasReplies?: boolean;

  createdAt: Date;
  updatedAt: Date;
}

const EmailAttachmentSchema = new Schema<IEmailAttachment>(
  {
    fileKey: { type: String, required: true },
    filename: { type: String, required: true },
    mimeType: { type: String },
    size: { type: Number },
    contentId: { type: String },
  },
  { _id: true },
);

const EmailLogSchema = new Schema<IEmailLog>(
  {
    senderId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      // Only mail from outside the hub may omit it (then externalSender is set).
      required: function (this: any) {
        return !this.externalSender?.email;
      },
      index: true,
    },

    externalSender: {
      type: new Schema(
        {
          email: { type: String, required: true, lowercase: true, trim: true },
          name: { type: String, trim: true },
        },
        { _id: false },
      ),
      default: undefined,
    },

    receiverId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      // Only a reply to an outside person may omit it.
      required: function (this: any) {
        return !this.externalRecipient?.email;
      },
      index: true,
    },

    externalRecipient: {
      type: new Schema(
        {
          email: { type: String, required: true, lowercase: true, trim: true },
          name: { type: String, trim: true },
        },
        { _id: false },
      ),
      default: undefined,
    },

    toEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },

    toAddresses: {
      type: [String],
      default: undefined,
    },

    ccIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "User" }],
      default: undefined,
    },

    ccEmails: {
      type: [String],
      default: undefined,
    },

    externalCcEmails: {
      type: [String],
      default: undefined,
    },

    forwardedFromId: {
      type: Schema.Types.ObjectId,
      ref: "EmailLog",
      default: undefined,
    },

    ccReadBy: {
      type: [{ type: Schema.Types.ObjectId, ref: "User" }],
      default: undefined,
    },

    threadParticipantIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "User" }],
      default: undefined,
    },

    subject: {
      type: String,
      required: true,
      trim: true,
      default: "(No subject)",
    },

    body: {
      type: String,
      required: true,
    },

    bodyPreview: {
      type: String,
      required: true,
    },

    status: {
      type: String,
      enum: ["pending", "sent", "failed"],
      default: "pending",
      index: true,
    },

    error: {
      type: String,
    },

    isRead: {
      type: Boolean,
      default: false,
    },

    readAt: {
      type: Date,
    },

    sentAt: {
      type: Date,
    },

    parentId: {
      type: Schema.Types.ObjectId,
      ref: "EmailLog",
    },

    lastMessageAt: {
      type: Date,
      default: Date.now,
    },

    messageId: {
      type: String,
    },

    references: {
      type: [String],
      default: undefined,
    },

    source: {
      type: String,
      enum: ["system", "external_sync"],
      default: "system",
    },

    dedupeKey: {
      type: String,
    },

    attachments: {
      type: [EmailAttachmentSchema],
      default: undefined,
    },

    attachmentsBackfillVersion: { type: Number },
    attachmentBackfillAttempts: { type: Number },

    broadcastId: { type: Schema.Types.ObjectId },
    broadcastLead: { type: Boolean },
    broadcastAudience: { type: String, enum: ["everyone", "selected", "team"] },
    broadcastRecipientCount: { type: Number },
    hasReplies: { type: Boolean },
  },
  { timestamps: true },
);

EmailLogSchema.index({ senderId: 1, createdAt: -1 });
EmailLogSchema.index({ receiverId: 1, createdAt: -1 });
EmailLogSchema.index({ status: 1, createdAt: -1 });
EmailLogSchema.index({ receiverId: 1, isRead: 1 });
EmailLogSchema.index({ receiverId: 1, parentId: 1, lastMessageAt: -1 });
EmailLogSchema.index({ senderId: 1, parentId: 1, lastMessageAt: -1 });
EmailLogSchema.index({ parentId: 1, createdAt: 1 });
EmailLogSchema.index({ ccIds: 1, parentId: 1, lastMessageAt: -1 });
EmailLogSchema.index({ threadParticipantIds: 1, parentId: 1, lastMessageAt: -1 });
// NOTE: no { ccIds, ccReadBy } index. MongoDB can't index two array fields
// together ("cannot index parallel arrays"), so any email with both a Cc list
// and a read-by list failed to save. ccIds is already covered by the index above.
EmailLogSchema.index({ broadcastId: 1, status: 1 });
// Prevents the same staff-to-staff email being logged twice when both
// participants have their mailbox connected and synced independently.
EmailLogSchema.index({ dedupeKey: 1 }, { unique: true, sparse: true });

export const EmailLog = mongoose.model<IEmailLog>("EmailLog", EmailLogSchema);