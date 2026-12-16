import fs from "fs";
import mammoth from "mammoth";

export const extractDocumentText = async (
  input: Buffer | string,
  fileType: string,
): Promise<string> => {
  try {
    // =========================
    // 📄 WORD DOCUMENTS (DOCX)
    // =========================
    if (fileType.includes("word") || fileType.includes("officedocument")) {
      if (Buffer.isBuffer(input)) {
        const result = await mammoth.extractRawText({ buffer: input });
        return result.value;
      }

      if (!fs.existsSync(input)) return "";

      const result = await mammoth.extractRawText({ path: input });
      return result.value;
    }

    // =========================
    // 📕 PDF DOCUMENTS
    // =========================
    if (fileType === "application/pdf") {
      let buffer: Buffer;

      if (Buffer.isBuffer(input)) {
        buffer = input;
      } else {
        if (!fs.existsSync(input)) return "";
        buffer = fs.readFileSync(input);
      }

      // Loaded lazily so a PDF problem can't crash unrelated routes.
      // Order matters: "pdf-parse/worker" loads @napi-rs/canvas, which
      // provides DOMMatrix, and must come before "pdf-parse" itself.
      // Keep both as literal require() calls so Vercel bundles the files.
      const { CanvasFactory, getData } = require("pdf-parse/worker");
      const { PDFParse } = require("pdf-parse");
      PDFParse.setWorker(getData());

      const parser = new PDFParse({ data: buffer, CanvasFactory });
      try {
        const data = await parser.getText({ pageJoiner: "" });
        return data.text || "";
      } finally {
        await parser.destroy();
      }
    }

    // =========================
    // 📃 TEXT FILES (BONUS)
    // =========================
    if (fileType.includes("text/plain")) {
      if (Buffer.isBuffer(input)) {
        return input.toString("utf-8");
      }

      if (!fs.existsSync(input)) return "";
      return fs.readFileSync(input, "utf-8");
    }

    return "";
  } catch (error) {
    console.error("❌ Extraction failed:", error);
    return "";
  }
};