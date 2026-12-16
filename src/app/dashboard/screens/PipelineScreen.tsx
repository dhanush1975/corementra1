import { Clock, Mail, MapPin, TrendingUp } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { dayDiff, initials, isFresh, shortDate, STAGES, STAGE_TITLES, uid } from "../data";
import { blankRecord } from "../forms";
import { DateTimePicker } from "../DateTimePicker";
import { RecordModal } from "../RecordModal";
import { RecordTable, TagPill, type ColumnDef } from "../RecordTable";
import { BoardCardHeader, BoardHint, BoardToggle, CardRow, KanbanBoard, type BoardColumn } from "../Board";
import { DBtn, DInput, DSelect } from "../ui";
import { PersonPanel } from "../PersonPanel";
import { DuplicatesModal, mergeEverywhere, useDuplicateCount } from "../DuplicatesModal";
import { duplicateMessage, findDuplicate, mergePerson, normalizeForSave, personMatches } from "../people";
import type { Db, FollowUp, IncomeData, Prospect, Stage } from "../types";

const FOLLOWUP_TYPES: FollowUp["type"][] = ["Call", "Email", "Appointment", "Task"];

const DOTS: Record<Stage, string> = {
  NEW: "#3f7fe0",
  CALLED: "#0e9fb5",
  CONTACTED: "#8b5cf0",
  APPOINTMENT: "#e8a33d",
  "IN PROCESS": "#2f8f68",
  CONVERTED: "#14683f",
  "NOT INTERESTED": "#b4443a",
};

// Order of the cards in every column (and the table's starting order).
// Someone added in this session has no createdAt yet: they count as newest.
const added = (p: Prospect) => p.createdAt || "9999";
type SortKey = "newest" | "oldest" | "az" | "za" | "contact";
const SORTS: Record<SortKey, { label: string; cmp: (a: Prospect, b: Prospect) => number }> = {
  newest: { label: "Newest added first", cmp: (a, b) => added(b).localeCompare(added(a)) },
  oldest: { label: "Oldest added first", cmp: (a, b) => added(a).localeCompare(added(b)) },
  az: { label: "Name A–Z", cmp: (a, b) => a.name.localeCompare(b.name) },
  za: { label: "Name Z–A", cmp: (a, b) => b.name.localeCompare(a.name) },
  contact: { label: "Last contacted first", cmp: (a, b) => (b.lastContact || "").localeCompare(a.lastContact || "") },
};

const COLUMNS: BoardColumn<Stage>[] = STAGES.map(s => ({ key: s, label: STAGE_TITLES[s], dot: DOTS[s] }));

// Converting too early (straight from New/Contacted) skips the funnel —
// only offer it once someone's actually worked through to In Process.
const CONVERTIBLE_STAGES: Stage[] = ["IN PROCESS", "CONVERTED"];

export function PipelineScreen({
  db, commit, income, setIncome, onOpenApplication,
}: {
  db: Db;
  commit: (db: Db, msg?: string) => void;
  income: IncomeData;
  setIncome: (next: IncomeData) => void;
  onOpenApplication: (id: string) => void;
}) {
  const [showDupes, setShowDupes] = useState(false);
  const dupeCount = useDuplicateCount(db);
  const [view, setView] = useState<"board" | "table">("board");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("newest");
  const [modal, setModal] = useState<Prospect | null>(null);
  const [selected, setSelected] = useState<Prospect | null>(null);
  const [fuType, setFuType] = useState<Record<string, FollowUp["type"]>>({});
  const [undo, setUndo] = useState<{ id: string; name: string } | null>(null);
  const undoTimer = useRef<number | null>(null);

  const q = query.trim().toLowerCase();
  // Name, phone (any format), email, need, source or agent.
  const visible = db.prospects.filter(p => personMatches(p, q)).sort(SORTS[sort].cmp);

  const columns: ColumnDef<Prospect>[] = [
    { key: "name", label: "Name", render: r => <span className="font-medium">{r.name}</span>, sortValue: r => r.name },
    { key: "stage", label: "Stage", render: r => <TagPill text={STAGE_TITLES[r.stage]} /> },
    { key: "need", label: "Need", render: r => r.need },
    { key: "source", label: "Source", render: r => r.source },
    { key: "agent", label: "Agent", render: r => r.agent },
    { key: "email", label: "Email", render: r => r.email },
    { key: "phone", label: "Phone", render: r => r.phone },
    { key: "lastContact", label: "Last contact", render: r => shortDate(r.lastContact), sortValue: r => r.lastContact },
  ];

  // Stamps/clears completedAt when the stage crosses into/out of a terminal
  // one (Converted or Not Interested), so the board can drop it off after
  // 24h while Table still shows it.
  const isTerminal = (s: Stage) => s === "CONVERTED" || s === "NOT INTERESTED";
  const applyCompletion = (rec: Prospect, prevStage?: Stage): Prospect => {
    const was = prevStage !== undefined && isTerminal(prevStage);
    const is = isTerminal(rec.stage);
    if (is && !was) return { ...rec, completedAt: new Date().toISOString() };
    if (!is && was) return { ...rec, completedAt: undefined };
    return rec;
  };

  const save = (draft: Prospect) => {
    const prev = db.prospects.find(r => r.id === draft.id);
    // One record per person: never save a second copy of someone.
    const dup = findDuplicate(db.prospects, draft);
    if (dup) {
      // An existing record that now matches someone else has its own
      // history to move over — that's what the Duplicates tool does.
      if (prev) {
        if (!window.confirm(`${dup.name} (${dup.email}) is already in your records. Merge this record into it? Its events, booth analyses, questionnaires, follow-ups and sales move over.`)) return;
        setModal(null);
        setSelected(null);
        mergeEverywhere({ db, commit, income, setIncome }, dup, [draft]);
        return;
      }
      if (!window.confirm(duplicateMessage(dup))) return;
      const merged = normalizeForSave(mergePerson(dup, [draft]), dup);
      setModal(null);
      setSelected(s => (s && (s.id === dup.id || s.id === draft.id) ? merged : s));
      commit({ ...db, prospects: db.prospects.filter(p => p.id !== draft.id).map(p => (p.id === dup.id ? merged : p)) }, "Updated " + merged.name);
      return;
    }
    const rec = normalizeForSave(draft, prev);
    const finalRec = applyCompletion(rec, prev?.stage);
    const list = db.prospects.slice();
    const i = list.findIndex(r => r.id === finalRec.id);
    if (i >= 0) list[i] = finalRec; else list.unshift(finalRec);
    setModal(null);
    setSelected(s => (s?.id === finalRec.id ? finalRec : s));
    commit({ ...db, prospects: list }, (i >= 0 ? "Saved " : "Added ") + finalRec.name);
  };
  const del = (rec: Prospect) => {
    if (!window.confirm("Delete this record?")) return;
    setSelected(null);
    commit({ ...db, prospects: db.prospects.filter(r => r.id !== rec.id) }, "Record deleted");
  };
  const moveStage = (rec: Prospect, stage: Stage) => {
    const finalRec = applyCompletion({ ...rec, stage }, rec.stage);
    commit({ ...db, prospects: db.prospects.map(p => (p.id === rec.id ? finalRec : p)) }, rec.name + " → " + STAGE_TITLES[stage]);
  };
  // Only fires once a date/time is actually picked (see the DateTimePicker
  // below) — the prospect then drops off the Pipeline board immediately
  // (see boardRows) since they're now being worked via Follow-Ups instead,
  // with a 5s Undo that deletes the follow-up again to bring them back.
  const addFollowUp = (p: Prospect, dueDate: string, dueTime: string) => {
    const type = fuType[p.id] ?? "Call";
    const fu: FollowUp = { id: uid(), prospectId: p.id, subject: p.name, type, dueDate, dueTime, status: "Open", note: "", agent: p.agent, contactCount: 0 };
    commit({ ...db, followUps: [fu, ...db.followUps] }, p.name + " added to Follow-Ups");
    setSelected(s => (s?.id === p.id ? null : s));
    if (undoTimer.current) window.clearTimeout(undoTimer.current);
    setUndo({ id: fu.id, name: p.name });
    undoTimer.current = window.setTimeout(() => setUndo(null), 5000);
  };
  const undoAddFollowUp = () => {
    if (!undo) return;
    commit({ ...db, followUps: db.followUps.filter(f => f.id !== undo.id) }, "Undid adding " + undo.name + " to Follow-Ups");
    if (undoTimer.current) window.clearTimeout(undoTimer.current);
    setUndo(null);
  };
  // A prospect becomes a client on the same record — no copy.
  const convert = (rec: Prospect, type: "Client" | "Partner" | "Both") => {
    const updated = applyCompletion(
      { ...rec, clientType: type, kind: "Client", since: rec.since || new Date().toISOString().slice(0, 10), stage: "CONVERTED" },
      rec.stage,
    );
    setSelected(null);
    commit({ ...db, prospects: db.prospects.map(p => (p.id === rec.id ? updated : p)) }, rec.name + " converted to " + type.toLowerCase());
  };

  const hasOpenFollowUp = (p: Prospect) => db.followUps.some(f => f.prospectId === p.id && f.status === "Open");
  const boardRows = useMemo(
    // While searching, every match shows — including people normally off
    // the board (open follow-up, or closed more than a day ago).
    () => (q ? visible : visible.filter(p => (!isTerminal(p.stage) || isFresh(p.completedAt)) && !hasOpenFollowUp(p))),
    [visible, db.followUps],
  );
  const closedHiddenCount = q ? 0 : visible.filter(p => isTerminal(p.stage) && !isFresh(p.completedAt)).length;
  const followUpHiddenCount = visible.length - boardRows.length - closedHiddenCount;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <div className="text-xs uppercase tracking-wider text-[#98a2b3]">Sales</div>
          <h2 className="text-2xl font-black mt-0.5">Prospect Pipeline</h2>
          <p className="text-sm text-[#667085] mt-1">New to Converted, on the stages from your workflow.</p>
        </div>
        <div className="flex items-center gap-2">
          <DInput placeholder="Search name or phone…" value={query} onChange={e => setQuery(e.target.value)} className="w-56" />
          {dupeCount > 0 && <DBtn variant="secondary" onClick={() => setShowDupes(true)}>Duplicates ({dupeCount})</DBtn>}
          <DBtn onClick={() => setModal(blankRecord("prospects"))}>+ New prospect</DBtn>
        </div>
      </div>

      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap">
          <BoardToggle view={view} onChange={setView} />
          <label className="flex items-center gap-2 text-[13px] text-[#667085]">
            Sort
            <DSelect value={sort} onChange={e => setSort(e.target.value as SortKey)} className="h-9 w-auto">
              {(Object.keys(SORTS) as SortKey[]).map(k => <option key={k} value={k}>{SORTS[k].label}</option>)}
            </DSelect>
          </label>
        </div>
        {view === "board" && <BoardHint />}
      </div>

      {view === "board" && closedHiddenCount > 0 && (
        <p className="text-xs text-[#98a2b3] -mt-2">
          {closedHiddenCount} closed more than a day ago —{" "}
          <button onClick={() => setView("table")} className="underline hover:text-[#667085]">see them in Table</button>.
        </p>
      )}
      {view === "board" && followUpHiddenCount > 0 && (
        <p className="text-xs text-[#98a2b3] -mt-2">
          {followUpHiddenCount} with an open follow-up {followUpHiddenCount === 1 ? "isn't" : "aren't"} shown here — see them in Follow-Ups or the Calendar, or search their name or phone.
        </p>
      )}

      {view === "table" ? (
        <RecordTable<Prospect> rows={visible} columns={columns} onEdit={setModal} onDelete={del} searchable={false} />
      ) : (
        <KanbanBoard<Prospect, Stage>
          columns={COLUMNS}
          rows={boardRows}
          getColumn={r => r.stage}
          onMove={moveStage}
          onAdd={stage => setModal({ ...blankRecord("prospects"), stage })}
          onOpen={setSelected}
          countNoun="LEAD"
          renderCard={(p, col) => {
            const eventName = db.events.find(e => e.id === p.eventId)?.name;
            const fus = db.followUps.filter(f => f.prospectId === p.id);
            const done = fus.filter(f => f.status === "Completed").length;
            const d = dayDiff(p.lastContact);
            return (
              <>
                <BoardCardHeader
                  avatarText={initials(p.name)}
                  avatarSeed={p.id}
                  dotColor={col.dot}
                  title={p.name}
                  subtitle={d === 0 ? "today" : d < 0 ? Math.abs(d) + "d ago" : "in " + d + "d"}
                  onDelete={() => del(p)}
                />
                {(eventName || p.sourceDetail || p.source) && <CardRow icon={<MapPin size={14} />}>{[eventName, p.sourceDetail, p.source].filter(Boolean).join(" · ")}</CardRow>}
                {p.need && <CardRow icon={<TrendingUp size={14} />}>Interested in {p.need}</CardRow>}
                {fus.length > 0 && <CardRow icon={<Clock size={14} />}>{fus.length} scheduled, {done > 0 ? done + " done" : "none done yet"}</CardRow>}
                {p.email && <CardRow icon={<Mail size={14} />}>{p.email}</CardRow>}
                <div onClick={e => e.stopPropagation()} className="flex flex-col gap-1.5 mt-0.5">
                  <label className="text-[11px] text-[#98a2b3] font-semibold">Add to Follow-Ups</label>
                  <select
                    value={fuType[p.id] ?? "Call"}
                    onChange={e => setFuType(prev => ({ ...prev, [p.id]: e.target.value as FollowUp["type"] }))}
                    className="h-8 w-full px-2 rounded-lg border border-[#e5e5e5] bg-white text-[12px] text-[#0a0a0a] focus:outline-none focus:border-[#0070f3]"
                  >
                    {FOLLOWUP_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                  </select>
                  <DateTimePicker date="" time="" placeholder="Pick date & time" onApply={(date, time) => addFollowUp(p, date, time)} />
                </div>
              </>
            );
          }}
        />
      )}

      {selected && (
        <PersonPanel
          key={selected.id}
          person={db.prospects.find(p => p.id === selected.id) ?? selected}
          db={db}
          income={income}
          onOpenApplication={onOpenApplication}
          onClose={() => setSelected(null)}
        >
          <div className="text-xs font-semibold mb-1">Stage · {STAGE_TITLES[selected.stage]}</div>
          {selected.stage !== "CONVERTED" && (
            <DBtn onClick={() => { const idx = STAGES.indexOf(selected.stage); const next = STAGES[Math.min(idx + 1, STAGES.indexOf("CONVERTED"))]; moveStage(selected, next); setSelected({ ...selected, stage: next }); }}>
              Advance to {STAGE_TITLES[STAGES[Math.min(STAGES.indexOf(selected.stage) + 1, STAGES.indexOf("CONVERTED"))]]}
            </DBtn>
          )}
          <div className="flex flex-col gap-1.5 py-1">
            <label className="text-[11px] text-[#98a2b3] font-semibold">Add to Follow-Ups</label>
            <select
              value={fuType[selected.id] ?? "Call"}
              onChange={e => setFuType(prev => ({ ...prev, [selected.id]: e.target.value as FollowUp["type"] }))}
              className="h-9 w-full px-2.5 rounded-xl border border-[#e5e5e5] bg-white text-[13px] text-[#0a0a0a] focus:outline-none focus:border-[#0070f3]"
            >
              {FOLLOWUP_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
            </select>
            <DateTimePicker date="" time="" placeholder="Pick date & time" onApply={(date, time) => addFollowUp(selected, date, time)} />
          </div>
          {CONVERTIBLE_STAGES.includes(selected.stage) && !selected.clientType && (
            <>
              <DBtn variant="secondary" onClick={() => convert(selected, "Client")}>Convert to Client</DBtn>
              <DBtn variant="secondary" onClick={() => convert(selected, "Partner")}>Convert to Partner</DBtn>
            </>
          )}
          <DBtn variant="secondary" onClick={() => setModal(selected)}>Edit record</DBtn>
          <DBtn variant="danger" onClick={() => del(selected)}>Delete contact</DBtn>
        </PersonPanel>
      )}

      {showDupes && <DuplicatesModal db={db} commit={commit} income={income} setIncome={setIncome} onClose={() => setShowDupes(false)} />}

      {modal && (
        <RecordModal
          entityKey="prospects"
          record={modal}
          db={db}
          agents={db.agents}
          onSave={save}
          onDelete={() => del(modal)}
          onClose={() => setModal(null)}
          onOpenExisting={p => { setModal(null); setSelected(p); }}
        />
      )}

      {undo && (
        <div className="fixed bottom-6 right-6 z-[110] flex items-center gap-3 bg-[#0a0a0a] text-white text-[13px] rounded-xl pl-4 pr-3 py-3 shadow-2xl">
          <span>Moved <strong>{undo.name}</strong> to Follow-Ups</span>
          <button onClick={undoAddFollowUp} className="font-semibold text-[#8fc1ff] hover:text-white underline underline-offset-2 shrink-0">Undo</button>
        </div>
      )}
    </div>
  );
}
