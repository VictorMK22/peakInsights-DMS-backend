/**
 * Cleans up emails affected by the "reply goes to peakinsights@" bug.
 * Run AFTER deploying the fix, or the sync can create the copies again.
 *
 *  - Synced copy with a matching hub original: any replies on it move to the
 *    original conversation, then the copy is deleted.
 *  - Synced copy with no match (e.g. system notices): left alone.
 *  - Replies already sent to the shared address: listed only, so the sender
 *    can decide whether to send them again. Nothing is emailed by this script.
 *
 *   npx ts-node scripts/fixHubEmailCopies.ts             # preview, no changes
 *   npx ts-node scripts/fixHubEmailCopies.ts --execute   # apply (backs up first)
 */
import "dotenv/config"; // first: the mail settings are read at import time
import fs from "fs";
import mongoose from "mongoose";
import { EmailLog } from "../src/models/EmailLog";
import { User } from "../src/models/User";
import { getDefaultFromAddress } from "../src/services/emailService";
import { findHubOriginal } from "../src/services/hubMailService";

const EXECUTE = process.argv.includes("--execute");

async function main() {
  const uri = process.env["MONGODB_URI"];
  const hub = getDefaultFromAddress().toLowerCase();
  if (!uri) throw new Error("MONGODB_URI is missing (set it in .env)");
  if (!hub) throw new Error("MAIL_FROM_DOMAIN / MAIL_FROM_ADDRESS is missing");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  console.log(EXECUTE ? "EXECUTE mode\n" : "PREVIEW (add --execute to apply)\n");

  const raw = EmailLog.collection;
  const backup = `hub-copies-backup-${Date.now()}.jsonl`;
  // Extended JSON keeps ids and dates restorable.
  const save = (kind: string, doc: unknown) =>
    fs.appendFileSync(
      backup,
      mongoose.mongo.BSON.EJSON.stringify({ kind, doc }) + "\n",
    );

  const copies: any[] = await raw
    .find({ source: "external_sync", "externalSender.email": hub })
    // Oldest first, so a conversation is moved before the replies to it.
    .sort({ createdAt: 1 })
    .toArray();
  let fixed = 0;
  let unmatched = 0;

  for (const copy of copies) {
    const original = await findHubOriginal({
      ownerId: copy.receiverId,
      subject: String(copy.subject),
      whenMs: new Date(copy.sentAt ?? copy.createdAt).getTime(),
      senderName: copy.externalSender?.name,
    });
    if (!original) {
      unmatched++;
      console.log(`left alone (no original): "${copy.subject}" ${copy._id}`);
      continue;
    }
    const match: any = await raw.findOne({ _id: original._id as any });
    const rootId = match.parentId ?? match._id;
    const replies: any[] = await raw.find({ parentId: copy._id }).toArray();
    console.log(
      `duplicate: "${copy.subject}" ${copy._id} -> ${rootId} (${replies.length} replies to move)`,
    );
    fixed++;
    if (!EXECUTE) continue;

    save("copy", copy);
    save("original", match);
    const root: any = await raw.findOne({ _id: rootId });
    if (String(root._id) !== String(match._id)) save("root", root);
    replies.forEach((r) => save("reply", r));

    // Everyone who could see the copy or its replies keeps access.
    const people = [
      root.senderId,
      root.receiverId,
      ...(root.ccIds ?? []),
      copy.receiverId,
      ...(copy.ccIds ?? []),
      ...(copy.threadParticipantIds ?? []),
      ...replies.flatMap((r) => [r.senderId, r.receiverId, ...(r.ccIds ?? [])]),
    ].filter(Boolean);
    const latest = Math.max(
      ...[root, ...replies].map((e) =>
        new Date(e.lastMessageAt ?? e.createdAt).getTime(),
      ),
    );
    await raw.updateOne(
      { _id: rootId },
      {
        $addToSet: { threadParticipantIds: { $each: people } },
        $set: {
          lastMessageAt: new Date(latest),
          ...(replies.length ? { hasReplies: true } : {}),
        },
      },
    );
    // Opened as the copy = read.
    if (copy.isRead && String(match.receiverId) === String(copy.receiverId)) {
      await raw.updateOne({ _id: match._id }, { $set: { isRead: true } });
    }
    await raw.updateMany({ parentId: copy._id }, { $set: { parentId: rootId } });
    await raw.updateMany(
      { forwardedFromId: copy._id },
      { $set: { forwardedFromId: match._id } },
    );
    await raw.deleteOne({ _id: copy._id });
  }

  const misdirected: any[] = await raw
    .find({ senderId: { $ne: null }, "externalRecipient.email": hub })
    .sort({ createdAt: 1 })
    .toArray();
  console.log(`\nSent to ${hub} instead of a person (review these):`);
  for (const m of misdirected) {
    const sender = await User.findById(m.senderId).select("name").lean();
    console.log(
      `  ${new Date(m.createdAt).toISOString()} | ${sender?.name} | ${m.status} | "${m.subject}" | meant for: ${m.externalRecipient.name}`,
    );
  }

  console.log(
    `\n${fixed} duplicate(s) ${EXECUTE ? "fixed" : "would be fixed"}, ${unmatched} left alone, ${misdirected.length} misdirected.`,
  );
  if (EXECUTE && fixed) console.log(`Backup: ${backup} (contains email text, keep it private)`);
  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});