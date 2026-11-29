import * as XLSX from "xlsx";
import JSZip from "jszip";
import {
  buildSpreadsheetPreview,
  isSpreadsheetFile,
} from "../utils/spreadsheetPreview";

const toBuffer = (wb: XLSX.WorkBook, bookType: XLSX.BookType = "xlsx") =>
  Buffer.from(XLSX.write(wb, { type: "buffer", bookType }));

describe("isSpreadsheetFile", () => {
  it("recognises spreadsheets by extension even when the mime type is generic", () => {
    expect(isSpreadsheetFile("application/octet-stream", "Budget 2026.XLSX")).toBe(true);
    expect(isSpreadsheetFile(undefined, "a1b2.xls")).toBe(true);
    expect(isSpreadsheetFile(undefined, "data.csv")).toBe(true);
  });

  it("recognises spreadsheets by mime type when the name has no extension", () => {
    expect(
      isSpreadsheetFile(
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "download",
      ),
    ).toBe(true);
    expect(isSpreadsheetFile("application/vnd.ms-excel", undefined)).toBe(true);
  });

  it("does not claim documents, PDFs or images", () => {
    expect(isSpreadsheetFile("application/pdf", "a.pdf")).toBe(false);
    expect(
      isSpreadsheetFile(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "a.docx",
      ),
    ).toBe(false);
    expect(isSpreadsheetFile("image/png", "a.png")).toBe(false);
  });
});

describe("buildSpreadsheetPreview", () => {
  it("returns every visible sheet as rows of display strings", async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ["Client", "Amount"],
        ["Keeke Art", 1234.5],
        ["Acme", 99],
      ]),
      "Invoices",
    );
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([["Total"], [1333.5]]),
      "Summary",
    );

    const preview = await buildSpreadsheetPreview(toBuffer(wb), "a.xlsx");

    expect(preview.sheets.map((s) => s.name)).toEqual(["Invoices", "Summary"]);
    expect(preview.sheets[0].rows).toEqual([
      ["Client", "Amount"],
      ["Keeke Art", "1234.5"],
      ["Acme", "99"],
    ]);
    expect(preview.sheets[0].totalRows).toBe(3);
    expect(preview.sheets[0].truncated).toBe(false);
    expect(preview.sheetsTruncated).toBe(false);
  });

  it("keeps number formats as Excel shows them", async () => {
    const ws = XLSX.utils.aoa_to_sheet([[0.256]]);
    ws["A1"].z = "0.0%";
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Rates");

    const preview = await buildSpreadsheetPreview(toBuffer(wb), "a.xlsx");
    expect(preview.sheets[0].rows[0][0]).toBe("25.6%");
  });

  it("leaves out sheets the author hid", async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["visible"]]), "Shown");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["secret"]]), "Hidden");
    wb.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }] };

    const preview = await buildSpreadsheetPreview(toBuffer(wb), "a.xlsx");
    expect(preview.sheets.map((s) => s.name)).toEqual(["Shown"]);
  });

  it("caps rows and says the sheet was cut off", async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => [`row ${i + 1}`, i]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Big");

    const preview = await buildSpreadsheetPreview(toBuffer(wb), "a.xlsx");
    const sheet = preview.sheets[0];
    expect(sheet.rows).toHaveLength(1000);
    expect(sheet.rows[999][0]).toBe("row 1000");
    expect(sheet.totalRows).toBe(1500);
    expect(sheet.truncated).toBe(true);
  });

  it("caps columns", async () => {
    const wide = [Array.from({ length: 100 }, (_, i) => `c${i}`)];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(wide), "Wide");

    const sheet = (await buildSpreadsheetPreview(toBuffer(wb), "a.xlsx")).sheets[0];
    expect(sheet.rows[0]).toHaveLength(60);
    expect(sheet.totalCols).toBe(100);
    expect(sheet.truncated).toBe(true);
  });

  it("ignores a declared range that is far bigger than the data", async () => {
    // A sheet "formatted" down to the last row declares a huge range although
    // only A1:B2 holds anything. It must not be walked cell by cell. (Patched
    // into the file's <dimension> after writing — setting !ref before writing
    // would make SheetJS emit a million empty rows.)
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ["a", "b"],
        ["c", "d"],
      ]),
      "Formatted",
    );
    const zip = await JSZip.loadAsync(toBuffer(wb));
    const sheetPath = "xl/worksheets/sheet1.xml";
    const xml = await zip.file(sheetPath)!.async("string");
    expect(xml).toContain('<dimension ref="A1:B2"/>');
    zip.file(sheetPath, xml.replace('<dimension ref="A1:B2"/>', '<dimension ref="A1:XFD1048576"/>'));
    const inflated = await zip.generateAsync({ type: "nodebuffer" });

    const started = Date.now();
    const sheet = (await buildSpreadsheetPreview(inflated, "a.xlsx")).sheets[0];
    expect(Date.now() - started).toBeLessThan(5000);
    expect(sheet.rows).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(sheet.totalRows).toBe(2);
    expect(sheet.totalCols).toBe(2);
  });

  it("drops trailing empty rows and handles an empty sheet", async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["x"], [""], [""]]), "Pad");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([]), "Empty");

    const preview = await buildSpreadsheetPreview(toBuffer(wb), "a.xlsx");
    expect(preview.sheets[0].rows).toEqual([["x"]]);
    expect(preview.sheets[1]).toMatchObject({ rows: [], totalRows: 0, truncated: false });
  });

  it("truncates very long cell text", async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["x".repeat(2000)]]), "Long");
    const cell = (await buildSpreadsheetPreview(toBuffer(wb), "a.xlsx")).sheets[0].rows[0][0];
    expect(cell.length).toBe(501);
    expect(cell.endsWith("…")).toBe(true);
  });

  it("reads legacy .xls files", async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["old", "format"]]), "S");
    const preview = await buildSpreadsheetPreview(toBuffer(wb, "biff8"), "a.xls");
    expect(preview.sheets[0].rows).toEqual([["old", "format"]]);
  });

  it("decodes CSV as UTF-8 and strips a BOM", async () => {
    const csv = "\uFEFFName,City\nWanjiru,Nairobi\nZoë,Kiambu\n";
    const preview = await buildSpreadsheetPreview(Buffer.from(csv, "utf-8"), "data.csv");
    expect(preview.sheets[0].rows).toEqual([
      ["Name", "City"],
      ["Wanjiru", "Nairobi"],
      ["Zoë", "Kiambu"],
    ]);
  });
});
