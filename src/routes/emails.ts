import { Router } from "express";
import { authenticate } from "../middleware/auth";
import {
  getSentEmails,
  getInboxEmails,
  getEmailThread,
  retryEmail,
  sendEmailDirect,
  forwardEmail,
  markEmailRead,
  getUnreadEmailCount,
  syncEmailsNow,
  getBroadcastAudience,
  sendBroadcast,
  sendToSelected,
  sendToTeam,
  getAttachmentLimits,
  presignAttachmentUploads,
  getEmailContacts,
} from "../controllers/emailController";
import {
  createScheduledEmail,
  listScheduledEmails,
  updateScheduledEmail,
  cancelScheduledEmail,
  sendScheduledEmailNow,
} from "../controllers/scheduledEmailController";
import { emailUpload } from "../middleware/emailUpload";

import {
  previewUpload,
  previewLocalAttachment,
} from "../controllers/localPreviewController";

const router = Router();
router.use(authenticate);

router.post("/", emailUpload, sendEmailDirect);
router.get("/contacts", getEmailContacts);
router.get("/attachments/limits", getAttachmentLimits);
router.post("/attachments/presign", presignAttachmentUploads);
router.post("/attachments/preview", previewUpload, previewLocalAttachment);
router.get("/broadcast/audience", getBroadcastAudience);
router.post("/broadcast", emailUpload, sendBroadcast);
router.post("/group", emailUpload, sendToSelected);
router.post("/team", emailUpload, sendToTeam);
// Scheduled send — JSON only (attachments are already in S3 as `uploads`).
router.post("/schedule", createScheduledEmail);
router.get("/scheduled", listScheduledEmails);
router.patch("/scheduled/:id", updateScheduledEmail);
router.delete("/scheduled/:id", cancelScheduledEmail);
router.post("/scheduled/:id/send-now", sendScheduledEmailNow);
router.get("/sent", getSentEmails);
router.get("/inbox", getInboxEmails);
router.post("/sync-now", syncEmailsNow);
router.get("/unread-count", getUnreadEmailCount);
router.get("/thread/:id", getEmailThread);
router.patch("/:id/read", markEmailRead);
router.post("/:id/retry", retryEmail);
router.post("/:id/forward", emailUpload, forwardEmail);

export default router;