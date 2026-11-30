import { fetchAttachments } from "../services/emailSyncService";
import * as zoho from "../services/zohoMailService";
import * as s3 from "../services/s3Storage";

jest.mock("../services/zohoMailService");
jest.mock("../services/s3Storage");

const z = zoho as jest.Mocked<typeof zoho>;
const s = s3 as jest.Mocked<typeof s3>;

const msg = (hasAttachment: boolean) => ({ messageId: "m1", hasAttachment }) as any;
const SIG = {
  attachmentId: "222", attachmentName: "Signature.png", attachmentSize: 500,
  contentType: "image/png", contentId: "cid-sig", inline: true,
};
const PDF = {
  attachmentId: "111", attachmentName: "report.pdf", attachmentSize: 900,
  contentType: "application/pdf", inline: false,
};
const BODY_WITH_SIG = '<p>Regards</p><img src="cid:cid-sig">';

beforeEach(() => {
  jest.resetAllMocks();
  s.uploadBufferToS3.mockImplementation(async (_b: any, name: string) => `key-${name}`);
  z.downloadAttachment.mockResolvedValue(Buffer.from("file"));
  z.downloadInlineImage.mockResolvedValue(Buffer.from("img"));
  jest.spyOn(console, "error").mockImplementation(() => {});
});

describe("fetchAttachments — inline images", () => {
  it("stores a signature image for a message Zoho flags hasAttachment=false (the reported case)", async () => {
    z.listMessageAttachments.mockResolvedValue([SIG]);
    const out = await fetchAttachments("t", "a", "f", msg(false), BODY_WITH_SIG);
    expect(out).toEqual([
      { filename: "Signature.png", fileKey: "key-Signature.png", size: 500, mimeType: "image/png", contentId: "cid-sig" },
    ]);
    expect(z.downloadInlineImage).toHaveBeenCalledWith("t", "a", "f", "m1", "cid-sig", "Signature.png");
    expect(z.downloadAttachment).not.toHaveBeenCalled();
  });

  it("does nothing when there is no attachment flag and the body has no images", async () => {
    const out = await fetchAttachments("t", "a", "f", msg(false), "<p>plain</p>");
    expect(out).toEqual([]);
    expect(z.listMessageAttachments).not.toHaveBeenCalled();
  });

  it("downloads real files through the normal endpoint and inline images through the inline one", async () => {
    z.listMessageAttachments.mockResolvedValue([PDF, SIG]);
    const out = await fetchAttachments("t", "a", "f", msg(true), BODY_WITH_SIG);
    expect(out.map((o) => o.filename)).toEqual(["report.pdf", "Signature.png"]);
    expect(z.downloadAttachment).toHaveBeenCalledTimes(1);
    expect(z.downloadAttachment).toHaveBeenCalledWith("t", "a", "f", "m1", "111");
    expect(z.downloadInlineImage).toHaveBeenCalledTimes(1);
  });

  it("falls back to the attachment endpoint if the inline endpoint fails", async () => {
    z.listMessageAttachments.mockResolvedValue([SIG]);
    z.downloadInlineImage.mockRejectedValue(new Error("404"));
    const out = await fetchAttachments("t", "a", "f", msg(true), BODY_WITH_SIG);
    expect(out).toHaveLength(1);
    expect(z.downloadAttachment).toHaveBeenCalledWith("t", "a", "f", "m1", "222");
  });

  it("a failing signature image does not cost the email its real attachment", async () => {
    z.listMessageAttachments.mockResolvedValue([PDF, SIG]);
    z.downloadInlineImage.mockRejectedValue(new Error("boom"));
    z.downloadAttachment.mockImplementation(async (_t, _a, _f, _m, id) => {
      if (id === "222") throw new Error("boom");
      return Buffer.from("file");
    });
    const out = await fetchAttachments("t", "a", "f", msg(true), BODY_WITH_SIG);
    expect(out.map((o) => o.filename)).toEqual(["report.pdf"]);
  });

  it("throws when nothing at all could be stored, so the backfill retries instead of marking it done", async () => {
    z.listMessageAttachments.mockResolvedValue([SIG]);
    z.downloadInlineImage.mockRejectedValue(new Error("boom"));
    z.downloadAttachment.mockRejectedValue(new Error("boom"));
    await expect(fetchAttachments("t", "a", "f", msg(false), BODY_WITH_SIG)).rejects.toThrow("boom");
  });

  it("a real attachment failure still throws, as before", async () => {
    z.listMessageAttachments.mockResolvedValue([PDF]);
    z.downloadAttachment.mockRejectedValue(new Error("s3 down"));
    await expect(fetchAttachments("t", "a", "f", msg(true), "")).rejects.toThrow("s3 down");
  });

  it("inlineOnly (backfill of an email that already has its files) fetches only the images", async () => {
    z.listMessageAttachments.mockResolvedValue([PDF, SIG]);
    const out = await fetchAttachments("t", "a", "f", msg(true), BODY_WITH_SIG, { inlineOnly: true });
    expect(out.map((o) => o.filename)).toEqual(["Signature.png"]);
    expect(z.downloadAttachment).not.toHaveBeenCalled();
  });

  it("skips oversized files", async () => {
    z.listMessageAttachments.mockResolvedValue([{ ...PDF, attachmentSize: 11 * 1024 * 1024 }, SIG]);
    const out = await fetchAttachments("t", "a", "f", msg(true), BODY_WITH_SIG);
    expect(out.map((o) => o.filename)).toEqual(["Signature.png"]);
  });
});