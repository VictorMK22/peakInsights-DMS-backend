import { Router } from "express";
import {
  serveFile,
  serveSheetPreview,
  serveOfficePreview,
} from "../controllers/fileController";

const router = Router();

// Intentionally public (no `authenticate`) — the signed token in the
// query string is the actual credential. See fileController for
// validation and serveFile's doc comment for why this replaced the
// old unauthenticated express.static mount.
// More specific routes first. Both are authorised by the same signed token.
router.get("/:fileKey/sheet", serveSheetPreview);
router.get("/:fileKey/html", serveOfficePreview);
router.get("/:fileKey", serveFile);

export default router;