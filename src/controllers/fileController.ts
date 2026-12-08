import { OFFICE_PREVIEW_MAX_BYTES } from "../utils/officePreview";
import { Request, Response } from "express";
import { verifyFileToken } from "../utils/fileAccessToken";
import {
  downloadFromS3,
  getSignedFileUrl,
  headObject,
  S3NotConfiguredError,
} from "../services/s3Storage";
import { ensureStoredFile } from "../utils/missingFile";

/** A clear 503 when file storage isn't configured, instead of a bare 500. */
function storageUnavailable(res: Response, err: unknown): boolean {
  if (!(err instanceof S3NotConfiguredError)) return false;
  res.status(503).json({
    success: false,
    message: "File storage is temporarily unavailable. Please try again later.",
  });
  return true;
}
import {
  buildSpreadsheetPreview,
  isSpreadsheetFile,
  MAX_SPREADSHEET_PREVIEW_BYTES,
} from "../utils/spreadsheetPreview";

/**
 * GET /api/files/:fileKey?token=...&exp=...
 *
 * PUBLIC route (no `authenticate` middleware) — but every request
 * still requires a valid, signed, non-expired token. The token is
 * generated fresh by the API on every authenticated, access-checked
 * read (see documentController/taskController/clientController etc,
 * via getLocalFileUrl / buildSignedFileUrl) — it is short-lived and
 * tied to one specific file.
 *
 * Files themselves live in S3, not on this server. Once the token is
 * verified, this generates a fresh, very short-lived S3 presigned URL
 * and redirects the browser straight to it — the actual file bytes
 * are served directly by S3, never proxied through this backend. That
 * matters specifically on Vercel: proxying file bytes through a
 * serverless function would count against its bandwidth quota and its
 * per-invocation execution-time limit; a redirect response is just a
 * few bytes of headers regardless of how large the underlying file is.
 */
export const serveFile = async (req: Request, res: Response): Promise<void> => {
  try {
    const { fileKey } = req.params;
    const { token, exp } = req.query as { token?: string; exp?: string };

    // fileKey is always a server-generated UUID + extension (see
    // middleware/upload.ts) — reject anything that could be a path
    // traversal attempt before it's used to build an S3 key.
    if (
      !fileKey ||
      fileKey.includes("/") ||
      fileKey.includes("\\") ||
      fileKey.includes("..")
    ) {
      res
        .status(400)
        .json({ success: false, message: "Invalid file reference" });
      return;
    }

    if (!verifyFileToken(fileKey, token ?? "", Number(exp))) {
      res
        .status(403)
        .json({ success: false, message: "Invalid or expired file link" });
      return;
    }

    // A missing object would otherwise make S3 answer with raw XML. Runs only
    // AFTER the token check, so it can't be used to probe which keys exist.
    if (!(await ensureStoredFile(req, res, fileKey))) return;

    // Short expiry is fine and intentional — the browser follows the
    // redirect within milliseconds of receiving it, this is never
    // meant to be a link a person holds onto.
    // Optional display name + forced download. These are NOT covered by the
    // HMAC token, which is fine: they only change the Content-Disposition
    // header on a file the token already authorises. The name is stripped
    // of anything that could break out of the header.
    const { name, download } = req.query as {
      name?: string;
      download?: string;
    };
    const safeName = name
      ? name.replace(/[\u0000-\u001f"\\/]/g, "").slice(0, 150) || undefined
      : undefined;

    const s3Url = await getSignedFileUrl(fileKey, {
      expiresInSeconds: 60,
      filename: safeName,
      forceAttachment: download === "1",
    });
    // Helmet's default (same-origin) stops the browser embedding this file in
    // an <img> on the frontend's origin — which is a different origin from
    // the API. Access is already gated by the signed, expiring token above,
    // so allowing cross-origin embedding adds no exposure. Needed for
    // screenshot thumbnails on error reports.
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.redirect(302, s3Url);
  } catch (err) {
    console.error("serveFile error:", err);
    if (storageUnavailable(res, err)) return;
    res.status(500).json({ success: false });
  }
};

/**
 * GET /api/files/:fileKey/sheet?token=...&exp=...
 *
 * Spreadsheet preview for files that are only reachable through a signed
 * file URL — task, email, helpdesk and report attachments, which have no
 * Document record (so /documents/:id/preview can't be used). Browsers can't
 * display .xlsx/.xls, so the file would just download; this returns the same
 * bounded JSON preview the document preview endpoint produces.
 *
 * Authorised exactly like serveFile: the signed, expiring token (minted only
 * after a real access check) is the credential, and it is verified BEFORE the
 * storage is touched.
 */
export const serveSheetPreview = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { fileKey } = req.params;
    const { token, exp } = req.query as { token?: string; exp?: string };

    if (
      !fileKey ||
      fileKey.includes("/") ||
      fileKey.includes("\\") ||
      fileKey.includes("..")
    ) {
      res
        .status(400)
        .json({ success: false, message: "Invalid file reference" });
      return;
    }

    if (!verifyFileToken(fileKey, token ?? "", Number(exp))) {
      res
        .status(403)
        .json({ success: false, message: "Invalid or expired file link" });
      return;
    }

    if (!isSpreadsheetFile(undefined, fileKey)) {
      res
        .status(415)
        .json({ success: false, message: "Not a spreadsheet file" });
      return;
    }

    if (!(await ensureStoredFile(req, res, fileKey))) return;

    const head = await headObject(fileKey);
    if (head && head.size > MAX_SPREADSHEET_PREVIEW_BYTES) {
      res.status(413).json({
        success: false,
        message: "This spreadsheet is too large to preview — download it instead.",
      });
      return;
    }

    const buffer = await downloadFromS3(fileKey);
    const preview = await buildSpreadsheetPreview(buffer, fileKey);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      success: true,
      type: "spreadsheet",
      sheets: preview.sheets,
      sheetsTruncated: preview.sheetsTruncated,
    });
  } catch (err) {
    console.error("serveSheetPreview error:", err);
    if (storageUnavailable(res, err)) return;
    res.status(500).json({ success: false, message: "Could not preview file" });
  }
};

/**
 * GET /api/files/:fileKey/html?token=...&exp=...
 *
 * Word / PowerPoint (.docx .doc .pptx .ppt) preview for attachments that only have a signed file URL
 * (email / task / helpdesk attachments). Converts with mammoth, exactly like
 * /documents/:id/preview does. Same credential as serveFile: the signed,
 * expiring token, verified before storage is touched. The frontend
 * sanitises the HTML before rendering it.
 */
export const serveOfficePreview = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { fileKey } = req.params;
    const { token, exp } = req.query as { token?: string; exp?: string };

    if (
      !fileKey ||
      fileKey.includes("/") ||
      fileKey.includes("\\") ||
      fileKey.includes("..")
    ) {
      res
        .status(400)
        .json({ success: false, message: "Invalid file reference" });
      return;
    }

    if (!verifyFileToken(fileKey, token ?? "", Number(exp))) {
      res
        .status(403)
        .json({ success: false, message: "Invalid or expired file link" });
      return;
    }

    if (!/\.docx$/i.test(fileKey)) {
      res.status(415).json({ success: false, message: "Not a .docx file" });
      return;
    }

    if (!(await ensureStoredFile(req, res, fileKey))) return;

    const head = await headObject(fileKey);
    if (head && head.size > OFFICE_PREVIEW_MAX_BYTES) {
      res.status(413).json({
        success: false,
        message: "This document is too large to preview — download it instead.",
      });
      return;
    }

    const buffer = await downloadFromS3(fileKey);
    const mammoth = await import("mammoth");
    const result = await mammoth.convertToHtml({ buffer });
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ success: true, type: "html", html: result.value });
  } catch (err) {
    console.error("serveOfficePreview error:", err);
    if (storageUnavailable(res, err)) return;
    res.status(500).json({ success: false, message: "Could not preview file" });
  }
};