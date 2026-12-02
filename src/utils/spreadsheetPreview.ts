import path from "path";

/**
 * Turns a spreadsheet (.xlsx / .xlsm / .xls / .ods / .csv) into a small,
 * bounded JSON structure the browser can render as a table.
 *
 * Why this exists: browsers cannot display Office spreadsheets. Handing the
 * file's URL to an <iframe> makes the browser DOWNLOAD it instead, which is
 * what happened when a user tried to preview an .xlsx. DOCX files already get
 * converted server-side (mammoth); this is the equivalent for spreadsheets.
 *
 * Everything is capped so a huge or maliciously-declared workbook can't take
 * the serverless function down or produce a gigantic response:
 *   - MAX_SHEETS  sheets are returned
 *   - MAX_ROWS    rows per sheet
 *   - MAX_COLS    columns per sheet
 *   - MAX_CELL_CHARS characters per cell
 * Each sheet reports whether it was cut off, and its real size, so the UI can
 * say "showing the first N of M rows" and offer Download for the rest.
 */

export const SPREADSHEET_EXTENSIONS = [
  ".xlsx",
  ".xlsm",
  ".xls",
  ".ods",
  ".csv",
];

/** Files bigger than this are not parsed in the request — Download only.
 *  Default 20 MB; raise with SPREADSHEET_PREVIEW_MAX_MB (parsing inflates the
 *  file in memory, so raise the function's memory first). */
export const MAX_SPREADSHEET_PREVIEW_BYTES =
  (Number(process.env.SPREADSHEET_PREVIEW_MAX_MB) || 20) * 1024 * 1024;

const MAX_SHEETS = 30;
const MAX_ROWS = 1000;
const MAX_COLS = 60;
const MAX_CELL_CHARS = 500;
// Bounds how far SheetJS reads down a sheet while parsing, so a sheet declared
// as A1:XFD1048576 can't blow up memory/time. Slightly above MAX_ROWS so we can
// still tell the user the sheet has more rows than are shown.
const PARSE_ROW_LIMIT = 20_000;

const SPREADSHEET_MIME_HINTS = [
  "spreadsheetml", // .xlsx / .xlsm
  "ms-excel", // .xls
  "opendocument.spreadsheet", // .ods
  "text/csv",
];

export interface SpreadsheetSheetPreview {
  name: string;
  /** Rows of display strings (numbers/dates already formatted as in Excel). */
  rows: string[][];
  /** Rows in the sheet (may be higher than rows.length if truncated). */
  totalRows: number;
  /** Columns in the sheet (may be higher than the columns returned). */
  totalCols: number;
  truncated: boolean;
}

export interface SpreadsheetPreview {
  sheets: SpreadsheetSheetPreview[];
  /** True when some sheets were left out entirely (more than MAX_SHEETS). */
  sheetsTruncated: boolean;
}

/** Is this file a spreadsheet we know how to preview? Checks mime AND name. */
export const isSpreadsheetFile = (
  mimeType: string | undefined,
  fileNameOrKey: string | undefined,
): boolean => {
  const ext = path.extname(fileNameOrKey ?? "").toLowerCase();
  if (SPREADSHEET_EXTENSIONS.includes(ext)) return true;
  const mime = (mimeType ?? "").toLowerCase();
  return SPREADSHEET_MIME_HINTS.some((hint) => mime.includes(hint));
};

const clip = (value: unknown): string => {
  const s = value === null || value === undefined ? "" : String(value);
  return s.length > MAX_CELL_CHARS ? `${s.slice(0, MAX_CELL_CHARS)}…` : s;
};

export async function buildSpreadsheetPreview(
  fileBuffer: Buffer,
  /** Original file name or storage key — used to spot CSV by extension. */
  fileNameOrKey?: string,
): Promise<SpreadsheetPreview> {
  const XLSX = await import("xlsx");

  const readOpts = {
    sheetRows: PARSE_ROW_LIMIT,
    // Keep the formatted text (cell.w) so dates/currency look like Excel.
    cellText: true,
    cellDates: false,
  };
  const isCsv = path.extname(fileNameOrKey ?? "").toLowerCase() === ".csv";
  // CSV is plain text: decode it as UTF-8 ourselves. Handing SheetJS a Buffer
  // makes it guess the code page, which garbles non-ASCII names.
  const workbook = isCsv
    ? XLSX.read(fileBuffer.toString("utf-8").replace(/^\uFEFF/, ""), {
        ...readOpts,
        type: "string",
      })
    : XLSX.read(fileBuffer, { ...readOpts, type: "buffer" });

  // Skip sheets the author hid — they are hidden for a reason.
  const hidden = new Set<string>();
  const meta = workbook.Workbook?.Sheets ?? [];
  meta.forEach((s, i) => {
    if (s.Hidden && workbook.SheetNames[i]) hidden.add(workbook.SheetNames[i]);
  });
  const visibleNames = workbook.SheetNames.filter((n) => !hidden.has(n));
  const names = visibleNames.length ? visibleNames : workbook.SheetNames;

  const sheets: SpreadsheetSheetPreview[] = [];

  for (const name of names.slice(0, MAX_SHEETS)) {
    const sheet = workbook.Sheets[name];
    if (!sheet) continue;

    // Don't trust the declared range (!ref): a sheet "formatted" down to the
    // last row/column declares millions of cells. Shrink it to cells that
    // actually exist (same approach as extractTextContent).
    let maxR = -1;
    let maxC = -1;
    for (const key of Object.keys(sheet)) {
      if (key.charCodeAt(0) === 33 /* "!" */) continue;
      const { r, c } = XLSX.utils.decode_cell(key);
      if (r > maxR) maxR = r;
      if (c > maxC) maxC = c;
    }

    if (maxR < 0) {
      sheets.push({
        name,
        rows: [],
        totalRows: 0,
        totalCols: 0,
        truncated: false,
      });
      continue;
    }

    const totalRows = maxR + 1;
    const totalCols = maxC + 1;
    const rowCount = Math.min(totalRows, MAX_ROWS);
    const colCount = Math.min(totalCols, MAX_COLS);

    const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
      header: 1,
      raw: false, // use the formatted text
      defval: "",
      blankrows: true,
      range: { s: { r: 0, c: 0 }, e: { r: rowCount - 1, c: colCount - 1 } },
    });

    const rows: string[][] = [];
    for (let r = 0; r < rowCount; r++) {
      const src = (matrix[r] ?? []) as unknown[];
      const row: string[] = [];
      for (let c = 0; c < colCount; c++) row.push(clip(src[c]));
      rows.push(row);
    }

    // Trailing fully-empty rows are noise (formatting that was never filled).
    while (rows.length && rows[rows.length - 1].every((cell) => cell === "")) {
      rows.pop();
    }

    sheets.push({
      name,
      rows,
      totalRows,
      totalCols,
      truncated: totalRows > rowCount || totalCols > colCount,
    });
  }

  return { sheets, sheetsTruncated: names.length > MAX_SHEETS };
}