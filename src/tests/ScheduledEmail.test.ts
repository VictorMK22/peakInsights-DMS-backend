import "./testEnv";

// ── Mocks: no DB, no S3, no SMTP ────────────────────────────────────
const sendTrackedEmail = jest.fn();
const sendBroadcastEmail = jest.fn();
jest.mock("../services/emailWorkflowService", () => ({
  sendTrackedEmail: (...a: any[]) => sendTrackedEmail(...a),
  sendBroadcastEmail: (...a: any[]) => sendBroadcastEmail(...a),
}));
jest.mock("../services/emailAttachmentService", () => ({
  loadMailAttachments: jest.fn(async (a: any[]) =>
    a.map((x) => ({ filename: x.filename, content: Buffer.from("x") })),
  ),
}));
jest.mock("../services/emailThreadService", () => ({
  isThreadParticipant: jest.fn(() => true),
  resolveReplyRecipients: jest.fn(),
}));
const canSendTo = jest.fn();
jest.mock("../controllers/messageController", () => ({
  canSendTo: (...a: any[]) => canSendTo(...a),
}));
jest.mock("../utils/team", () => ({
  getTeamMembers: jest.fn(),
  getUsersForTeamKeys: jest.fn(),
}));
jest.mock("../services/notificationService", () => ({
  createNotification: jest.fn(),
}));
jest.mock("../services/s3Storage", () => ({ deleteFromS3: jest.fn() }));
jest.mock("../models/EmailLog", () => ({ EmailLog: { findById: jest.fn() } }));
jest.mock("../models/ScheduledEmail", () => ({
  ScheduledEmail: { updateOne: jest.fn(), find: jest.fn() },
}));

// User lookups: `byId` is the "database".
const byId: Record<string, any> = {};
const query = (v: any) => ({ select: () => ({ lean: async () => v }) });
jest.mock("../models/User", () => ({
  User: {
    findById: (id: string) => query(byId[id] ?? null),
    findOne: (q: any) => query(byId[String(q._id)]?.isActive ? byId[String(q._id)] : null),
    find: (q: any) => ({
      select: () => ({
        lean: async () =>
          (q._id?.$in ?? [])
            .map((id: string) => byId[id])
            .filter((u: any) => u?.isActive && u.email),
      }),
    }),
  },
}));

import {
  checkScheduleTime,
  recipientLabelFor,
  dispatchScheduledEmail,
  MIN_SCHEDULE_LEAD_MS,
  MAX_SCHEDULE_AHEAD_MS,
} from "../services/scheduledEmailService";

const SENDER = "aaaaaaaaaaaaaaaaaaaaaaa1";
const BOB = "bbbbbbbbbbbbbbbbbbbbbbb2";
const CAL = "ccccccccccccccccccccccc3";
const DAN = "ddddddddddddddddddddddd4";

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(byId)) delete byId[k];
  byId[SENDER] = { _id: SENDER, name: "Ann", email: "ann@x.com", role: "accountant", isActive: true };
  byId[BOB] = { _id: BOB, name: "Bob", email: "bob@x.com", isActive: true };
  byId[CAL] = { _id: CAL, name: "Cal", email: "cal@x.com", isActive: true };
  byId[DAN] = { _id: DAN, name: "Dan", email: "dan@x.com", isActive: true };
  canSendTo.mockResolvedValue({ allowed: true });
  sendTrackedEmail.mockResolvedValue({});
});

describe("checkScheduleTime", () => {
  const now = new Date("2026-12-03T10:00:00Z");

  it("accepts a time comfortably in the future", () => {
    const r = checkScheduleTime("2026-12-04T05:00:00Z", now);
    expect(r.ok).toBe(true);
  });

  it("rejects the past and 'right now'", () => {
    expect(checkScheduleTime("2026-12-03T09:00:00Z", now).ok).toBe(false);
    expect(checkScheduleTime(now.toISOString(), now).ok).toBe(false);
    const tooSoon = new Date(now.getTime() + MIN_SCHEDULE_LEAD_MS - 1000);
    expect(checkScheduleTime(tooSoon.toISOString(), now).ok).toBe(false);
  });

  it("rejects more than a year ahead", () => {
    const far = new Date(now.getTime() + MAX_SCHEDULE_AHEAD_MS + 60_000);
    expect(checkScheduleTime(far.toISOString(), now).ok).toBe(false);
  });

  it("rejects garbage and missing values", () => {
    expect(checkScheduleTime("not a date", now).ok).toBe(false);
    expect(checkScheduleTime(undefined, now).ok).toBe(false);
    expect(checkScheduleTime(12345, now).ok).toBe(false);
  });
});

describe("recipientLabelFor", () => {
  it("names one person, or the first plus a count", () => {
    expect(recipientLabelFor(["Bob"])).toBe("Bob");
    expect(recipientLabelFor(["Bob", "Cal", "Dan"])).toBe("Bob +2 more");
    expect(recipientLabelFor(["Bob"], 5)).toBe("Bob +4 more");
  });
});

const direct = (over: any = {}): any => ({
  _id: "s1",
  senderId: SENDER,
  kind: "direct",
  receiverId: BOB,
  subject: "Hello",
  body: "Hi Bob",
  ...over,
});

describe("dispatchScheduledEmail — direct", () => {
  it("sends through the normal pipeline", async () => {
    const r = await dispatchScheduledEmail(direct());
    expect(r.ok).toBe(true);
    expect(sendTrackedEmail).toHaveBeenCalledTimes(1);
    const arg = sendTrackedEmail.mock.calls[0][0];
    expect(arg.receiverEmail).toBe("bob@x.com");
    expect(arg.subject).toBe("Hello");
  });

  it("skips Cc people who became inactive instead of failing", async () => {
    byId[CAL].isActive = false;
    const r = await dispatchScheduledEmail(direct({ ccIds: [CAL, DAN] }));
    expect(r.ok).toBe(true);
    const cc = sendTrackedEmail.mock.calls[0][0].ccUsers.map((u: any) => u._id);
    expect(cc).toEqual([DAN]);
  });

  it("fails — and sends nothing — if the recipient was deactivated", async () => {
    byId[BOB].isActive = false;
    const r = await dispatchScheduledEmail(direct());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no longer active/i);
    expect(sendTrackedEmail).not.toHaveBeenCalled();
  });

  it("re-checks permission at send time", async () => {
    canSendTo.mockResolvedValue({ allowed: false, message: "Not allowed now" });
    const r = await dispatchScheduledEmail(direct());
    expect(r.ok).toBe(false);
    expect(r.error).toBe("Not allowed now");
    expect(sendTrackedEmail).not.toHaveBeenCalled();
  });

  it("fails if the sender's account was deactivated", async () => {
    byId[SENDER].isActive = false;
    const r = await dispatchScheduledEmail(direct());
    expect(r.ok).toBe(false);
    expect(sendTrackedEmail).not.toHaveBeenCalled();
  });

  it("reports the failed EmailLog so the UI can point to Resend", async () => {
    const err: any = new Error("SMTP down");
    err.emailLogId = "log123";
    sendTrackedEmail.mockRejectedValue(err);
    const r = await dispatchScheduledEmail(direct());
    expect(r).toEqual({ ok: false, error: "SMTP down", emailLogId: "log123" });
  });

  it("loads stored attachments and passes them along", async () => {
    const r = await dispatchScheduledEmail(
      direct({ attachments: [{ fileKey: "k1", filename: "a.pdf", mimeType: "application/pdf", size: 3 }] }),
    );
    expect(r.ok).toBe(true);
    const arg = sendTrackedEmail.mock.calls[0][0];
    expect(arg.attachments).toHaveLength(1);
    expect(arg.mailAttachments).toHaveLength(1);
  });
});

describe("dispatchScheduledEmail — group", () => {
  const group = (over: any = {}): any => ({
    _id: "s2",
    senderId: SENDER,
    kind: "group",
    recipientIds: [BOB, CAL, DAN],
    subject: "All",
    body: "Hi all",
    ...over,
  });

  it("sends to the people still active and notes the skipped ones", async () => {
    byId[DAN].isActive = false;
    sendBroadcastEmail.mockResolvedValue({ total: 2, sent: 2, failed: 0 });
    const r = await dispatchScheduledEmail(group());
    expect(r.ok).toBe(true);
    expect(r.note).toMatch(/1 recipient/);
    const arg = sendBroadcastEmail.mock.calls[0][0];
    expect(arg.audience).toBe("selected");
    expect(arg.recipients.map((u: any) => u._id).sort()).toEqual([BOB, CAL].sort());
  });

  it("fails when nobody can be emailed any more", async () => {
    byId[BOB].isActive = byId[CAL].isActive = byId[DAN].isActive = false;
    const r = await dispatchScheduledEmail(group());
    expect(r.ok).toBe(false);
    expect(sendBroadcastEmail).not.toHaveBeenCalled();
  });

  it("is a failure if every delivery failed, a success with a note if some did", async () => {
    sendBroadcastEmail.mockResolvedValue({ total: 3, sent: 0, failed: 3, firstError: "boom" });
    expect((await dispatchScheduledEmail(group())).error).toBe("boom");

    sendBroadcastEmail.mockResolvedValue({ total: 3, sent: 2, failed: 1 });
    const partial = await dispatchScheduledEmail(group());
    expect(partial.ok).toBe(true);
    expect(partial.note).toMatch(/2 of 3/);
  });
});