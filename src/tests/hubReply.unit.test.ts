import "./testEnv";

const BRIAN = "aaaaaaaaaaaaaaaaaaaaaaa1";
const NIXON = "bbbbbbbbbbbbbbbbbbbbbbb2";
let last: any;
let author: string | null;

jest.mock("../models/EmailLog", () => ({
  EmailLog: {
    findOne: () => ({ sort: () => ({ select: () => ({ lean: async () => last }) }) }),
  },
}));
jest.mock("../services/hubMailService", () => ({
  isHubAddress: (e?: string) => e === "hub@x.com",
  findHubAuthorId: async () => author,
}));

import { resolveReplyRecipients } from "../services/emailThreadService";

const root = {
  _id: "root1",
  receiverId: NIXON,
  externalSender: { email: "hub@x.com", name: "Brian via PeakInsights Hub" },
};

describe("replying to a synced copy of hub mail", () => {
  beforeEach(() => {
    last = { _id: "root1", receiverId: NIXON };
    author = BRIAN;
  });

  it("goes to the colleague, not the shared address", async () => {
    const r = await resolveReplyRecipients(root, NIXON);
    expect(r.toId).toBe(BRIAN);
    expect(r.toExternal).toBeUndefined();
  });

  it("still does after an earlier reply that went to the shared address", async () => {
    last = { _id: "r1", senderId: NIXON };
    expect((await resolveReplyRecipients(root, NIXON)).toId).toBe(BRIAN);
  });

  it("does not send to yourself after a misdirected reply is moved", async () => {
    last = { _id: "r1", senderId: NIXON };
    const moved = { _id: "o1", senderId: BRIAN, receiverId: NIXON };
    expect((await resolveReplyRecipients(moved, NIXON)).toId).toBe(BRIAN);
  });

  it("returns nobody when the author is unknown", async () => {
    author = null;
    const r = await resolveReplyRecipients(root, NIXON);
    expect(r.toId).toBeNull();
    expect(r.toExternal).toBeUndefined();
  });
});