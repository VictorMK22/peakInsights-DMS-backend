import JSZip from "jszip";
import * as XLSX from "xlsx";

/**
 * HTML previews for Word / PowerPoint files that browsers can't display.
 *
 * Runs on Vercel's serverless runtime, which has no LibreOffice, so these are
 * pure-JS text conversions:
 *   .docx → mammoth (full formatting)            [handled by callers]
 *   .doc  → word-extractor (text + paragraphs)
 *   .pptx → JSZip + slide XML (text per slide)
 *   .ppt  → SheetJS' CFB reader + PowerPoint binary text records
 *
 * Slides/legacy docs preview as TEXT — images, layout and formatting are not
 * reproduced. The viewer says so, and Download always remains available.
 * Everything returned is HTML-escaped here and sanitised again client-side.
 */

/** Word/PowerPoint files bigger than this get Download only, no preview.
 *  Default 25 MB; raise with OFFICE_PREVIEW_MAX_MB (needs function memory). */
export const OFFICE_PREVIEW_MAX_BYTES =
  (Number(process.env.OFFICE_PREVIEW_MAX_MB) || 25) * 1024 * 1024;

export const OFFICE_PREVIEW_EXT = /\.(docx|doc|pptx|ppt)$/i;

const esc = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const NOTE =
  '<p><em>Text-only preview — images, layout and formatting aren\'t shown. Download the file to see it in full.</em></p>';

const slidesHtml = (slides: string[][]): string => {
  const body = slides
    .map((lines, i) => {
      const [title, ...rest] = lines;
      return (
        `<section><h2>Slide ${i + 1}${title ? ` — ${esc(title)}` : ""}</h2>` +
        rest.map((l) => `<p>${esc(l)}</p>`).join("") +
        "</section><hr/>"
      );
    })
    .join("");
  return NOTE + (body || "<p>No readable text found in this presentation.</p>");
};

// ── .pptx ────────────────────────────────────────────────────────────
export async function pptxToHtml(buffer: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buffer);
  const names = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort(
      (a, b) =>
        Number(a.match(/slide(\d+)\.xml/)![1]) -
        Number(b.match(/slide(\d+)\.xml/)![1]),
    );
  const decode = (t: string) =>
    t
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&");
  const slides: string[][] = [];
  for (const n of names) {
    const xml = await zip.files[n].async("string");
    const lines: string[] = [];
    // one <a:p> = one paragraph; join its <a:t> runs
    for (const p of xml.match(/<a:p[ >][\s\S]*?<\/a:p>/g) ?? []) {
      const text = (p.match(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g) ?? [])
        .map((r) => decode(r.replace(/<[^>]+>/g, "")))
        .join("")
        .trim();
      if (text) lines.push(text);
    }
    slides.push(lines);
  }
  return slidesHtml(slides);
}

// ── .doc ─────────────────────────────────────────────────────────────
export async function docToHtml(buffer: Buffer): Promise<string> {
  const WordExtractor = (await import("word-extractor")).default;
  const doc = await new WordExtractor().extract(buffer);
  const text: string = doc.getBody() ?? "";
  const paras = text
    .split(/\r?\n|\r/)
    .map((l: string) => l.trim())
    .filter(Boolean);
  return (
    NOTE +
    (paras.length
      ? paras.map((p: string) => `<p>${esc(p)}</p>`).join("")
      : "<p>No readable text found in this document.</p>")
  );
}

// ── .ppt (binary) ────────────────────────────────────────────────────
// PowerPoint 97-2003 stores slide text as records inside the
// "PowerPoint Document" stream of a CFB container. Record header = 8 bytes:
// verInstance(2) type(2) length(4). Container records (ver 0xF) nest more
// records; slide containers (type 0x03EE) separate slides; text lives in
// TextCharsAtom (0x0FA0, UTF-16LE) and TextBytesAtom (0x0FA8, Latin-1).
export function pptToHtml(buffer: Buffer): string {
  const cfb = XLSX.CFB.read(buffer, { type: "buffer" });
  const entry = XLSX.CFB.find(cfb, "/PowerPoint Document");
  if (!entry || !entry.content) {
    return NOTE + "<p>No readable text found in this presentation.</p>";
  }
  const data = Buffer.from(entry.content as Uint8Array);
  const slides: string[][] = [];
  let current: string[] | null = null;

  const walk = (start: number, end: number): void => {
    let pos = start;
    while (pos + 8 <= end) {
      const verInst = data.readUInt16LE(pos);
      const type = data.readUInt16LE(pos + 2);
      const len = data.readUInt32LE(pos + 4);
      const bodyStart = pos + 8;
      const bodyEnd = Math.min(bodyStart + len, end);
      if (bodyEnd < bodyStart) break;
      if (type === 0x03ee) {
        current = [];
        slides.push(current);
        walk(bodyStart, bodyEnd);
        current = null;
      } else if ((verInst & 0xf) === 0xf) {
        walk(bodyStart, bodyEnd);
      } else if (current && (type === 0x0fa0 || type === 0x0fa8)) {
        const raw = data.subarray(bodyStart, bodyEnd);
        const text =
          type === 0x0fa0
            ? raw.toString("utf16le")
            : raw.toString("latin1");
        for (const l of text.split(/\r\n|\r|\n|\v/)) {
          const t = l.trim();
          if (t) current.push(t);
        }
      }
      pos = bodyStart + len;
    }
  };
  walk(0, data.length);
  return slidesHtml(slides);
}

/**
 * Convert any supported Office file to preview HTML, or null when the type
 * isn't handled here (.docx stays with mammoth in the callers).
 */
export async function officeToHtml(
  buffer: Buffer,
  fileName: string,
): Promise<string | null> {
  const n = fileName.toLowerCase();
  if (n.endsWith(".pptx")) return pptxToHtml(buffer);
  if (n.endsWith(".ppt")) return pptToHtml(buffer);
  if (n.endsWith(".doc")) return docToHtml(buffer);
  return null;
}