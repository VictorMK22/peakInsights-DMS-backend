import { Router, RequestHandler } from "express";
import { requireCronSecret } from "../middleware/cronAuth";
import {
  runEmailSync,
  runDocumentRetrySweep,
  runLargeDocumentIndex,
  runUploadSweep,
  runMeetingReminders,
  runTaskReminders,
  runBookingRequestSweep,
  runSalesWeeklyReport,
  runMaDeadlines,
  runScheduledEmails,
} from "../controllers/cronController";

const router = Router();
router.use(requireCronSecret);

// Vercel Cron calls these with GET (and sends `Authorization: Bearer
// $CRON_SECRET` itself once CRON_SECRET is set on the project). POST stays
// so a manual curl, GitHub Actions or any other scheduler keeps working.
const cron = (path: string, handler: RequestHandler) => {
  router.get(path, handler);
  router.post(path, handler);
};

cron("/sync-emails", runEmailSync);
// Sends emails whose scheduled time has arrived — call EVERY MINUTE.
cron("/send-scheduled-emails", runScheduledEmails);
cron("/process-documents", runDocumentRetrySweep);
// Big .docx/.pptx/.xlsx uploads — every ~10 min. Rewritten to its own
// long-running function in vercel.json (api/index-large.ts).
cron("/index-large-documents", runLargeDocumentIndex);
// Deletes never-attached direct uploads from S3 — hourly.
cron("/sweep-uploads", runUploadSweep);
cron("/meeting-reminders", runMeetingReminders);
cron("/task-reminders", runTaskReminders);
cron("/booking-requests", runBookingRequestSweep);
cron("/sales-weekly-report", runSalesWeeklyReport);
// Management Accounts 15th-day deadline monitor — call daily (see cronController).
cron("/ma-deadlines", runMaDeadlines);

export default router;