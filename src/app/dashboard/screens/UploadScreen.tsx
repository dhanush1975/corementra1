import { useMemo, useState } from "react";
import { readFirstSheet } from "../xlsx";
import { blankRecord } from "../forms";
import { findSimilar, normEmail, normName, samePerson } from "../people";
import { TypeBadge } from "../PersonAutocomplete";
import { DBtn, DCard, DInput, DSelect, Field } from "../ui";
import { uid } from "../data";
import { client } from "../client";
import type { Db, IncomeData, Prospect, UploadBatch } from "../types";

// Upload: turn a spreadsheet of contacts (Excel or CSV) into Pipeline
// prospects. Only first / middle / last name, email and phone are taken.
// Nothing is saved until the preview is checked and "Add" is clicked, and
// existing records are never changed.

type ColKey = "first" | "middle" | "last" | "full" | "email" | "phone";
const COLS: { key: ColKey; label: string; match: RegExp }[] = [
  { key: "first", label: "First name", match: /^(first|given|fname|first[\s_-]*name|given[\s_-]*name)$/ },
  { key: "middle", label: "Middle name", match: /^(middle|mname|middle[\s_-]*name|middle[\s_-]*initial)$/ },
  { key: "last", label: "Last name", match: /^(last|surname|family|lname|last[\s_-]*name|family[\s_-]*name)$/ },
  { key: "full", label: "Full name (if no first/last)", match: /^(name|full[\s_-]*name|contact[\s_-]*name|client[\s_-]*name)$/ },
  { key: "email", label: "Email", match: /^(e[\s_-]*mail|email[\s_-]*address|mail)$/ },
  { key: "phone", label: "Phone", match: /^(phone|mobile|cell|tel|telephone|phone[\s_-]*(number|no\.?)|mobile[\s_-]*(number|no\.?)|cell[\s_-]*phone|contact[\s_-]*(number|no\.?))$/ },
];

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ROWS = 2000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type Status = "new" | "exists" | "similar" | "repeat" | "invalid";
export interface Row {
  line: number; name: string; email: string; phone: string; status: Status; match?: Prospect; note?: string;
  // From the extra columns chosen with "+ Add column".
  more?: { address?: string; birthday?: string; need?: string; notes: string[] };
}

// An extra spreadsheet column and what it's saved as.
export type ExtraAs = "note" | "address" | "birthday" | "need";
export interface Extra { col: number; as: ExtraAs }
export const EXTRA_AS: { key: ExtraAs; label: string }[] = [
  { key: "note", label: "Note (\"Column: value\")" },
  { key: "address", label: "Address" },
  { key: "birthday", label: "Birthday" },
  { key: "need", label: "Financial need" },
];

// A date from a spreadsheet: an Excel day number (e.g. 45210) or text such
// as 3/14/1985 or 1985-03-14. Returns YYYY-MM-DD, or "" if it isn't a date.
export function toDate(v: string): string {
  const s = v.trim();
  if (!s) return "";
  let d: Date | null = null;
  // Only a real calendar date (no 99/99 rolling over into another date).
  const ymd = (y: number, m: number, day: number) => {
    const x = new Date(Date.UTC(y, m - 1, day));
    return x.getUTCFullYear() === y && x.getUTCMonth() === m - 1 && x.getUTCDate() === day ? x : null;
  };
  if (/^\d{4,5}(\.\d+)?$/.test(s)) {
    const n = Math.floor(Number(s));
    if (n > 0 && n < 80000) d = new Date(Date.UTC(1899, 11, 30) + n * 86400000);
  } else if (/^\d{4}-\d{1,2}-\d{1,2}/.test(s)) {
    const [y, m, dd] = s.split(/[-T ]/).map(Number);
    d = ymd(y, m, dd);
  } else {
    const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(s);
    if (m) {
      const y = Number(m[3].length === 2 ? (Number(m[3]) > 30 ? "19" : "20") + m[3] : m[3]);
      d = ymd(y, Number(m[1]), Number(m[2]));
    }
  }
  if (!d || isNaN(d.getTime()) || d.getUTCFullYear() < 1900 || d.getUTCFullYear() > 2100) return "";
  return d.toISOString().slice(0, 10);
}

// Plain text only (no control characters, single spaces).
const plain = (s: string, max: number) => s.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
// Names also lose a leading = + - @, which no real name has (and which
// spreadsheets treat as a formula). Phones keep their "+".
const clean = (s: string, max: number) => plain(s.replace(/^[\s=+\-@]+/, ""), max);

// A small CSV reader: quoted fields, commas and new lines inside quotes.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(f => f.trim()));
}

export function guessColumns(header: string[]): Record<ColKey, number> {
  const out = {} as Record<ColKey, number>;
  const norm = header.map(h => String(h || "").trim().toLowerCase().replace(/[*:]/g, "").trim());
  const taken = new Set<number>();
  for (const c of COLS) {
    // The first matching column that no earlier field has taken.
    const i = norm.findIndex((h, j) => !taken.has(j) && c.match.test(h));
    out[c.key] = i;
    if (i >= 0) taken.add(i);
  }
  return out;
}

// Each spreadsheet row turned into a person and checked against your
// records and against the rows above it.
export function buildRows(sheet: string[][], cols: Record<ColKey, number>, prospects: Prospect[], extras: Extra[] = []): Row[] {
  const at = (r: string[], k: ColKey) => (cols[k] >= 0 ? String(r[cols[k]] ?? "") : "");
  const header = sheet[0] ?? [];
  const extraOf = (r: string[]): Row["more"] => {
    if (!extras.length) return undefined;
    const more: NonNullable<Row["more"]> = { notes: [] };
    for (const x of extras) {
      if (x.col < 0) continue;
      const v = plain(String(r[x.col] ?? ""), 300);
      if (!v) continue;
      if (x.as === "address") more.address = [more.address, v].filter(Boolean).join(", ");
      else if (x.as === "need") more.need = v;
      else if (x.as === "birthday") { const d = toDate(v); if (d) more.birthday = d; else more.notes.push(`Birthday (not a date): ${v}`); }
      else more.notes.push(`${plain(String(header[x.col] ?? ""), 60) || `Column ${x.col + 1}`}: ${v}`);
    }
    return more;
  };
  const seen: { name: string; email: string; phone: string }[] = [];
  return sheet.slice(1).map((r, i) => ({ r, i })).filter(({ r }) => (r ?? []).some(c => String(c ?? "").trim())).map(({ r, i }) => {
    const parts = [at(r, "first"), at(r, "middle"), at(r, "last")].map(x => clean(x, 40)).filter(Boolean);
    const name = clean(parts.length ? parts.join(" ") : at(r, "full"), 80);
    const rawEmail = normEmail(plain(at(r, "email"), 254));
    const email = EMAIL_RE.test(rawEmail) ? rawEmail : "";
    const phone = plain(at(r, "phone"), 25);
    const base = { line: i + 2, name, email, phone, more: extraOf(r) };
    if (!name) return { ...base, status: "invalid" as const, note: "No name" };
    const note = rawEmail && !email ? "Email not valid — left blank" : undefined;
    const exact = email ? prospects.find(p => samePerson(p, { name, email })) : undefined;
    if (exact) return { ...base, status: "exists" as const, match: exact, note };
    const repeat = seen.some(s => normName(s.name) === normName(name) && (s.email === email || (!!phone && s.phone === phone)));
    seen.push({ name, email, phone });
    if (repeat) return { ...base, status: "repeat" as const, note };
    const similar = findSimilar(prospects, { name, phone });
    if (similar.length) return { ...base, status: "similar" as const, match: similar[0], note };
    return { ...base, status: "new" as const, note };
  });
}

export function UploadScreen({ db, commit, income }: { db: Db; commit: (db: Db, msg?: string) => void; income: IncomeData }) {
  const [fileName, setFileName] = useState("");
  const [sheet, setSheet] = useState<string[][] | null>(null);
  const [cols, setCols] = useState<Record<ColKey, number> | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  // Where this list came from, shown on each person's Pipeline card.
  const [description, setDescription] = useState("");
  // Extra columns to keep, added with "+ Add column".
  const [extras, setExtras] = useState<Extra[]>([]);
  // Rows ticked to add. "Possible match" rows start unticked.
  const [picked, setPicked] = useState<Record<number, boolean>>({});
  const [done, setDone] = useState<number | null>(null);

  const reset = () => { setSheet(null); setCols(null); setFileName(""); setPicked({}); setError(""); setExtras([]); };

  const readFile = async (file: File) => {
    reset();
    setDone(null);
    if (file.size > MAX_BYTES) { setError("That file is over 5 MB. Split it into smaller files."); return; }
    const isCsv = /\.csv$/i.test(file.name) || file.type === "text/csv";
    const isXlsx = /\.xlsx$/i.test(file.name);
    if (!isCsv && !isXlsx) { setError("Please upload an Excel file (.xlsx) or a CSV. For an older .xls file, open it in Excel and save as .xlsx first."); return; }
    setLoading(true);
    try {
      const rows: string[][] = isCsv
        ? parseCsv(await file.text())
        : readFirstSheet(new Uint8Array(await file.arrayBuffer()));
      if (rows.length < 2) { setError("No rows found. The first row should be the column titles, with one person per row below it."); return; }
      if (rows.length - 1 > MAX_ROWS) { setError(`That's ${rows.length - 1} rows; up to ${MAX_ROWS} at a time, please split the file.`); return; }
      setFileName(file.name);
      setSheet(rows);
      setCols(guessColumns(rows[0]));
    } catch (err) {
      console.error("Couldn't read file:", err);
      setError("That file couldn't be read. Make sure it's a real .xlsx or .csv file and not password protected.");
    } finally {
      setLoading(false);
    }
  };

  // Each row turned into a person and checked against your records and
  // against the rows above it.
  const rows: Row[] = useMemo(() => (sheet && cols ? buildRows(sheet, cols, db.prospects, extras) : []), [sheet, cols, db.prospects, extras]);

  const isPicked = (r: Row) => picked[r.line] ?? r.status === "new";
  const toAdd = rows.filter(r => (r.status === "new" || r.status === "similar") && isPicked(r));
  const counts = rows.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {} as Record<Status, number>);

  const add = () => {
    if (!toAdd.length) return;
    if (!window.confirm(`Add ${toAdd.length} ${toAdd.length === 1 ? "person" : "people"} to the Pipeline?`)) return;
    const today = new Date().toISOString().slice(0, 10);
    const batch: UploadBatch = {
      id: uid() + uid(),
      fileName,
      description: plain(description, 200),
      count: toAdd.length,
      uploadedAt: new Date().toISOString(),
    };
    const people: Prospect[] = toAdd.map(r => ({
      ...blankRecord("prospects"),
      name: r.name,
      email: r.email,
      phone: r.phone,
      source: "Uploaded list",
      sourceDetail: plain(description, 200),
      agent: "",
      stage: "NEW",
      uploadId: batch.id,
      lastContact: today,
      address: r.more?.address || "",
      birthday: r.more?.birthday || "",
      ...(r.more?.need ? { need: r.more.need } : {}),
      notes: [`Added from ${fileName} on ${today}${plain(description, 200) ? ` — ${plain(description, 200)}` : ""}.`, ...(r.more?.notes ?? [])].join("\n"),
    }));
    commit({ ...db, prospects: [...people, ...db.prospects], uploads: [batch, ...db.uploads] }, `Added ${people.length} ${people.length === 1 ? "prospect" : "prospects"} from ${fileName}`);
    setDone(people.length);
    reset();
  };

  const colOptions = sheet ? sheet[0].map((h, i) => ({ i, label: String(h || "").trim() || `Column ${i + 1}` })) : [];
  // Each spreadsheet column can be used once: which field uses which column.
  const usedBy = new Map<number, string>();
  if (cols) for (const c of COLS) if (cols[c.key] >= 0) usedBy.set(cols[c.key], c.label.replace(/ \(.*\)$/, ""));
  extras.forEach((x, i) => { if (x.col >= 0 && !usedBy.has(x.col)) usedBy.set(x.col, `extra column ${i + 1}`); });
  // The options for one dropdown: columns used by another field are greyed out.
  const optionsFor = (current: number) =>
    colOptions.map(o => {
      const taken = o.i !== current && usedBy.has(o.i);
      return <option key={o.i} value={o.i} disabled={taken}>{o.label}{taken ? ` (used for ${usedBy.get(o.i)})` : ""}</option>;
    });
  const STATUS: Record<Status, { label: string; cls: string }> = {
    new: { label: "New", cls: "bg-[#e7f4ec] text-[#14683f]" },
    exists: { label: "Already in your records — skipped", cls: "bg-[#f2f4f7] text-[#475467]" },
    similar: { label: "Possible match", cls: "bg-[#fdf3e7] text-[#8a5a1a]" },
    repeat: { label: "Repeated in this file — skipped", cls: "bg-[#f2f4f7] text-[#475467]" },
    invalid: { label: "Missing a name — skipped", cls: "bg-[#faeceb] text-[#a4372f]" },
  };

  return (
    <div className="flex flex-col gap-4 max-w-[1100px]">
      <div>
        <div className="text-xs uppercase tracking-wider text-[#98a2b3]">Sales</div>
        <h2 className="text-2xl font-black mt-0.5">Upload</h2>
        <p className="text-sm text-[#667085] mt-1">
          Add prospects to the Pipeline from a spreadsheet. Only first, middle and last name, email and phone are taken.
        </p>
      </div>

      {done !== null && (
        <div className="rounded-xl bg-[#e7f4ec] border border-[#cfe5d6] px-4 py-3 text-sm text-[#14683f]">
          Added {done} {done === 1 ? "prospect" : "prospects"} to the Pipeline at stage New.
        </div>
      )}

      <DCard className="p-5">
        <div className="flex items-center gap-4 flex-wrap">
          <label className={`inline-flex items-center justify-center rounded-full text-[13px] font-semibold px-5 py-2.5 bg-[#0a0a0a] text-white hover:bg-[#333] cursor-pointer ${loading ? "opacity-40 pointer-events-none" : ""}`}>
            {loading ? "Reading…" : sheet ? "Choose a different file" : "Choose Excel or CSV file"}
            <input
              type="file"
              accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
              className="hidden"
              onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) readFile(f); }}
            />
          </label>
          {fileName && <span className="text-sm text-[#475467]">{fileName} · {rows.length} rows</span>}
        </div>
        <p className="text-xs text-[#98a2b3] mt-3">
          First row = column titles (e.g. First Name, Middle Name, Last Name, Email, Phone), one person per row below. Up to {MAX_ROWS} rows, 5 MB.
          The file is read in your browser; only the people you add are saved.
        </p>
        {error && <p className="text-sm text-[#a4372f] mt-3">{error}</p>}
      </DCard>

      {sheet && cols && (
        <>
          <DCard className="p-5">
            <h4 className="text-base font-bold mb-1">Columns</h4>
            <p className="text-xs text-[#98a2b3] mb-4">Matched from your column titles — change any that are wrong.</p>
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
              {COLS.map(c => (
                <Field key={c.key} label={c.label}>
                  <DSelect value={cols[c.key]} onChange={e => setCols({ ...cols, [c.key]: Number(e.target.value) })}>
                    <option value={-1}>— none —</option>
                    {optionsFor(cols[c.key])}
                  </DSelect>
                </Field>
              ))}
            </div>

            {/* Extra columns: kept as a note, address, birthday or need. */}
            <div className="mt-4 flex flex-col gap-2">
              {extras.map((x, i) => (
                <div key={i} className="flex items-end gap-2 flex-wrap">
                  <Field label={`Extra column ${i + 1}`}>
                    <DSelect value={x.col} onChange={e => setExtras(l => l.map((y, j) => (j === i ? { ...y, col: Number(e.target.value) } : y)))} className="min-w-[200px]">
                      <option value={-1}>Choose a column…</option>
                      {optionsFor(x.col)}
                    </DSelect>
                  </Field>
                  <Field label="Save as">
                    <DSelect value={x.as} onChange={e => setExtras(l => l.map((y, j) => (j === i ? { ...y, as: e.target.value as ExtraAs } : y)))} className="min-w-[200px]">
                      {EXTRA_AS.map(a => <option key={a.key} value={a.key}>{a.label}</option>)}
                    </DSelect>
                  </Field>
                  <button
                    type="button"
                    onClick={() => setExtras(l => l.filter((_, j) => j !== i))}
                    className="h-10 w-10 rounded-full bg-[#f2f4f7] text-[#475467] hover:bg-[#e5e5e5] text-sm"
                    aria-label="Remove this column"
                  >✕</button>
                </div>
              ))}
              <div>
                <DBtn
                  variant="secondary"
                  onClick={() => {
                    // Suggest the first column not already used.
                    const used = new Set([...Object.values(cols), ...extras.map(x => x.col)]);
                    const next = colOptions.find(o => !used.has(o.i))?.i ?? -1;
                    setExtras(l => [...l, { col: next, as: "note" }]);
                  }}
                >+ Add column</DBtn>
                <span className="text-xs text-[#98a2b3] ml-3">Keep another column from your sheet, as a note, address, birthday or need.</span>
              </div>
            </div>
            <div className="mt-4 max-w-[560px]">
              <Field label="Description — where this list is from (shown on each person's Pipeline card)">
                <DInput
                  value={description}
                  maxLength={200}
                  onChange={e => setDescription(e.target.value)}
                  placeholder="e.g. Phoenix Diwali 2026 sign-up sheet"
                />
              </Field>
            </div>
          </DCard>

          <DCard className="p-5">
            <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
              <div className="flex items-center gap-2 flex-wrap text-[12px]">
                {(Object.keys(STATUS) as Status[]).filter(s => counts[s]).map(s => (
                  <span key={s} className={`px-2.5 py-1 rounded-full font-semibold ${STATUS[s].cls}`}>{counts[s]} {STATUS[s].label.split(" — ")[0].toLowerCase()}</span>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <DBtn variant="secondary" onClick={reset}>Cancel</DBtn>
                <DBtn onClick={add} disabled={!toAdd.length}>Add {toAdd.length} to Pipeline</DBtn>
              </div>
            </div>
            {counts.similar > 0 && (
              <p className="text-xs text-[#8a5a1a] mb-3">
                "Possible match" means someone with the same name or phone is already in your records. They're not added unless you tick them.
              </p>
            )}
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-[11px] uppercase tracking-wide text-[#98a2b3] border-b border-[#eef0f3] text-left">
                    <th className="py-2 pr-3 font-medium">Add</th>
                    <th className="py-2 pr-3 font-medium">Row</th>
                    <th className="py-2 pr-3 font-medium">Name</th>
                    <th className="py-2 pr-3 font-medium">Email</th>
                    <th className="py-2 pr-3 font-medium">Phone</th>
                    <th className="py-2 pr-3 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(r => {
                    const can = r.status === "new" || r.status === "similar";
                    return (
                      <tr key={r.line} className="border-b border-[#f4f5f7] align-top">
                        <td className="py-2 pr-3">
                          <input type="checkbox" disabled={!can} checked={can && isPicked(r)} onChange={e => setPicked(p => ({ ...p, [r.line]: e.target.checked }))} />
                        </td>
                        <td className="py-2 pr-3 text-[#98a2b3]">{r.line}</td>
                        <td className="py-2 pr-3 font-medium">{r.name || "—"}</td>
                        <td className="py-2 pr-3">{r.email || "—"}</td>
                        <td className="py-2 pr-3 whitespace-nowrap">{r.phone || "—"}</td>
                        <td className="py-2 pr-3">
                          <span className={`inline-block text-[11px] font-semibold px-2 py-0.5 rounded-full ${STATUS[r.status].cls}`}>{STATUS[r.status].label}</span>
                          {r.match && (
                            <span className="flex items-center gap-1.5 mt-1 text-[11px] text-[#667085]">
                              <TypeBadge person={r.match} /> {r.match.name}{r.match.phone ? " · " + r.match.phone : ""}
                            </span>
                          )}
                          {r.note && <span className="block text-[11px] text-[#a4372f] mt-1">{r.note}</span>}
                          {r.more && (r.more.address || r.more.birthday || r.more.need || r.more.notes.length > 0) && (
                            <span className="block text-[11px] text-[#667085] mt-1">
                              {[r.more.address && `Address: ${r.more.address}`, r.more.birthday && `Birthday: ${r.more.birthday}`, r.more.need && `Need: ${r.more.need}`, ...r.more.notes].filter(Boolean).join(" · ")}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </DCard>
        </>
      )}
      <UploadHistory db={db} commit={commit} income={income} />
    </div>
  );
}

// ---- History ------------------------------------------------------------

// Past uploads, newest first, with "Remove these people" to undo one made
// by mistake. Only people nobody has worked on yet are removed: anyone
// edited since the upload, moved past New, made a client, registered for
// an event, or with a follow-up, sale, purchase, feedback, booth analysis
// or questionnaire is kept — and listed, so you can decide about them.
function UploadHistory({ db, commit, income }: { db: Db; commit: (db: Db, msg?: string) => void; income: IncomeData }) {
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  if (!db.uploads.length) return null;

  const worked = (p: Prospect, b?: UploadBatch) => {
    const why: string[] = [];
    // Changed since the upload (notes edited, merged with someone, …):
    // the database's own last-changed time, with a minute's grace for
    // the upload itself.
    const updatedAt = (p as Prospect & { updatedAt?: string }).updatedAt;
    if (b && updatedAt && Date.parse(updatedAt) - Date.parse(b.uploadedAt) > 60_000) why.push("edited since the upload");
    if (p.stage !== "NEW") why.push("stage moved");
    if (p.clientType) why.push("is a client");
    if (p.eventId || p.eventIds?.length) why.push("registered for an event");
    if (db.followUps.some(f => f.prospectId === p.id)) why.push("has follow-ups");
    if (income.sales.some(x => x.clientId === p.id) || db.purchases.some(x => x.clientId === p.id) || db.feedback.some(x => x.clientId === p.id)) why.push("has sales or feedback");
    return why;
  };

  const remove = async (b: UploadBatch) => {
    setBusy(b.id);
    try {
      const people = db.prospects.filter(p => p.uploadId === b.id);
      // Booth analyses and questionnaires aren't in db: look them up.
      const ids = new Set(people.map(p => p.id));
      // Every page, so nobody with an analysis or questionnaire is missed.
      const all = async (list: (t?: string | null) => Promise<{ data: any[]; nextToken?: string | null; errors?: unknown[] | null }>, key: string) => {
        const out = new Set<string>();
        let token: string | null | undefined;
        do {
          const res = await list(token);
          if (res.errors?.length) throw new Error("lookup failed");
          for (const row of res.data ?? []) if (row?.[key] && ids.has(row[key])) out.add(row[key]);
          token = res.nextToken;
        } while (token);
        return out;
      };
      // Fresh last-changed times from the database, so an edit made in this
      // session (not yet reloaded) still counts as "worked on".
      const freshUpdated = new Map<string, string>();
      {
        let token: string | null | undefined;
        do {
          const res = await client.models.Prospect.list({ limit: 1000, nextToken: token, filter: { uploadId: { eq: b.id } }, selectionSet: ["id", "updatedAt"] });
          if (res.errors?.length) throw new Error("lookup failed");
          for (const row of res.data ?? []) if (row.updatedAt) freshUpdated.set(row.id, row.updatedAt);
          token = res.nextToken;
        } while (token);
      }
      const latest = (p: Prospect) => ({ ...p, updatedAt: freshUpdated.get(p.id) ?? (p as Prospect & { updatedAt?: string }).updatedAt });
      const [hasEntry, hasApp] = await Promise.all([
        all(t => client.models.BoothEntry.list({ limit: 1000, nextToken: t, selectionSet: ["prospectId"] }) as any, "prospectId"),
        all(t => client.models.Application.list({ limit: 1000, nextToken: t, selectionSet: ["clientId"] }) as any, "clientId"),
      ]);
      const keep = people.filter(p => worked(latest(p), b).length || hasEntry.has(p.id) || hasApp.has(p.id));
      const drop = people.filter(p => !keep.includes(p));
      if (!drop.length) { window.alert("Everyone from this upload has been worked on since, so nobody was removed."); return; }
      const msg = `Remove ${drop.length} ${drop.length === 1 ? "person" : "people"} added from ${b.fileName}?` +
        (keep.length ? `\n\n${keep.length} will be kept because they've been worked on since: ${keep.slice(0, 8).map(p => p.name).join(", ")}${keep.length > 8 ? "…" : ""}.` : "");
      if (!window.confirm(msg)) return;
      const dropIds = new Set(drop.map(p => p.id));
      commit(
        {
          ...db,
          prospects: db.prospects.filter(p => !dropIds.has(p.id)),
          uploads: db.uploads.map(u => (u.id === b.id ? { ...u, removedAt: new Date().toISOString() } : u)),
        },
        `Removed ${drop.length} ${drop.length === 1 ? "person" : "people"} from ${b.fileName}`,
      );
    } catch (err) {
      console.error("Undo upload failed:", err);
      window.alert("Couldn't check this upload's people. Nothing was removed — please try again.");
    } finally {
      setBusy(null);
    }
  };

  const fmt = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

  return (
    <DCard className="p-5">
      <h4 className="text-base font-bold">Upload history</h4>
      <p className="text-xs text-[#98a2b3] mt-1 mb-4">Uploaded by mistake? Remove that upload's people in one go. Anyone you've worked on since is kept.</p>
      <div className="flex flex-col gap-2">
        {db.uploads.slice().sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt)).map(b => {
          const people = db.prospects.filter(p => p.uploadId === b.id);
          return (
            <div key={b.id} className="rounded-xl border border-[#eef0f3] bg-[#fafbfc] px-4 py-3">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <div className="text-sm font-semibold truncate">{b.fileName}</div>
                  <div className="text-xs text-[#667085]">
                    {fmt(b.uploadedAt)} · added {b.count} · {people.length} still in your records
                    {b.description ? ` · ${b.description}` : ""}
                    {b.removedAt ? ` · removed ${fmt(b.removedAt)}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {people.length > 0 && <DBtn variant="ghost" onClick={() => setOpen(o => (o === b.id ? null : b.id))}>{open === b.id ? "Hide people" : "View people"}</DBtn>}
                  {people.length > 0 && <DBtn variant="danger" onClick={() => remove(b)} disabled={busy !== null}>{busy === b.id ? "Checking…" : "Remove these people"}</DBtn>}
                </div>
              </div>
              {open === b.id && (
                <div className="mt-3 flex flex-col gap-1">
                  {people.map(p => {
                    const why = worked(p, b);
                    return (
                      <div key={p.id} className="flex items-center gap-2 text-[13px] bg-white rounded-lg px-3 py-1.5">
                        <TypeBadge person={p} />
                        <span className="flex-1 min-w-0 truncate">{p.name}<span className="text-[#98a2b3]"> · {[p.email, p.phone].filter(Boolean).join(" · ")}</span></span>
                        {why.length > 0 && <span className="text-[11px] text-[#8a5a1a] shrink-0">kept: {why.join(", ")}</span>}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </DCard>
  );
}
