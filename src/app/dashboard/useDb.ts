import { useCallback, useEffect, useRef, useState } from "react";
import { client } from "./client";
import { diffAndSync, listAll } from "./sync";
import { EMPTY_DB, seed } from "./data";
import type { Db } from "./types";

const MODELS = {
  events: client.models.Event,
  booths: client.models.Booth,
  prospects: client.models.Prospect,
  uploads: client.models.UploadBatch,
  purchases: client.models.Purchase,
  followUps: client.models.FollowUp,
  feedback: client.models.Feedback,
  agents: client.models.Agent,
} as const;

export function useDb() {
  const [db, setDb] = useState<Db>(EMPTY_DB);
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState("");
  const dbRef = useRef(db);
  dbRef.current = db;

  useEffect(() => {
    (async () => {
      const keys = Object.keys(MODELS) as (keyof typeof MODELS)[];
      // Each table loads on its own: one that fails (or doesn't exist in
      // this backend yet) shows a warning instead of leaving the whole
      // dashboard stuck on "Loading…".
      const failed: string[] = [];
      const entries = await Promise.all(keys.map(async key => {
        try {
          if (!MODELS[key]) throw new Error(`${key} is not in this backend`);
          return [key, await listAll(MODELS[key] as any)] as const;
        } catch (err) {
          console.error(`Loading ${key} failed:`, err);
          failed.push(key);
          return [key, []] as const;
        }
      }));
      setDb({ ...EMPTY_DB, ...Object.fromEntries(entries) } as Db);
      setLoading(false);
      if (failed.length) setToast(`Warning: couldn't load ${failed.join(", ")} — reload the page; if it keeps happening, the backend needs updating.`);
    })();
  }, []);

  const commit = useCallback((next: Db, message?: string) => {
    const prev = dbRef.current;
    // Update the ref immediately (not just via the `dbRef.current = db` line
    // above, which only runs on the next render) so a second commit() fired
    // before React re-renders still diffs against this commit's result
    // instead of a stale snapshot — otherwise diffAndSync could see a
    // record this commit just created as "new" again and double-create it.
    dbRef.current = next;
    setDb(next);
    if (message) {
      setToast(message);
      window.setTimeout(() => setToast(""), 2600);
    }
    (Object.keys(MODELS) as (keyof typeof MODELS)[]).forEach(key => {
      // A table this backend doesn't have yet can't be saved to.
      if (!MODELS[key]) return;
      diffAndSync(MODELS[key] as any, prev[key] as any[], next[key] as any[], failed => {
        setToast(`Warning: ${failed.length} change(s) to ${key} failed to save`);
      });
    });
  }, []);

  // Takes rows that were already written to the cloud (and confirmed) into
  // local state without writing them again.
  const adopt = useCallback((next: Db) => {
    dbRef.current = next;
    setDb(next);
  }, []);

  const resetSeed = useCallback((onConfirmed?: () => void) => {
    if (window.confirm("Replace all records with the sample data?")) {
      commit(seed(), "Sample data restored");
      onConfirmed?.();
    }
  }, [commit]);

  const resetEmpty = useCallback((onConfirmed?: () => void) => {
    if (window.confirm("Delete every record? Export a backup first if you need one.")) {
      commit(EMPTY_DB, "All records cleared");
      onConfirmed?.();
    }
  }, [commit]);

  return { db, commit, adopt, toast, setToast, resetSeed, resetEmpty, loading };
}
