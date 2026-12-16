import { useState } from "react";
import { ENTITY_FIELDS, ENTITY_META, optionsFor } from "./forms";
import { DBtn, DInput, DSelect, DTextarea, Field, Modal } from "./ui";
import { findSimilar } from "./people";
import { TypeBadge } from "./PersonAutocomplete";
import { STAGE_TITLES } from "./data";
import type { Agent, Db, Prospect } from "./types";

export function RecordModal({
  entityKey,
  record,
  db,
  agents,
  onSave,
  onDelete,
  onClose,
  onOpenExisting,
}: {
  entityKey: string;
  record: any;
  db: Db;
  agents: Agent[];
  onSave: (rec: any) => void;
  onDelete?: () => void;
  onClose: () => void;
  // People forms: open a record that's already on file instead of adding.
  onOpenExisting?: (p: Prospect) => void;
}) {
  const [draft, setDraft] = useState<any>(record);
  const fields = ENTITY_FIELDS[entityKey] || [];
  // Clients live in the people list (db.prospects).
  const collection = entityKey === "clients" ? "prospects" : entityKey;
  const isNew = !(db as any)[collection]?.some((r: any) => r.id === draft.id);
  const meta = ENTITY_META[entityKey];
  // Someone with the same name or phone already on file, shown as you type.
  const isPerson = collection === "prospects";
  const similar = isPerson ? findSimilar(db.prospects, draft) : [];

  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    setDraft((d: any) => ({ ...d, [k]: e.target.value }));
  };

  return (
    <Modal title={(isNew ? "New " : "Edit ") + meta.singular} subtitle="Saved to the cloud." onClose={onClose} wide>
      <form
        onSubmit={e => {
          e.preventDefault();
          onSave(draft);
        }}
        className="grid grid-cols-1 sm:grid-cols-2 gap-4"
      >
        {fields.map(f => (
          <div key={f.k} className={f.span2 ? "sm:col-span-2" : ""}>
            <Field label={f.l}>
              {f.t === "select" ? (
                <DSelect value={draft[f.k] ?? ""} onChange={set(f.k)}>
                  {optionsFor(f, db, agents, draft).map(o => (
                    <option key={o.v} value={o.v}>{o.l}</option>
                  ))}
                </DSelect>
              ) : f.t === "area" ? (
                <DTextarea value={draft[f.k] ?? ""} onChange={set(f.k)} />
              ) : (
                <DInput type={f.t === "number" ? "number" : f.t === "date" ? "date" : f.t === "time" ? "time" : "text"} value={draft[f.k] ?? ""} onChange={set(f.k)} />
              )}
            </Field>
          </div>
        ))}
        {similar.length > 0 && (
          <div className="sm:col-span-2 rounded-xl border border-[#f3d9a8] bg-[#fdf3e7] p-3">
            <div className="text-[13px] font-semibold text-[#8a5a1a] mb-2">
              Already in your records — same {similar.every(p => p.name.trim().toLowerCase() === String(draft.name || "").trim().toLowerCase()) ? "name" : "name or phone"}:
            </div>
            <div className="flex flex-col gap-1.5">
              {similar.slice(0, 5).map(p => (
                <div key={p.id} className="flex items-center gap-2 bg-white rounded-lg px-3 py-2 text-[13px]">
                  <TypeBadge person={p} />
                  <span className="min-w-0 flex-1 truncate">
                    <span className="font-medium">{p.name}</span>
                    <span className="text-[#667085]"> · {[p.phone, p.email, STAGE_TITLES[p.stage] || p.stage].filter(Boolean).join(" · ")}</span>
                  </span>
                  {onOpenExisting && <DBtn variant="secondary" onClick={() => onOpenExisting(p)} className="px-3 py-1 text-[12px]">Open</DBtn>}
                </div>
              ))}
            </div>
            <p className="text-[11px] text-[#8a5a1a] mt-2">{isNew ? "If this is the same person, open their record instead of adding a copy." : "If these are the same person, merge them with Duplicates."}</p>
          </div>
        )}
        <div className="sm:col-span-2 flex items-center justify-end gap-2 mt-1">
          {onDelete && !isNew && (
            <DBtn variant="danger" onClick={onDelete} className="mr-auto">Delete</DBtn>
          )}
          <DBtn variant="secondary" onClick={onClose}>Cancel</DBtn>
          <DBtn type="submit">{isNew && similar.length > 0 ? "Add anyway" : "Save record"}</DBtn>
        </div>
      </form>
    </Modal>
  );
}
