/**
 * diagnoseEmailImages.ts
 *
 * Read-only. Explains why an email's embedded images (signatures, pasted
 * pictures) are not showing. For each matching email it prints:
 *   - what the stored HTML body points at (cid: / Zoho-hosted / remote),
 *   - which attachments were actually stored, and whether the file exists in S3,
 *   - what each image becomes after the server swaps cid: for a signed URL,
 *   - the backfill state, and the mailbox's backfill version.
 *
 * Usage (backend project root; MONGODB_URI + S3 vars in .env — use the SAME
 * values as production, or the result describes your local database):
 *
 *   npx ts-node scripts/diagnoseEmailImages.ts --subject="Lavenza Inventory"
 *   npx ts-node scripts/diagnoseEmailImages.ts --subject="SAMPLE INVOICE" --limit=5
 */

import dotenv from "dotenv";
import mongoose from "mongoose";
import { EmailLog } from "../src/models/EmailLog";
import { EmailIntegrationModel } from "../src/models/EmailIntegration";
import { resolveCidImages } from "../src/services/emailAttachmentService";
import { headObject, isS3Configured } from "../src/services/s3Storage";

dotenv.config();

const arg = (name: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const maskToken = (u: string) => u.replace(/token=[a-f0-9]+/i, "token=…");
const srcsOf = (html: string): string[] =>
  [...html.matchAll(/<img\b[^>]*?\bsrc\s*=\s*(["'])(.*?)\1/gi)].map((m) => m[2]);

const classify = (src: string): string => {
  if (/^cid:/i.test(src)) return "UNRESOLVED cid: (browser cannot load this)";
  if (/ImageDisplay|ImageSignature|ImageSign/i.test(src))
    return "UNRESOLVED Zoho-hosted URL (needs a Zoho login, browser cannot load it)";
  if (/\/api\/files\//.test(src)) return "our signed file URL";
  if (/^data:/i.test(src)) return "inline data: image";
  if (/^https?:\/\//i.test(src)) return "remote image on another site";
  return "other";
};

async function main(): Promise<void> {
  const uri = process.env["MONGODB_URI"];
  if (!uri) throw new Error("MONGODB_URI is missing (set it in .env)");
  const subject = arg("subject");
  if (!subject) throw new Error('Pass --subject="part of the subject"');
  const limit = Math.min(Number(arg("limit")) || 3, 20);

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  console.log("DB host     :", mongoose.connection.host);
  console.log("S3 configured:", isS3Configured());
  console.log("BACKEND_URL :", process.env["BACKEND_URL"] ?? "(unset → localhost, signed links would be broken)");

  const integrations = await EmailIntegrationModel.find({}).select(
    "emailAddress attachmentBackfillVersion",
  );
  console.log("\nMailbox backfill versions (code expects 4 or higher):");
  for (const i of integrations)
    console.log(`  ${i.emailAddress}: ${i.attachmentBackfillVersion ?? "never completed"}`);

  const logs = await EmailLog.find({ subject: new RegExp(escapeRe(subject), "i") })
    .sort({ createdAt: -1 })
    .limit(limit);
  if (!logs.length) console.log(`\nNo email with a subject matching "${subject}".`);

  for (const log of logs) {
    const body = log.body ?? "";
    const atts = (log.attachments ?? []) as any[];
    console.log("\n" + "=".repeat(70));
    console.log(`${log.subject}  [${log._id}]  ${log.createdAt?.toISOString?.() ?? ""}`);
    console.log(
      `backfill version on this email: ${log.attachmentsBackfillVersion ?? "not examined"}, attempts: ${log.attachmentBackfillAttempts ?? 0}`,
    );

    console.log(`\nImages in the stored body (${srcsOf(body).length}):`);
    for (const s of srcsOf(body)) console.log(`  ${s.slice(0, 140)}`);

    console.log(`\nStored attachments (${atts.length}):`);
    for (const a of atts) {
      let s3 = "S3 not configured here";
      if (isS3Configured()) {
        try {
          const h = await headObject(a.fileKey);
          s3 = h ? `in S3 (${h.size} bytes, ${h.contentType ?? "no content-type"})` : "MISSING from S3";
        } catch (e: any) {
          s3 = `S3 error: ${e?.name ?? e}`;
        }
      }
      console.log(`  ${a.filename} | ${a.mimeType} | contentId=${a.contentId ?? "-"} | ${s3}`);
    }

    console.log("\nWhat the browser is given after the server swaps images:");
    for (const s of srcsOf(resolveCidImages(body, atts)))
      console.log(`  ${classify(s)}\n    ${maskToken(s).slice(0, 140)}`);
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());