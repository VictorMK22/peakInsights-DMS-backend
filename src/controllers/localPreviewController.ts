import { Request, Response, NextFunction } from "express";
import multer from "multer";
import { officeToHtml, OFFICE_PREVIEW_EXT } from "../utils/officePreview";
import {
  buildSpreadsheetPreview,
  isSpreadsheetFile,
} from "../utils/spreadsheetPreview";

// Converts a Word / PowerPoint / Excel file for preview BEFORE it is sent.
// Held in memory only; nothing is stored. Vercel caps request bodies at ~4.5 MB.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024, files: 1 },
}).single("file");

export const previewUpload = (req: Request, res: Response, next: NextFunction) =>
  upload(req, res, (err: unknown) => {
    if (err)
      return void res.status(413).json({ success: false, message: "File is too large to preview (4 MB max)" });
    return next();
  });

export const previewLocalAttachment = async (req: Request, res: Response) => {
  const file = req.file;
  if (!file) return res.status(400).json({ success: false, message: "No file" });
  try {
    if (OFFICE_PREVIEW_EXT.test(file.originalname)) {
      const html = await officeToHtml(file.buffer, file.originalname);
      if (html !== null) return res.json({ success: true, data: { html } });
    } else if (isSpreadsheetFile(file.mimetype, file.originalname)) {
      const data = await buildSpreadsheetPreview(file.buffer, file.originalname);
      return res.json({ success: true, data });
    }
    return res.status(415).json({ success: false, message: "No preview for this file type" });
  } catch {
    return res.status(422).json({ success: false, message: "This file couldn't be previewed" });
  }
};