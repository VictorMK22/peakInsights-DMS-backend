import "./testEnv";

// ── Mocks: no DB. `staff` = hub users' addresses; `recentOutbound` = how many
// emails to outside people this sender already sent in the last hour. ──
let staff: { name: string; email: string }[] = [];
let recentOutbound = 0;
let thread: any[] = [];
jest.mock("../models/User", () => ({
  User: {
    find: () => ({
      select: () => ({
        lean: async () => staff,
      }),
    }),
  },
}));
jest.mock("../models/EmailLog", () => ({
  EmailLog: {
    countDocuments: jest.fn(async () => recentOutbound),
    findOne: () => ({
      sort: () => ({
        select: () => ({
          lean: async () => (thread.length ? thread[thread.length - 1] : null),
        }),
      }),
    }),
  },
}));

import {
  EXTERNAL_MAX_CC,
  buildForwardedBody,
  checkExternalRateLimit,
  emailBodyToText,
  isValidExternalEmail,
  parseExternalAddress,
  parseExternalEmailList,
  validateExternalRecipients,
} from "../utils/externalRecipients";
import { resolveReplyRecipients } from "../services/emailThreadService";

beforeEach(() => {
  staff = [];
  recentOutbound = 0;
  thread = [];
  delete process.env.EMAIL_EXTERNAL_ENABLED;
  delete process.env.EMAIL_EXTERNAL_BLOCKED_DOMAINS;
});

describe("isValidExternalEmail", () => {
  it("accepts normal addresses", () => {
    expect(isValidExternalEmail("jane.doe+x@client.co.ke")).toBe(true);
  });
  it.each([
    "no-at.com",
    "a@b",
    "a b@c.com",
    "a@b.com\r\nBcc: x@y.com",
    "a@b.com,c@d.com",
    "<a@b.com>",
    "",
  ])("rejects %j", (bad) => {
    expect(isValidExternalEmail(bad)).toBe(false);
  });
});

describe("parsing", () => {
  it("parses an object, a JSON string and a bare address", () => {
    expect(parseExternalAddress({ email: " A@B.com ", name: "Al" })).toEqual({
      email: "a@b.com",
      name: "Al",
    });
    expect(parseExternalAddress('{"email":"x@y.com"}')?.email).toBe("x@y.com");
    expect(parseExternalAddress("x@y.com")?.email).toBe("x@y.com");
    expect(parseExternalAddress("")).toBeNull();
  });
  it("strips control characters and angle brackets from names", () => {
    expect(parseExternalAddress({ email: "a@b.com", name: 'Al\r\n<"x">' })?.name).toBe(
      "Alx",
    );
  });
  it("parses lists (array, JSON string, comma list) and de-duplicates", () => {
    expect(parseExternalEmailList(["A@b.com", "a@b.com", "c@d.com"])).toEqual([
      "a@b.com",
      "c@d.com",
    ]);
    expect(parseExternalEmailList('["a@b.com"]')).toEqual(["a@b.com"]);
    expect(parseExternalEmailList("a@b.com, c@d.com;e@f.com")).toEqual([
      "a@b.com",
      "c@d.com",
      "e@f.com",
    ]);
    expect(parseExternalEmailList(undefined)).toEqual([]);
  });
});

describe("validateExternalRecipients", () => {
  const to = { email: "client@acme.com" };

  it("passes a normal outside recipient", async () => {
    expect(await validateExternalRecipients({ to, cc: ["b@acme.com"] })).toBeNull();
  });
  it("does nothing when nobody is outside the hub", async () => {
    expect(await validateExternalRecipients({})).toBeNull();
  });
  it("refuses a hub user's address (staff go through the normal rules)", async () => {
    staff = [{ name: "Pat", email: "pat@peak-insights.com" }];
    const r = await validateExternalRecipients({
      to: { email: "pat@peak-insights.com" },
    });
    expect(r).toMatch(/Pat/);
  });
  it("refuses a malformed address", async () => {
    expect(
      await validateExternalRecipients({ to: { email: "nope" } }),
    ).toMatch(/not a valid email/);
  });
  it("limits outside Cc people", async () => {
    const cc = Array.from({ length: EXTERNAL_MAX_CC + 1 }, (_, i) => `c${i}@acme.com`);
    expect(await validateExternalRecipients({ to, cc })).toMatch(/at most/);
  });
  it("refuses duplicates and the sender's own address", async () => {
    expect(
      await validateExternalRecipients({ to, cc: ["client@acme.com"] }),
    ).toMatch(/more than once/);
    expect(
      await validateExternalRecipients({ to, senderEmail: "CLIENT@acme.com" }),
    ).toMatch(/own address/);
  });
  it("honours the blocked-domain list, including subdomains", async () => {
    process.env.EMAIL_EXTERNAL_BLOCKED_DOMAINS = "spam.com, @evil.org";
    expect(await validateExternalRecipients({ to: { email: "a@spam.com" } })).toMatch(
      /not allowed/,
    );
    expect(await validateExternalRecipients({ to: { email: "a@mail.evil.org" } })).toMatch(
      /not allowed/,
    );
    expect(await validateExternalRecipients({ to })).toBeNull();
  });
  it("can be switched off", async () => {
    process.env.EMAIL_EXTERNAL_ENABLED = "false";
    expect(await validateExternalRecipients({ to })).toMatch(/switched off/);
  });
});

describe("checkExternalRateLimit", () => {
  it("allows until the hourly cap, then refuses", async () => {
    recentOutbound = 29;
    expect(await checkExternalRateLimit("u1")).toBeNull();
    recentOutbound = 30;
    expect(await checkExternalRateLimit("u1")).toMatch(/at most 30/);
  });
});

describe("forwarded text", () => {
  it("turns HTML into readable text", () => {
    expect(
      emailBodyToText("<style>p{}</style><p>Hi&nbsp;Sam</p><p>A &amp; B<br>bye</p>"),
    ).toBe("Hi Sam\nA & B\nbye");
    expect(emailBodyToText("just text")).toBe("just text");
  });

  it("builds the header from the stored email and puts the note first", () => {
    const out = buildForwardedBody("Please see below", {
      fromName: "Ann",
      fromEmail: "ann@x.com",
      toLine: "Bob <bob@x.com>",
      date: new Date("2026-03-04T10:00:00Z"),
      subject: "Quote",
      body: "Numbers attached",
    });
    expect(out.startsWith("Please see below\n\n---------- Forwarded message")).toBe(true);
    expect(out).toContain("From: Ann <ann@x.com>");
    expect(out).toContain("Subject: Quote");
    expect(out).toContain("To: Bob <bob@x.com>");
    expect(out.endsWith("Numbers attached")).toBe(true);
  });

  it("keeps the whole message within what is actually delivered", () => {
    const out = buildForwardedBody("note", {
      fromName: "Ann",
      toLine: "Bob",
      date: new Date(),
      subject: "Long",
      body: "x".repeat(20000),
    });
    expect(out.length).toBeLessThanOrEqual(5000);
    expect(out).toContain("[…truncated]");
  });
});

describe("threads that began with an email TO someone outside the hub", () => {
  const ANN = "aaaaaaaaaaaaaaaaaaaaaaa1";
  const CAL = "ccccccccccccccccccccccc3";
  const root: any = {
    _id: "root1",
    senderId: ANN,
    externalRecipient: { email: "client@acme.com", name: "Client" },
    ccIds: [CAL],
  };

  it("the starter's follow-up goes to the outside person and Cc's colleagues", async () => {
    thread = [{ _id: "root1", senderId: ANN }];
    const r = await resolveReplyRecipients(root, ANN);
    expect(r.toId).toBeNull();
    expect(r.toExternal).toEqual({ email: "client@acme.com", name: "Client" });
    expect(r.ccIds).toEqual([CAL]);
  });

  it("a Cc'd colleague also replies to the outside person, with the starter Cc'd", async () => {
    thread = [{ _id: "root1", senderId: ANN }];
    const r = await resolveReplyRecipients(root, CAL);
    expect(r.toExternal?.email).toBe("client@acme.com");
    expect(r.ccIds).toEqual([ANN]);
  });
});