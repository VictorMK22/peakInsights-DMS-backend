/**
 * removeAnnouncementCopies.ts
 *
 * One-off cleanup, to run AFTER deploying the sync fix in
 * src/services/emailSyncService.ts (findBroadcastCopy).
 *
 * An announcement sent from the hub (e.g. the weekly minutes) is stored once
 * per recipient, and ALSO goes to the company group address, whose copy in each
 * mailbox the sync used to log again — so every staff member saw it twice. This
 * finds those extra synced rows and deletes them. A row is removed only when
 * the same person already holds the real announcement row (same receiver, same
 * subject, within 10 minutes of each other) and it was sent to the group address.
 *
 * SAFE BY DEFAULT: without --execute it only prints what it would do. Deleted
 * rows are written to a JSON backup first.
 *
 *   npx ts-node scripts/removeAnnouncementCopies.ts             # dry run
 *   npx ts-node scripts/removeAnnouncementCopies.ts --execute   # real run
 */
import dotenv from "dotenv";
import mongoose from "mongoose";
import fs from "fs";
import path from "path";
import { EmailLog } from "../src/models/EmailLog";
import { getCompanyGroupAddress } from "../src/services/emailService";

dotenv.config();

const EXECUTE = process.argv.includes("--execute");
const WINDOW_MS = 10 * 60 * 1000;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function main() {
  const uri = process.env["MONGODB_URI"];
  if (!uri) throw new Error("MONGODB_URI is missing (set it in .env)");
  const group = getCompanyGroupAddress().trim().toLowerCase();
  if (!group) throw new Error("No company group address configured");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  console.log(EXECUTE ? "EXECUTE mode\n" : "DRY RUN (add --execute to apply)\n");

  // Synced copies that were addressed to (or sent from) the group address.
  const candidates = await EmailLog.find({
    source: "external_sync",
    parentId: null,
    broadcastId: { $exists: false },
    $or: [{ toAddresses: group }, { toEmail: group }],
  }).lean();

  const doomed: any[] = [];
  for (const c of candidates as any[]) {
    const when = new Date(c.sentAt ?? c.createdAt).getTime();
    const real = await EmailLog.exists({
      parentId: null,
      broadcastId: { $exists: true },
      receiverId: c.receiverId,
      subject: new RegExp(`^${escapeRegex(String(c.subject).trim())}$`, "i"),
      sentAt: {
        $gte: new Date(when - WINDOW_MS),
        $lte: new Date(when + WINDOW_MS),
      },
    });
    if (!real) continue;
    // Never delete a row that already has replies hanging off it.
    const hasReplies = await EmailLog.exists({ parentId: c._id });
    if (hasReplies) {
      console.log(`skip (has replies): "${c.subject}" ${c._id}`);
      continue;
    }
    doomed.push(c);
    console.log(`duplicate: "${c.subject}" ${c._id} → receiver ${c.receiverId}`);
  }

  if (EXECUTE && doomed.length) {
    const backupFile = path.join(
      process.cwd(),
      `announcement-copies-backup-${Date.now()}.jsonl`,
    );
    fs.appendFileSync(backupFile, doomed.map((d) => JSON.stringify(d)).join("\n") + "\n");
    await EmailLog.deleteMany({ _id: { $in: doomed.map((d) => d._id) } });
    console.log(`\nBackup of deleted rows: ${backupFile}`);
  }
  console.log(`\n${doomed.length} duplicate row(s) ${EXECUTE ? "removed" : "found (dry run, none removed)"}.`);
  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});