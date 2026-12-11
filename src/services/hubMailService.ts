import { EmailLog } from "../models/EmailLog";
import { User } from "../models/User";
import { getDefaultFromAddress } from "./emailService";

/**
 * Mail the hub sends goes out From the shared address as "<Name> via
 * PeakInsights Hub". When the mailbox sync reads it back, the shared address
 * must never be treated as an outside person: replying to it reaches the
 * company group instead of the colleague who wrote.
 */

const WINDOW_MS = 10 * 60 * 1000;
const VIA = / via PeakInsights Hub\s*$/i;
const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Zoho can return subjects HTML-encoded ("Joshua&#39;s"); the hub stores them plain. */
export const decodeSubject = (s: string): string =>
  s
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");

export const isHubAddress = (email?: string | null): boolean => {
  const hub = getDefaultFromAddress().toLowerCase();
  return !!hub && String(email ?? "").trim().toLowerCase() === hub;
};

/** The row the hub stored when it sent this message to `ownerId`, if any. */
export async function findHubOriginal(opts: {
  ownerId: unknown;
  subject: string;
  whenMs: number;
  senderName?: string;
}) {
  const subject = decodeSubject(opts.subject).trim();
  const candidates = await EmailLog.find({
    senderId: { $ne: null },
    source: { $ne: "external_sync" },
    // Outgoing subjects are cut at 150 characters.
    subject: new RegExp(
      `^${escapeRx(subject)}${subject.length >= 150 ? "" : "\\s*$"}`,
      "i",
    ),
    createdAt: {
      $gte: new Date(opts.whenMs - WINDOW_MS),
      $lte: new Date(opts.whenMs + WINDOW_MS),
    },
    $or: [
      { receiverId: opts.ownerId },
      { ccIds: opts.ownerId },
      // Replies that went to the shared address reached everyone in the group,
      // including people the row doesn't list.
      { "externalRecipient.email": getDefaultFromAddress().toLowerCase() },
    ],
  } as any)
    .populate("senderId", "name")
    .sort({ createdAt: -1 })
    .limit(10);

  const from = String(opts.senderName ?? "").replace(VIA, "").trim().toLowerCase();
  const match = candidates.find((c: any) => {
    const name = String(c.senderId?.name ?? "").trim().toLowerCase();
    return !from || name.startsWith(from);
  });
  if (!match) return null;
  return {
    _id: match._id,
    senderId: (match.senderId as any)?._id ?? match.senderId,
    receiverId: match.receiverId,
    isRead: match.isRead,
  };
}

/** The colleague behind a synced copy of hub mail, or null if nobody is. */
export async function findHubAuthorId(rootId: unknown): Promise<string | null> {
  const root = await EmailLog.findById(rootId).select(
    "receiverId externalSender subject sentAt createdAt",
  );
  if (!root) return null;
  const senderName = root.externalSender?.name ?? "";

  const original = await findHubOriginal({
    ownerId: root.receiverId,
    subject: root.subject,
    whenMs: new Date(root.sentAt ?? root.createdAt).getTime(),
    senderName,
  });
  if (original) return String(original.senderId);

  if (!VIA.test(senderName)) return null;
  const people = await User.find({
    name: new RegExp(`^${escapeRx(senderName.replace(VIA, "").trim())}$`, "i"),
  })
    .select("_id")
    .limit(2);
  // Two people with one name: don't guess.
  return people.length === 1 ? String(people[0]._id) : null;
}