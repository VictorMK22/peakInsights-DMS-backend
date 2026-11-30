import axios from "axios";
import {
  listMessageAttachments,
  downloadInlineImage,
} from "../services/zohoMailService";
import {
  hasUnresolvedInlineImages,
  planSyncedAttachments,
  resolveCidImages,
} from "../services/emailAttachmentService";

jest.mock("axios");
const mockedGet = axios.get as jest.Mock;

// Shape taken from Zoho's documented "Get Email Attachment Info" response.
const ZOHO_RESPONSE = {
  data: {
    data: {
      attachments: [
        { attachmentSize: 15321, attachmentName: "report.pdf", attachmentId: "111" },
      ],
      inline: [
        {
          attachmentSize: 71730,
          attachmentName: "Signature Nixon.png",
          attachmentId: "222",
          cid: "0.288.9068__inline__img__src",
        },
      ],
      messageId: "m1",
    },
  },
};

describe("listMessageAttachments", () => {
  beforeEach(() => mockedGet.mockReset());

  it("asks Zoho for inline images (the API leaves them out by default)", async () => {
    mockedGet.mockResolvedValue(ZOHO_RESPONSE);
    await listMessageAttachments("tok", "acc", "fold", "m1");
    expect(mockedGet).toHaveBeenCalledTimes(1);
    expect(mockedGet.mock.calls[0][1].params).toEqual({ includeInline: true });
  });

  it("returns real attachments and inline images, flagged apart", async () => {
    mockedGet.mockResolvedValue(ZOHO_RESPONSE);
    const metas = await listMessageAttachments("tok", "acc", "fold", "m1");
    expect(metas).toHaveLength(2);
    expect(metas[0]).toMatchObject({ attachmentId: "111", inline: false, contentType: "application/pdf" });
    expect(metas[1]).toMatchObject({
      attachmentId: "222",
      inline: true,
      contentId: "0.288.9068__inline__img__src",
      contentType: "image/png", // inferred: inline entries carry no content type
    });
  });

  it("does not list a file twice when Zoho repeats it in both lists", async () => {
    mockedGet.mockResolvedValue({
      data: { data: { attachments: [{ attachmentId: "9", attachmentName: "a.png", attachmentSize: 1 }], inline: [{ attachmentId: "9", attachmentName: "a.png", attachmentSize: 1, cid: "c" }] } },
    });
    const metas = await listMessageAttachments("t", "a", "f", "m");
    expect(metas).toHaveLength(1);
    expect(metas[0].inline).toBe(false);
  });

  it("still copes with a response that has no inline list, or a bare array", async () => {
    mockedGet.mockResolvedValueOnce({ data: { data: { attachments: [{ attachmentId: "1", attachmentName: "x.pdf", attachmentSize: 5 }] } } });
    expect(await listMessageAttachments("t", "a", "f", "m")).toHaveLength(1);
    mockedGet.mockResolvedValueOnce({ data: { data: [{ attachmentId: "2", attachmentName: "y.pdf", attachmentSize: 5 }] } });
    expect(await listMessageAttachments("t", "a", "f", "m")).toHaveLength(1);
    mockedGet.mockResolvedValueOnce({ data: {} });
    expect(await listMessageAttachments("t", "a", "f", "m")).toEqual([]);
  });
});

describe("downloadInlineImage", () => {
  it("uses Zoho's inline endpoint with the content id", async () => {
    mockedGet.mockReset();
    mockedGet.mockResolvedValue({ data: new Uint8Array([1, 2, 3]).buffer });
    const buf = await downloadInlineImage("tok", "acc", "fold", "m1", "cid-1", "sig.png");
    expect(mockedGet.mock.calls[0][0]).toMatch(/\/accounts\/acc\/folders\/fold\/messages\/m1\/inline$/);
    expect(mockedGet.mock.calls[0][1].params).toEqual({ contentId: "cid-1", fileName: "sig.png" });
    expect(mockedGet.mock.calls[0][1].responseType).toBe("arraybuffer");
    expect([...buf]).toEqual([1, 2, 3]);
  });
});

describe("planSyncedAttachments", () => {
  const limits = { maxFiles: 2, maxInline: 2, maxBytes: 100 };
  const f = (id: string, size = 10, inline = false) => ({ id, attachmentSize: size, inline });

  it("caps real files and inline images separately", () => {
    const plan = planSyncedAttachments(
      [f("a"), f("b"), f("c"), f("i1", 10, true), f("i2", 10, true), f("i3", 10, true)],
      limits,
    );
    expect(plan.map((m) => m.id)).toEqual(["a", "b", "i1", "i2"]);
  });

  it("a pile of signature images cannot crowd out a real attachment", () => {
    const plan = planSyncedAttachments(
      [f("i1", 1, true), f("i2", 1, true), f("i3", 1, true), f("doc")],
      limits,
    );
    expect(plan.map((m) => m.id)).toContain("doc");
  });

  it("skips oversized files", () => {
    const plan = planSyncedAttachments([f("big", 101), f("ok", 100)], limits);
    expect(plan.map((m) => m.id)).toEqual(["ok"]);
  });

  it("inlineOnly leaves real files alone", () => {
    const plan = planSyncedAttachments([f("doc"), f("i1", 1, true)], limits, { inlineOnly: true });
    expect(plan.map((m) => m.id)).toEqual(["i1"]);
  });
});

describe("hasUnresolvedInlineImages", () => {
  const body = '<p>Regards</p><img src="cid:0.288.9068__inline__img__src">';
  const stored = [{ fileKey: "k1.png", filename: "Signature.png", contentId: "0.288.9068__inline__img__src", mimeType: "image/png", size: 1 }] as any;

  it("is true when the body points at an image nothing stored covers", () => {
    expect(hasUnresolvedInlineImages(body, [])).toBe(true);
    expect(hasUnresolvedInlineImages(body, [{ fileKey: "doc.pdf", filename: "doc.pdf", mimeType: "application/pdf", size: 1 }] as any)).toBe(true);
  });

  it("is false once the image is stored", () => {
    expect(hasUnresolvedInlineImages(body, stored)).toBe(false);
    expect(resolveCidImages(body, stored)).not.toContain("cid:");
  });

  it("catches Zoho-hosted image URLs too, and ignores plain bodies", () => {
    expect(hasUnresolvedInlineImages('<img src="https://mail.zoho.com/zm/ImageDisplay?f=sig.png&cid=abc">', [])).toBe(true);
    expect(hasUnresolvedInlineImages("<p>No pictures here</p>", [])).toBe(false);
    expect(hasUnresolvedInlineImages("", [])).toBe(false);
  });
});

describe("resolveCidImages matching", () => {
  const png = (filename: string, contentId?: string) =>
    ({ fileKey: `${filename}.key`, filename, contentId, mimeType: "image/png", size: 1 }) as any;

  it("matches by Content-ID", () => {
    const out = resolveCidImages('<img src="cid:abc123">', [png("a.png", "abc123")]);
    expect(out).toContain("/api/files/a.png.key");
    expect(out).not.toContain("cid:");
  });

  it("matches an id that contains spaces by file name", () => {
    const out = resolveCidImages('<img src="cid:Signature Nixon.png" alt="x">', [png("Signature Nixon.png", "0.1__inline")]);
    expect(out).toContain("/api/files/Signature%20Nixon.png.key");
    expect(out).not.toContain("cid:");
  });

  it("matches Outlook-style ids (name@hash) to the plain file name Zoho reports", () => {
    const out = resolveCidImages('<img src="cid:image001.png@01DC5A3B.9F2E1A40">', [png("image001.png", "0.288.9__inline__img__src")]);
    expect(out).toContain("/api/files/image001.png.key");
    expect(out).not.toContain("cid:");
  });

  it("leaves an id nothing matches untouched", () => {
    const body = '<img src="cid:unknown@x">';
    expect(resolveCidImages(body, [png("other.png", "other")])).toBe(body);
  });
});