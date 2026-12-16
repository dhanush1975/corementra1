import { strFromU8, unzipSync } from "fflate";

// Reads the first sheet of an .xlsx file into rows of text, in the page.
// An .xlsx is a zip of XML files; this unzips only the few it needs,
// synchronously (no web workers, which the site's security policy would
// block), with a size cap so a booby-trapped file can't use up memory.

const MAX_UNZIPPED = 40 * 1024 * 1024;
const MAX_ROWS = 5000;
const NEEDED = /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/;

export class XlsxError extends Error {}

const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    const k = e.toLowerCase();
    if (k === "amp") return "&";
    if (k === "lt") return "<";
    if (k === "gt") return ">";
    if (k === "quot") return '"';
    if (k === "apos") return "'";
    const n = k.startsWith("#x") ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
  });

// Tags may carry a namespace prefix (e.g. <x:row>) in some exporters.
const T = "(?:[\\w.-]+:)?";
const attr = (attrs: string, name: string) => {
  const m = new RegExp(`(?:^|\\s)${T}${name}\\s*=\\s*"([^"]*)"`).exec(attrs);
  return m ? decode(m[1]) : "";
};
// All <t> text inside a fragment (a shared string or inline string can be
// split into formatted runs), leaving out phonetic hints (<rPh>).
const textOf = (xml: string) =>
  xml
    .replace(new RegExp(`<${T}rPh\\b[\\s\\S]*?</${T}rPh>`, "g"), "")
    .match(new RegExp(`<${T}t(?:\\s[^>]*)?>[\\s\\S]*?</${T}t>`, "g"))
    ?.map(t => decode(t.replace(/^<[^>]*>/, "").replace(/<[^>]*>$/, "")))
    .join("") ?? "";

// "B12" -> column 1 (A = 0).
const colIndex = (ref: string) => {
  const letters = /^[A-Z]+/i.exec(ref)?.[0].toUpperCase() ?? "";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};

export function readFirstSheet(data: Uint8Array): string[][] {
  if (data[0] !== 0x50 || data[1] !== 0x4b) throw new XlsxError("Not an .xlsx file");
  let total = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(data, {
      filter: f => {
        if (!NEEDED.test(f.name)) return false;
        total += f.originalSize;
        if (f.originalSize > MAX_UNZIPPED || total > MAX_UNZIPPED) throw new XlsxError("File too large once unzipped");
        return true;
      },
    });
  } catch (err) {
    if (err instanceof XlsxError) throw err;
    throw new XlsxError("The file couldn't be unzipped");
  }
  const text = (name: string) => (files[name] ? strFromU8(files[name]) : "");

  // The first sheet in the workbook, through its relationship id.
  const workbook = text("xl/workbook.xml");
  const sheetTag = new RegExp(`<${T}sheet\\s([^>]*)/?>`).exec(workbook);
  if (!sheetTag) throw new XlsxError("No sheets found");
  const rid = attr(sheetTag[1], "id");
  const rels = text("xl/_rels/workbook.xml.rels");
  let target = "";
  for (const m of rels.matchAll(new RegExp(`<${T}Relationship\\s([^>]*)/?>`, "g"))) {
    if (attr(m[1], "Id") === rid) target = attr(m[1], "Target");
  }
  const path = target.startsWith("/") ? target.slice(1) : "xl/" + target.replace(/^\.\//, "");
  const sheet = text(path) || text("xl/worksheets/sheet1.xml");
  if (!sheet) throw new XlsxError("The first sheet couldn't be found");

  const shared = [...text("xl/sharedStrings.xml").matchAll(new RegExp(`<${T}si\\b[^>]*?(?:/>|>([\\s\\S]*?)</${T}si>)`, "g"))]
    .map(m => textOf(m[1] ?? ""));

  const rows: string[][] = [];
  let nextRow = 0;
  for (const rm of sheet.matchAll(new RegExp(`<${T}row\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${T}row>)`, "g"))) {
    const rNum = parseInt(attr(rm[1], "r"), 10);
    const ri = Number.isFinite(rNum) && rNum > 0 ? rNum - 1 : nextRow;
    nextRow = ri + 1;
    if (ri >= MAX_ROWS) break;
    const cells: string[] = [];
    let nextCol = 0;
    for (const cm of (rm[2] ?? "").matchAll(new RegExp(`<${T}c\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${T}c>)`, "g"))) {
      const ref = attr(cm[1], "r");
      const ci = ref ? colIndex(ref) : nextCol;
      nextCol = ci + 1;
      if (ci < 0 || ci > 200) continue;
      const type = attr(cm[1], "t");
      const inner = cm[2] ?? "";
      const v = new RegExp(`<${T}v>([\\s\\S]*?)</${T}v>`).exec(inner)?.[1];
      let value = "";
      if (type === "s") value = shared[parseInt(v ?? "", 10)] ?? "";
      else if (type === "inlineStr") value = textOf(inner);
      else if (type === "b") value = v === "1" ? "TRUE" : "FALSE";
      else if (v != null) {
        value = decode(v);
        // A long number such as a phone can be stored as 1.4805550101E10.
        if (!type && /^-?\d+(\.\d+)?E\+?\d+$/i.test(value)) {
          const n = Number(value);
          if (Number.isSafeInteger(n)) value = String(n);
        }
      }
      cells[ci] = value;
    }
    rows[ri] = Array.from(cells, c => c ?? "");
  }
  return Array.from(rows, r => r ?? []);
}
