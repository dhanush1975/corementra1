import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getUrl, remove, uploadData } from "aws-amplify/storage";
import { client } from "../client";
import { uid } from "../data";
import { personMatches } from "../people";
import { DBtn, DCard, DInput, DSelect, DTextarea, Field, Modal, Pill } from "../ui";
import type { Db, Prospect } from "../types";

// Templates: Birthday and Anniversary go out automatically (daily function,
// while Active); any other template is "Custom" and is sent by hand from
// here, to everyone, clients, partners, prospects or people you pick.

type Occasion = "Birthday" | "Anniversary" | "Custom";
type Tpl = { id?: string; key: string; occasion: Occasion; name: string; subject: string; body: string; flyerKey: string; active: boolean };
type LogRow = { id: string; recipientId?: string | null; recipientName?: string | null; recipientEmail?: string | null; status?: string | null; sentAt?: string | null; batchId?: string | null; errorMessage?: string | null };

const AUTO: Record<"Birthday" | "Anniversary", { title: string; blurb: string; hint: string; placeholder: string }> = {
  Birthday: { title: "Birthday email", blurb: "Sent automatically at 9am ET on a client or prospect's birthday, while Active.", hint: "Use {{name}} anywhere in the subject or message.", placeholder: "Happy Birthday, {{name}}!" },
  Anniversary: { title: "Anniversary email", blurb: "Sent automatically at 9am ET each year on a client's \"client since\" date, while Active.", hint: "Use {{name}} and {{years}} (e.g. \"3\") anywhere in the subject or message. {{years}} is left empty when you send it by hand.", placeholder: "Happy {{years}} years with us, {{name}}!" },
};

type Audience = "all" | "clients" | "partners" | "prospects" | "pick";
const AUDIENCES: { key: Audience; label: string }[] = [
  { key: "all", label: "Everyone" },
  { key: "clients", label: "Clients" },
  { key: "partners", label: "Partners" },
  { key: "prospects", label: "Prospects" },
  { key: "pick", label: "Choose people" },
];

const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
const hasEmail = (p: Prospect) => EMAIL_RE.test((p.email || "").trim());
const inAudience = (p: Prospect, a: Audience) =>
  a === "all" ? true
  : a === "clients" ? p.clientType === "Client" || p.clientType === "Both"
  : a === "partners" ? p.clientType === "Partner" || p.clientType === "Both"
  : a === "prospects" ? !p.clientType
  : false;

// Calls of this many people at a time (the server takes at most 25).
const CHUNK = 20;
const blankAuto = (occasion: "Birthday" | "Anniversary"): Tpl => ({ key: occasion, occasion, name: AUTO[occasion].title, subject: "", body: "", flyerKey: "", active: false });
const tplLabel = (t: Tpl) => (t.occasion === "Custom" ? t.name || "Untitled template" : `${AUTO[t.occasion].title} (automatic)`);
const sameTpl = (a: Tpl, b: Tpl) => a.name === b.name && a.subject === b.subject && a.body === b.body && a.flyerKey === b.flyerKey && a.active === b.active;
const localDay = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString() : "");

async function logsFor(templateId: string): Promise<LogRow[]> {
  let out: LogRow[] = [];
  let nextToken: string | null | undefined;
  do {
    const res = await client.models.EmailLog.list({ filter: { templateId: { eq: templateId } }, limit: 1000, nextToken });
    out = out.concat((res.data ?? []) as LogRow[]);
    nextToken = res.nextToken;
  } while (nextToken);
  return out;
}

export function EmailAutomationScreen({ db, commit }: { db: Db; commit: (next: Db, message?: string) => void }) {
  const [templates, setTemplates] = useState<Tpl[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [selected, setSelected] = useState("Birthday");
  const [draft, setDraft] = useState<Tpl>(blankAuto("Birthday"));
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState("");

  const flash = (msg: string) => { setToast(msg); window.setTimeout(() => setToast(""), 3500); };

  useEffect(() => {
    client.models.EmailTemplate.list({ limit: 1000 }).then(({ data, errors }) => {
      if (errors?.length) setLoadError(true);
      const rows: Tpl[] = (data ?? []).map(t => {
        const occasion: Occasion = t.occasion === "Birthday" || t.occasion === "Anniversary" ? t.occasion : "Custom";
        return { id: t.id, key: t.id, occasion, name: occasion === "Custom" ? t.name || "Untitled template" : AUTO[occasion].title, subject: t.subject || "", body: t.body || "", flyerKey: t.flyerKey || "", active: !!t.active };
      });
      // One Birthday and one Anniversary, always listed first.
      const auto = (["Birthday", "Anniversary"] as const).map(o => {
        const found = rows.find(r => r.occasion === o);
        return found ? { ...found, key: o } : blankAuto(o);
      });
      const custom = rows.filter(r => r.occasion === "Custom").sort((a, b) => a.name.localeCompare(b.name));
      setTemplates([...auto, ...custom]);
      setDraft(auto[0]);
      setLoading(false);
    }).catch(() => { setLoadError(true); setLoading(false); });
  }, []);

  const saved = templates.find(t => t.key === selected);
  const dirty = !saved?.id || !sameTpl(saved, draft);

  const choose = (key: string) => {
    if (key === selected) return;
    if (dirty && !window.confirm("You have unsaved changes to this template. Leave without saving?")) return;
    const t = templates.find(x => x.key === key);
    if (!t) return;
    setSelected(key);
    setDraft(t);
  };

  const newTemplate = () => {
    if (dirty && !window.confirm("You have unsaved changes to this template. Leave without saving?")) return;
    const name = window.prompt("Name for the new template (e.g. Diwali wishes, Tax season reminder):", "")?.trim();
    if (!name) return;
    const key = "new-" + uid();
    const t: Tpl = { key, occasion: "Custom", name: name.slice(0, 80), subject: "", body: "", flyerKey: "", active: false };
    // Listed (unsaved) so the drop-down shows it while you write it.
    setTemplates(list => [...list, t]);
    setSelected(key);
    setDraft(t);
  };

  const save = async () => {
    if (draft.occasion === "Custom" && !draft.name.trim()) { window.alert("Give the template a name."); return; }
    setSaving(true);
    try {
      const fields = { name: draft.occasion === "Custom" ? draft.name.trim().slice(0, 80) : null, subject: draft.subject, body: draft.body, flyerKey: draft.flyerKey, active: draft.occasion === "Custom" ? false : draft.active };
      let id = draft.id;
      if (id) {
        const res = await client.models.EmailTemplate.update({ id, ...fields });
        if (res.errors?.length) throw new Error(res.errors[0].message);
      } else {
        id = uid();
        const res = await client.models.EmailTemplate.create({ id, occasion: draft.occasion, ...fields });
        if (res.errors?.length || !res.data) throw new Error(res.errors?.[0]?.message || "not saved");
      }
      const next: Tpl = { ...draft, id, name: fields.name ?? draft.name, active: fields.active };
      setTemplates(list => list.map(t => (t.key === selected ? next : t)));
      setDraft(next);
      flash(`"${tplLabel(next)}" saved`);
    } catch (err) {
      window.alert("The template could not be saved. " + (err instanceof Error ? err.message : ""));
    } finally {
      setSaving(false);
    }
  };

  const deleteTemplate = async () => {
    if (draft.occasion !== "Custom") return;
    if (!window.confirm(`Delete the template "${draft.name}"? Its send history stays.`)) return;
    if (draft.id) {
      const res = await client.models.EmailTemplate.delete({ id: draft.id });
      if (res.errors?.length) { window.alert("The template could not be deleted."); return; }
      if (draft.flyerKey) await remove({ path: draft.flyerKey }).catch(() => {});
    }
    setTemplates(list => list.filter(t => t.key !== selected));
    setSelected("Birthday");
    setDraft(templates.find(t => t.key === "Birthday") ?? blankAuto("Birthday"));
    flash("Template deleted");
  };

  if (loading) return <p className="text-sm text-[#98a2b3]">Loading...</p>;

  const auto = draft.occasion === "Custom" ? null : AUTO[draft.occasion];

  return (
    <div className="flex flex-col gap-4">
      <div>
        <div className="text-xs uppercase tracking-wider text-[#98a2b3]">Automation</div>
        <h2 className="text-2xl font-black mt-0.5">Email templates</h2>
        <p className="text-sm text-[#667085] mt-1">
          Pick a template to edit it, then send it to everyone or a group. Birthday and Anniversary emails also go out
          automatically every day at 9am ET while they're Active.
        </p>
      </div>

      {loadError && <Pill tone="red">Some templates could not be loaded. Reload the page before saving.</Pill>}
      {toast && <Pill tone="green">{toast}</Pill>}

      <DCard className="p-5 flex flex-col sm:flex-row sm:items-end gap-3">
        <div className="flex-1">
          <Field label="Template">
            <DSelect value={selected} onChange={e => choose(e.target.value)}>
              {templates.map(t => (
                <option key={t.key} value={t.key}>{tplLabel(t)}{!t.id ? " — not saved yet" : ""}</option>
              ))}
            </DSelect>
          </Field>
        </div>
        <DBtn variant="secondary" onClick={newTemplate}>+ New template</DBtn>
      </DCard>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
        <TemplateEditor
          draft={draft}
          auto={auto}
          dirty={dirty}
          saving={saving}
          onChange={setDraft}
          onSave={save}
          onDelete={deleteTemplate}
        />
        <SendPanel db={db} template={saved && saved.id && !dirty ? saved : null} dirty={dirty} onDone={flash} />
      </div>

      <StoppedEmails db={db} commit={commit} />
    </div>
  );
}

function TemplateEditor({ draft, auto, dirty, saving, onChange, onSave, onDelete }: {
  draft: Tpl;
  auto: typeof AUTO[keyof typeof AUTO] | null;
  dirty: boolean;
  saving: boolean;
  onChange: (t: Tpl) => void;
  onSave: () => void;
  onDelete: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [flyerUrl, setFlyerUrl] = useState("");
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!draft.flyerKey) { setFlyerUrl(""); return; }
    getUrl({ path: draft.flyerKey }).then(r => { if (!cancelled) setFlyerUrl(r.url.toString()); }).catch(() => setFlyerUrl(""));
    return () => { cancelled = true; };
  }, [draft.flyerKey]);

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    try {
      const safe = file.name.replace(/[^A-Za-z0-9._-]+/g, "-").slice(-80);
      const path = `flyers/${draft.occasion.toLowerCase()}-${uid()}-${safe}`;
      await uploadData({ path, data: file, options: { contentType: file.type } }).result;
      onChange({ ...draft, flyerKey: path });
    } catch {
      window.alert("The image could not be uploaded.");
    } finally {
      setUploading(false);
      e.target.value = "";
    }
  };

  return (
    <DCard className="p-5 flex flex-col gap-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="text-base font-bold">{auto ? auto.title : "Template"}</h4>
          <p className="text-xs text-[#667085] mt-0.5">{auto ? auto.blurb : "Sent only when you press Send."}</p>
        </div>
        {auto && (
          <button
            onClick={() => onChange({ ...draft, active: !draft.active })}
            className={`shrink-0 px-3 py-1.5 rounded-full text-[11px] font-bold transition-colors ${draft.active ? "bg-[#e7f4ec] text-[#14683f]" : "bg-[#f2f4f7] text-[#667085]"}`}
          >
            {draft.active ? "Active" : "Inactive"}
          </button>
        )}
      </div>

      {!auto && (
        <Field label="Template name">
          <DInput value={draft.name} maxLength={80} onChange={e => onChange({ ...draft, name: e.target.value })} placeholder="e.g. Diwali wishes" />
        </Field>
      )}
      <Field label="Subject">
        <DInput value={draft.subject} onChange={e => onChange({ ...draft, subject: e.target.value })} placeholder={auto ? auto.placeholder : "e.g. Happy Diwali, {{name}}!"} />
      </Field>
      <Field label="Message">
        <DTextarea rows={8} value={draft.body} onChange={e => onChange({ ...draft, body: e.target.value })} placeholder="Paste or write the message..." />
      </Field>
      <p className="text-[11px] text-[#98a2b3] -mt-2">
        {auto ? auto.hint : "Use {{name}} anywhere in the subject or message."} Emails you send from here end with a short line telling people to reply "Unsubscribe" to stop getting them.
      </p>

      <Field label="Flyer (optional)">
        <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={onFile} />
        {flyerUrl ? (
          <div className="flex items-center gap-3">
            <img src={flyerUrl} alt="Flyer" className="w-20 h-20 object-cover rounded-xl border border-[#e5e5e5]" />
            <div className="flex flex-col gap-1.5">
              <DBtn variant="secondary" onClick={() => fileRef.current?.click()} disabled={uploading}>Replace</DBtn>
              <DBtn variant="danger" onClick={() => onChange({ ...draft, flyerKey: "" })}>Remove</DBtn>
            </div>
          </div>
        ) : (
          <DBtn variant="secondary" onClick={() => fileRef.current?.click()} disabled={uploading} className="self-start">{uploading ? "Uploading..." : "Upload an image"}</DBtn>
        )}
      </Field>

      <div className="flex items-center gap-2 flex-wrap">
        <DBtn onClick={onSave} disabled={saving || !dirty}>{saving ? "Saving..." : dirty ? "Save template" : "Saved"}</DBtn>
        {!auto && <DBtn variant="ghost" onClick={onDelete}>Delete template</DBtn>}
      </div>
    </DCard>
  );
}

function SendPanel({ db, template, dirty, onDone }: { db: Db; template: Tpl | null; dirty: boolean; onDone: (msg: string) => void }) {
  const [audience, setAudience] = useState<Audience>("all");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [review, setReview] = useState<{ sentToday: Set<string> } | null>(null);
  const [skipToday, setSkipToday] = useState(true);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [logs, setLogs] = useState<LogRow[] | null>(null);

  const loadLogs = useCallback(() => {
    if (!template?.id) { setLogs(null); return; }
    logsFor(template.id).then(setLogs).catch(() => setLogs([]));
  }, [template?.id]);
  useEffect(loadLogs, [loadLogs]);

  // Who it goes to: the audience, minus no-email and stopped-email people,
  // one email per address.
  const plan = useMemo(() => {
    const pool = audience === "pick" ? db.prospects.filter(p => picked.has(p.id)) : db.prospects.filter(p => inAudience(p, audience));
    const noEmail = pool.filter(p => !hasEmail(p));
    const stopped = pool.filter(p => hasEmail(p) && p.emailOptOut);
    const seen = new Set<string>();
    const to: Prospect[] = [];
    let dupes = 0;
    for (const p of pool) {
      if (!hasEmail(p) || p.emailOptOut) continue;
      const e = p.email.trim().toLowerCase();
      if (seen.has(e)) { dupes++; continue; }
      seen.add(e);
      to.push(p);
    }
    to.sort((a, b) => a.name.localeCompare(b.name));
    return { to, noEmail: noEmail.length, stopped: stopped.length, dupes };
  }, [db.prospects, audience, picked]);

  const q = query.trim();
  const matches = q.length < 2 ? [] : db.prospects.filter(p => personMatches(p, q)).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 30);
  const toggle = (id: string) => setPicked(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const openReview = async () => {
    if (!template?.id) return;
    if (!template.subject.trim() || !template.body.trim()) { window.alert("Add a subject and a message, and save, before sending."); return; }
    const all = await logsFor(template.id).catch(() => [] as LogRow[]);
    setLogs(all);
    const today = new Date().toLocaleDateString();
    const sentToday = new Set(all.filter(l => l.status === "Sent" && localDay(l.sentAt) === today && l.recipientId).map(l => l.recipientId!));
    setSkipToday(true);
    setReview({ sentToday });
  };

  const finalList = review ? plan.to.filter(p => !(skipToday && review.sentToday.has(p.id))) : [];
  const alreadyToday = review ? plan.to.filter(p => review.sentToday.has(p.id)).length : 0;

  const send = async () => {
    if (!template?.id || !finalList.length) return;
    const batchId = uid() + Date.now().toString(36);
    const ids = finalList.map(p => p.id);
    let sent = 0, failed = 0, skipped = 0, errorText = "";
    setProgress({ done: 0, total: ids.length });
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      try {
        const res = await client.mutations.sendTemplateEmail({ templateId: template.id, recipientIds: chunk, batchId });
        if (res.errors?.length || !res.data) { failed += chunk.length; errorText = res.errors?.[0]?.message || errorText; }
        else { sent += res.data.sent; failed += res.data.failed; skipped += res.data.skipped; }
      } catch (err) {
        failed += chunk.length;
        errorText = err instanceof Error ? err.message : String(err);
      }
      setProgress({ done: Math.min(i + CHUNK, ids.length), total: ids.length });
    }
    setProgress(null);
    setReview(null);
    loadLogs();
    const parts = [`${sent} sent`, failed ? `${failed} failed` : "", skipped ? `${skipped} skipped` : ""].filter(Boolean).join(", ");
    onDone(`"${tplLabel(template)}": ${parts}`);
    if (failed && errorText) window.alert(`Some emails were not sent: ${errorText}`);
  };

  // Past sends of this template, newest first.
  const history = useMemo(() => {
    const groups = new Map<string, LogRow[]>();
    for (const l of logs ?? []) {
      const k = l.batchId || l.id;
      groups.set(k, [...(groups.get(k) ?? []), l]);
    }
    return [...groups.values()]
      .map(rows => ({ rows, at: rows.map(r => r.sentAt || "").sort()[0] }))
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 15);
  }, [logs]);

  return (
    <DCard className="p-5 flex flex-col gap-4">
      <div>
        <h4 className="text-base font-bold">Send this template</h4>
        <p className="text-xs text-[#667085] mt-0.5">Goes out from contact@corementra.com, one email per person.</p>
      </div>

      {!template ? (
        <p className="text-sm text-[#8a5a1a] bg-[#fdf3e7] rounded-xl px-3 py-2.5">
          {dirty ? "Save the template first, then you can send it." : "Save the template to send it."}
        </p>
      ) : (
        <>
          <Field label="Send to">
            <div className="flex flex-wrap gap-1.5">
              {AUDIENCES.map(a => (
                <button
                  key={a.key}
                  onClick={() => setAudience(a.key)}
                  className={`px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors ${audience === a.key ? "bg-[#0a0a0a] text-white border-[#0a0a0a]" : "bg-white text-[#475467] border-[#e5e5e5] hover:border-[#98a2b3]"}`}
                >
                  {a.label}
                </button>
              ))}
            </div>
          </Field>

          {audience === "pick" && (
            <div className="flex flex-col gap-2">
              <DInput value={query} onChange={e => setQuery(e.target.value)} placeholder="Search by name, phone or email" />
              {matches.length > 0 && (
                <div className="max-h-56 overflow-y-auto rounded-xl border border-[#e5e5e5] divide-y divide-[#f2f4f7]">
                  {matches.map(p => (
                    <label key={p.id} className={`flex items-center gap-2.5 px-3 py-2 text-sm ${hasEmail(p) && !p.emailOptOut ? "cursor-pointer hover:bg-[#f9fafb]" : "opacity-50"}`}>
                      <input type="checkbox" checked={picked.has(p.id)} disabled={!hasEmail(p) || !!p.emailOptOut} onChange={() => toggle(p.id)} />
                      <span className="font-semibold">{p.name}</span>
                      <span className="text-xs text-[#98a2b3] truncate">{!hasEmail(p) ? "no email" : p.emailOptOut ? "stopped emails" : p.email}</span>
                    </label>
                  ))}
                </div>
              )}
              {q.length >= 2 && !matches.length && <p className="text-xs text-[#98a2b3]">No one matches "{q}".</p>}
              {picked.size > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {db.prospects.filter(p => picked.has(p.id)).map(p => (
                    <button key={p.id} onClick={() => toggle(p.id)} className="text-xs px-2.5 py-1 rounded-full bg-[#eaf1f9] text-[#141a20] hover:bg-[#d9e6f5]">{p.name} ×</button>
                  ))}
                  <button onClick={() => setPicked(new Set())} className="text-xs px-2 py-1 text-[#667085] underline">Clear</button>
                </div>
              )}
            </div>
          )}

          <div className="text-sm">
            <b>{plan.to.length}</b> {plan.to.length === 1 ? "person" : "people"} will get this email.
            {(plan.noEmail > 0 || plan.stopped > 0 || plan.dupes > 0) && (
              <span className="text-xs text-[#98a2b3] block mt-0.5">
                Left out: {[plan.noEmail && `${plan.noEmail} with no email`, plan.stopped && `${plan.stopped} who stopped emails`, plan.dupes && `${plan.dupes} sharing an email with someone else`].filter(Boolean).join(", ")}.
              </span>
            )}
          </div>

          <DBtn onClick={openReview} disabled={!plan.to.length} className="self-start">Review &amp; send</DBtn>
        </>
      )}

      {template && (
        <div className="border-t border-[#f2f4f7] pt-4">
          <h5 className="text-sm font-bold mb-2">Sent history</h5>
          {logs === null ? <p className="text-xs text-[#98a2b3]">Loading...</p>
          : !history.length ? <p className="text-xs text-[#98a2b3]">Not sent by hand yet.</p>
          : (
            <div className="flex flex-col gap-1.5">
              {history.map(h => {
                const ok = h.rows.filter(r => r.status === "Sent");
                const bad = h.rows.filter(r => r.status !== "Sent");
                return (
                  <details key={h.rows[0].id} className="rounded-xl border border-[#e5e5e5] px-3 py-2">
                    <summary className="text-sm cursor-pointer flex items-center gap-2 flex-wrap">
                      <span className="font-semibold">{h.at ? new Date(h.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—"}</span>
                      <Pill tone="green">{ok.length} sent</Pill>
                      {bad.length > 0 && <Pill tone="red">{bad.length} failed</Pill>}
                    </summary>
                    <ul className="mt-2 text-xs text-[#475467] flex flex-col gap-0.5 max-h-48 overflow-y-auto">
                      {h.rows.map(r => (
                        <li key={r.id}>
                          {r.recipientName} <span className="text-[#98a2b3]">{r.recipientEmail}</span>
                          {r.status !== "Sent" && <span className="text-[#a4372f]"> — failed{r.errorMessage ? `: ${r.errorMessage}` : ""}</span>}
                        </li>
                      ))}
                    </ul>
                  </details>
                );
              })}
            </div>
          )}
        </div>
      )}

      {review && template && (
        <Modal title={`Send "${tplLabel(template)}"`} subtitle="Check the list, then send" onClose={() => { if (!progress) setReview(null); }}>
          <div className="flex flex-col gap-3 text-sm">
            <div className="rounded-xl bg-[#f9fafb] border border-[#e5e5e5] px-3 py-2.5">
              <div className="text-xs text-[#98a2b3]">Subject</div>
              <div className="font-semibold">{template.subject}</div>
            </div>
            {alreadyToday > 0 && (
              <label className="flex items-start gap-2 rounded-xl bg-[#fdf3e7] text-[#8a5a1a] px-3 py-2.5 cursor-pointer">
                <input type="checkbox" className="mt-0.5" checked={skipToday} onChange={e => setSkipToday(e.target.checked)} disabled={!!progress} />
                <span>{alreadyToday} of them already got this email today. Skip them (recommended).</span>
              </label>
            )}
            <div><b>{finalList.length}</b> {finalList.length === 1 ? "email" : "emails"} will be sent to:</div>
            <ul className="max-h-64 overflow-y-auto rounded-xl border border-[#e5e5e5] divide-y divide-[#f2f4f7]">
              {finalList.map(p => (
                <li key={p.id} className="px-3 py-1.5 flex items-center gap-2">
                  <span className="font-semibold">{p.name}</span>
                  <span className="text-xs text-[#98a2b3] truncate">{p.email}</span>
                </li>
              ))}
            </ul>
            {progress && <p className="text-[#0070f3] font-semibold">Sending… {progress.done} of {progress.total}. Keep this page open.</p>}
            <div className="flex gap-2 justify-end">
              <DBtn variant="secondary" onClick={() => setReview(null)} disabled={!!progress}>Cancel</DBtn>
              <DBtn onClick={send} disabled={!!progress || !finalList.length}>{progress ? "Sending..." : `Send ${finalList.length} ${finalList.length === 1 ? "email" : "emails"}`}</DBtn>
            </div>
          </div>
        </Modal>
      )}
    </DCard>
  );
}

// People who replied "Unsubscribe" (or asked not to be emailed): the
// template sends and the birthday/anniversary emails skip them.
function StoppedEmails({ db, commit }: { db: Db; commit: (next: Db, message?: string) => void }) {
  const [query, setQuery] = useState("");
  const stopped = db.prospects.filter(p => p.emailOptOut).sort((a, b) => a.name.localeCompare(b.name));
  const q = query.trim();
  const matches = q.length < 2 ? [] : db.prospects.filter(p => !p.emailOptOut && personMatches(p, q)).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 8);
  const set = (p: Prospect, emailOptOut: boolean) => {
    commit({ ...db, prospects: db.prospects.map(x => (x.id === p.id ? { ...x, emailOptOut } : x)) }, emailOptOut ? `${p.name} won't get emails` : `${p.name} can get emails again`);
    setQuery("");
  };

  return (
    <DCard className="p-5 flex flex-col gap-3">
      <div>
        <h4 className="text-base font-bold">People who stopped emails</h4>
        <p className="text-xs text-[#667085] mt-0.5">When someone replies "Unsubscribe", add them here. No email from this page or the birthday/anniversary emails goes to them.</p>
      </div>
      <div className="relative max-w-md">
        <DInput value={query} onChange={e => setQuery(e.target.value)} placeholder="Add a person: search by name, phone or email" />
        {matches.length > 0 && (
          <div className="absolute z-10 mt-1 w-full bg-white rounded-xl border border-[#e5e5e5] shadow-lg divide-y divide-[#f2f4f7]">
            {matches.map(p => (
              <button key={p.id} onClick={() => set(p, true)} className="w-full text-left px-3 py-2 text-sm hover:bg-[#f9fafb]">
                <span className="font-semibold">{p.name}</span> <span className="text-xs text-[#98a2b3]">{p.email || "no email"}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      {!stopped.length ? <p className="text-xs text-[#98a2b3]">No one yet.</p> : (
        <div className="flex flex-wrap gap-1.5">
          {stopped.map(p => (
            <span key={p.id} className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full bg-[#faeceb] text-[#a4372f]">
              {p.name}
              <button onClick={() => set(p, false)} title="Allow emails again" className="font-bold hover:text-[#0a0a0a]">×</button>
            </span>
          ))}
        </div>
      )}
    </DCard>
  );
}
