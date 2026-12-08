import {
  S3Client,
  HeadObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  CopyObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { v4 as uuid } from "uuid";
import path from "path";

// ═════════════════════════════════════════════════════════════════
// S3 FILE STORAGE
// ═════════════════════════════════════════════════════════════════
// Replaces local disk storage (middleware/upload.ts used to write to
// UPLOAD_DIR via multer.diskStorage). Required for Vercel deployment —
// serverless functions have no persistent, shared filesystem, so a
// file written to disk in one invocation may not exist by the time
// the next request needs it.
//
// Required env vars: AWS_REGION, S3_ACCESS_KEY, S3_SECRET_KEY, S3_BUCKET
// NOTE: the key is named S3_ACCESS_KEY, not AWS_ACCESS_KEY — Vercel
// reserves any env var name starting with AWS_ACCESS_KEY (its own
// infrastructure runs on AWS), so that name is rejected outright when
// added in the Vercel dashboard. AWS_REGION is not on that reserved list.
// ═════════════════════════════════════════════════════════════════

// Created on first use, NOT at import time. app.ts calls dotenv.config()
// after its imports have run, so when the backend is run locally from a
// .env file these variables are still undefined while modules load. Built
// at import time, the client got `undefined` keys and every presign failed
// with "Resolved credential object is not valid" (ERR-1026 / ERR-1027).
// On Vercel the vars are real process env, which is why prod still worked.
let client: S3Client | null = null;

/** Thrown when S3 isn't configured; the error handler maps it to a 503. */
export class S3NotConfiguredError extends Error {
  status = 503;
  statusCode = 503; // read by middleware/errorHandler
  constructor(missing: string[]) {
    super(`File storage is not configured: missing ${missing.join(", ")}`);
    this.name = "S3NotConfiguredError";
  }
}

const REQUIRED = ["AWS_REGION", "S3_ACCESS_KEY", "S3_SECRET_KEY", "S3_BUCKET"];

function missingS3Vars(): string[] {
  return REQUIRED.filter((k) => !process.env[k]?.trim());
}

export function getS3(): S3Client {
  if (client) return client;
  const missing = missingS3Vars();
  if (missing.length) throw new S3NotConfiguredError(missing);
  client = new S3Client({
    region: process.env.AWS_REGION!.trim(),
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY!.trim(),
      secretAccessKey: process.env.S3_SECRET_KEY!.trim(),
    },
  });
  return client;
}

export function getBucket(): string {
  const bucket = process.env.S3_BUCKET?.trim();
  if (!bucket) throw new S3NotConfiguredError(["S3_BUCKET"]);
  return bucket;
}

export const isS3Configured = () => missingS3Vars().length === 0;

/**
 * Uploads a buffer to S3 under a fresh, unguessable key (UUID + the
 * original extension, matching the naming convention the app already
 * used for local disk files, so fileKey values look the same either
 * way). Returns the key to store in Mongo — never the full S3 URL,
 * since access always goes through a fresh short-lived presigned URL
 * generated at read time (see getSignedFileUrl below), not a
 * permanent public link.
 */
export async function uploadBufferToS3(
  buffer: Buffer,
  originalName: string,
  mimeType: string,
): Promise<string> {
  const ext = path.extname(originalName);
  const key = `${uuid()}${ext}`;
  await getS3().send(
    new PutObjectCommand({
      Bucket: getBucket(),
      Key: key,
      Body: buffer,
      ContentType: mimeType,
      // No ACL set — bucket should be fully private. All reads happen
      // exclusively through short-lived presigned URLs (see below).
    }),
  );
  return key;
}

export async function deleteFromS3(key: string): Promise<void> {
  try {
    await getS3().send(new DeleteObjectCommand({ Bucket: getBucket(), Key: key }));
  } catch (err) {
    console.error(`S3 delete failed for key ${key}:`, err);
  }
}

/** Server-side copy within the same bucket — used when duplicating a
 *  document (see folderController.cloneDocumentRecord). Doesn't
 *  download/re-upload the bytes through our own server, S3 copies the
 *  object internally. Returns the new key, or undefined if the source
 *  didn't exist / the copy failed (non-fatal — same "DB row still gets
 *  created without a file" behavior as the old disk-copy version). */
export async function copyObjectInS3(
  sourceKey: string,
): Promise<string | undefined> {
  const ext = path.extname(sourceKey);
  const newKey = `${uuid()}${ext}`;
  try {
    await getS3().send(
      new CopyObjectCommand({
        Bucket: getBucket(),
        CopySource: `${getBucket()}/${sourceKey}`,
        Key: newKey,
      }),
    );
    return newKey;
  } catch (err) {
    console.error(`S3 copy failed for key ${sourceKey}:`, err);
    return undefined;
  }
}

// Same file types the old fileController allowed to render inline
// (in-browser) rather than forcing a download — everything else
// (.html, .svg, .xml, etc.) still forces a download, which is what
// stops an uploaded file from ever executing as a page on this
// origin. S3presigned URLs support this via ResponseContentDisposition,
// so the security property carries over even without our own proxy
// route in front of the file.
// Extension → the Content-Type we force when serving the file inline. We pin
// it ourselves (S3 ResponseContentType) rather than trusting the MIME type the
// uploader declared, so e.g. a ".txt" can never be rendered as HTML. Anything
// not listed here (Office files, HTML, SVG, archives…) is always a download.
const INLINE_CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  // Plain-text formats are shown as text/plain so browsers display them
  // instead of downloading (csv/json/md would otherwise download).
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/plain; charset=utf-8",
  ".json": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
};
const INLINE_SAFE_EXTENSIONS = new Set(Object.keys(INLINE_CONTENT_TYPES));

/**
 * Generates a short-lived presigned GET URL for a stored file. This is
 * the direct S3 replacement for the old buildSignedFileUrl() —
 * same "fresh token per access-checked read, expires shortly after"
 * shape, just backed by S3's own presigning instead of a custom HMAC
 * token + our own proxy route.
 */
export async function getSignedFileUrl(
  fileKey: string,
  opts: {
    filename?: string;
    expiresInSeconds?: number;
    forceAttachment?: boolean;
  } = {},
): Promise<string> {
  const ext = path.extname(fileKey).toLowerCase();
  const disposition = opts.forceAttachment
    ? "attachment"
    : INLINE_SAFE_EXTENSIONS.has(ext)
      ? "inline"
      : "attachment";
  const displayName = opts.filename ?? fileKey;
  const inline = disposition === "inline";

  const command = new GetObjectCommand({
    Bucket: getBucket(),
    Key: fileKey,
    // ASCII fallback + RFC 5987 filename* so names with spaces/accents
    // download as "Q3 Report.pdf" rather than "Q3%20Report.pdf".
    ResponseContentDisposition: `${disposition}; filename="${displayName.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(displayName)}`,
    ...(inline ? { ResponseContentType: INLINE_CONTENT_TYPES[ext] } : {}),
  });

  return getSignedUrl(getS3(), command, {
    expiresIn: opts.expiresInSeconds ?? 1800,
  });
}

/** Downloads an object's full contents into memory — used sparingly,
 *  only where a library needs the raw bytes directly (e.g. mammoth's
 *  DOCX→HTML conversion), never for simply serving a file to a browser
 *  (that should always be a presigned URL / redirect instead — see
 *  getSignedFileUrl — so the bytes go straight from S3 to the browser
 *  rather than through our own server). */
export async function downloadFromS3(key: string): Promise<Buffer> {
  const res = await getS3().send(new GetObjectCommand({ Bucket: getBucket(), Key: key }));
  const stream = res.Body as NodeJS.ReadableStream;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * Creates a presigned POST so the BROWSER can upload straight to S3 —
 * the file bytes never pass through the serverless function, which is what
 * lifts Vercel's 4.5 MB request-body cap. S3 itself enforces the size range
 * and content type, so a client can't upload more than it asked for.
 * The bucket needs a CORS rule allowing POST from the frontend origin.
 */
export async function createDirectUploadPost(
  key: string,
  contentType: string,
  maxBytes: number,
  expiresInSeconds = 600,
): Promise<{ url: string; fields: Record<string, string> }> {
  return createPresignedPost(getS3(), {
    Bucket: getBucket(),
    Key: key,
    Conditions: [
      ["content-length-range", 1, maxBytes],
      ["eq", "$Content-Type", contentType],
    ],
    Fields: { "Content-Type": contentType },
    Expires: expiresInSeconds,
  });
}

/** Size/type of a stored object as S3 actually has it, or null if it doesn't exist. */
export async function headObject(
  key: string,
): Promise<{ size: number; contentType?: string } | null> {
  try {
    const res = await getS3().send(
      new HeadObjectCommand({ Bucket: getBucket(), Key: key }),
    );
    return { size: res.ContentLength ?? 0, contentType: res.ContentType };
  } catch (err: any) {
    if (err?.name === "NotFound" || err?.$metadata?.httpStatusCode === 404)
      return null;
    throw err;
  }
}

/**
 * Reads part of an object (inclusive byte range) — used to sniff a file's
 * first / last bytes (e.g. the %PDF header) without downloading all of it.
 * A negative `start` with no `end` reads the last `-start` bytes.
 */
export async function readObjectRange(
  key: string,
  start: number,
  end?: number,
): Promise<Buffer> {
  const range =
    start < 0 ? `bytes=${start}` : `bytes=${start}-${end ?? start + 1023}`;
  const res = await getS3().send(
    new GetObjectCommand({ Bucket: getBucket(), Key: key, Range: range }),
  );
  const stream = res.Body as NodeJS.ReadableStream;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}