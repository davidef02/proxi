import { useCallback, useState } from "react";
import { api } from "../api.ts";
import { findOpenSession } from "../next-action.ts";
import { navigate } from "../router.ts";
import type { SessionConfig } from "../../../shared/protocol.ts";

/** Create the session at once (no dialog; the model comes from settings, the Anki question is asked inside) and open it. */
export async function startSession(config: SessionConfig): Promise<void> {
  const { id } = await api.createSession(config);
  navigate("/s/" + id);
}

/** busy/fail state shared by a page's session-starting and review clicks; one click at a time. */
export function useSessionStarter(): {
  busy: boolean;
  fail?: string;
  run(fn: () => Promise<void>): Promise<void>;
  go(config: SessionConfig, reuse?: boolean): Promise<void>;
} {
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<string>();

  const run = useCallback(async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setFail(undefined);
    try {
      await fn();
    } catch (e) {
      setFail(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [busy]);

  const go = useCallback(
    (config: SessionConfig, reuse = false) =>
      run(async () => {
        const open = reuse ? findOpenSession(await api.sessions(), config) : undefined;
        if (open) {
          navigate("/s/" + open.id);
          return;
        }
        await startSession(config);
      }),
    [run],
  );

  return { busy, fail, run, go };
}

export const slugify = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

export function relTime(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - new Date(iso).getTime()) / 1000);
  if (s < 60) return "ora";
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} g`;
  return new Date(iso).toLocaleDateString("it-IT", { day: "numeric", month: "short" });
}
