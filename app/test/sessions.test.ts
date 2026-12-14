// The session lifecycle over HTTP and SSE only (no server internals), so it runs against the Node server and the proxi binary.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { ChatItem, ServerEvent, SessionState } from "../shared/protocol.ts";
import { fakeClaude, startServer, type TestServer } from "./harness.ts";

process.env.LEARNER_ANKI_URL = "http://127.0.0.1:9"; // closed port: never reach the real Anki

function tempRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "learner-ses-"));
  fs.writeFileSync(path.join(root, "curriculum.json"), JSON.stringify({ chapters: [{ title: "Demo", slug: "demo", lessons: [{ title: "Prima lezione", slug: "prima-lezione", plannedNodes: 2 }] }] }));
  fs.mkdirSync(path.join(root, "courses", "demo", "lessons"), { recursive: true });
  fs.writeFileSync(path.join(root, "courses", "demo", "MISSION.md"), "# Mission\n");
  fs.writeFileSync(path.join(root, "courses", "demo", "NOTES.md"), "# Notes\n");
  return root;
}

async function waitFor<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Minimal SSE client: parses `data:` lines from a fetch stream into ServerEvents. */
function sse(url: string) {
  const events: ServerEvent[] = [];
  const ac = new AbortController();
  void (async () => {
    const res = await fetch(url, { signal: ac.signal });
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        if (data) events.push(JSON.parse(data));
      }
    }
  })().catch(() => {});
  return { events, close: () => ac.abort() };
}

describe("sessions with fake-claude", () => {
  let srv: TestServer;
  let root: string;
  let inputFile: string;
  const post = (p: string, body: unknown = {}) =>
    fetch(srv.url + p, { method: "POST", headers: { "x-learner-client": "1", "content-type": "application/json" }, body: JSON.stringify(body) });
  const state = async (id: string): Promise<SessionState> => {
    const r = await fetch(`${srv.url}/api/sessions/${id}`);
    assert.equal(r.status, 200);
    return (await r.json()) as SessionState;
  };
  const idle = (id: string) => waitFor(async () => (await state(id)).status === "idle");
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
  const waiting = (sid: string) =>
    waitFor(async () => {
      const s = await state(sid);
      return s.status === "waiting" && s.pendingRequestId ? s : undefined;
    });
  const texts = async (id: string) =>
    (await state(id)).items.filter((i): i is Extract<ChatItem, { kind: "teacher" }> => i.kind === "teacher");
  /** Every raw stdin line the fake engine saw. */
  const rawInputs = (): string[] => {
    try {
      return fs.readFileSync(inputFile, "utf-8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  const start = () => startServer({ repoRoot: root, dataRoot: root, claude: fakeClaude(["--input-out", inputFile]) });

  let id: string;

  before(async () => {
    root = tempRepo();
    inputFile = path.join(root, "input.jsonl");
    srv = await start();
  });
  after(async () => {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  it("creates a teach session: learner item, teacher deltas, idle", async () => {
    const res = await post("/api/sessions", { kind: "teach", course: "demo", model: "haiku", ankiOptIn: false, target: { mode: "planned", title: "Prima lezione" } });
    assert.equal(res.status, 200);
    id = ((await res.json()) as { id: string }).id;
    const stream = sse(`${srv.url}/api/sessions/${id}/events`);
    try {
      await idle(id);
      const snapshot = await waitFor(() => stream.events[0]);
      assert.equal(snapshot.type, "snapshot");
      const s = await state(id);
      assert.equal(s.title, "Prima lezione");
      assert.ok(s.items.some((i) => i.kind === "learner"));
      assert.ok((await texts(id)).some((t) => t.text.includes("docente") && !t.streaming));
      await waitFor(() => stream.events.some((e) => e.type === "status" && (e as { status: string }).status === "idle"));
      assert.equal(s.usage.turns, 1);
      assert.ok(fs.existsSync(path.join(root, ".learner", "sessions", id, "mcp.json")));
    } finally {
      stream.close();
    }
  });

  it("409 while running, interrupt returns to idle", async () => {
    const stream = sse(`${srv.url}/api/sessions/${id}/events`);
    try {
      assert.equal((await post(`/api/sessions/${id}/message`, { text: "FAKE:slow" })).status, 200);
      const busy = await post(`/api/sessions/${id}/message`, { text: "ancora" });
      assert.equal(busy.status, 409);
      assert.ok(((await busy.json()) as { error: string }).error);
      // The fake drops an interrupt that lands in the same stdin read as the user line: wait for its
      // first streamed delta, so the request finds the slow script already running.
      await waitFor(() => stream.events.some((e) => e.type === "delta"));
      assert.equal((await post(`/api/sessions/${id}/interrupt`)).status, 200);
      await idle(id);

      const notices = (await state(id)).items.filter((i): i is Extract<ChatItem, { kind: "notice" }> => i.kind === "notice");
      const infos = notices.filter((n) => n.level === "info");
      assert.equal(infos.length, 1, "one info notice for the interrupted turn");
      assert.equal(infos[0].text, "Turno interrotto.");
      assert.ok(!notices.some((n) => n.level === "error"), "interrupt is not an error notice");
      assert.ok(rawInputs().includes('{"type":"control_request","request_id":"int-1","request":{"subtype":"interrupt"}}'));
    } finally {
      stream.close();
    }
  });

  it("DELETE stops a running session and removes it (needs the client header)", async () => {
    const id3 = ((await (await post("/api/sessions", { kind: "practice", course: "demo", model: "haiku" })).json()) as { id: string }).id;
    await idle(id3);
    assert.equal((await post(`/api/sessions/${id3}/message`, { text: "FAKE:slow" })).status, 200);
    assert.equal((await fetch(srv.url + `/api/sessions/${id3}`, { method: "DELETE" })).status, 403);
    const del = await fetch(srv.url + `/api/sessions/${id3}`, { method: "DELETE", headers: { "x-learner-client": "1" } });
    assert.equal(del.status, 200);
    assert.deepEqual(await del.json(), { ok: true });
    assert.ok(!fs.existsSync(path.join(root, ".learner", "sessions", id3)));
    assert.equal((await fetch(srv.url + `/api/sessions/${id3}`)).status, 404);
    const list = (await (await fetch(srv.url + "/api/sessions")).json()) as { id: string }[];
    assert.ok(!list.some((s) => s.id === id3), "the deleted session is gone from the list");
  });

  it("rejects an unplanned title (a missing opt-in is asked in the session: workflow.test.ts)", async () => {
    const a = await post("/api/sessions", { kind: "teach", course: "demo", model: "haiku", ankiOptIn: true, target: { mode: "planned", title: "Prima Lezione" } });
    assert.equal(a.status, 400);
  });

  it("handles turn failure with retry mechanism without duplicating messages in transcript (Issue #25)", async () => {
    // Send a message that fails on first attempt in fake-claude
    const learnerText = "FAKE:error_once spiegami il principio di induzione";
    assert.equal((await post(`/api/sessions/${id}/message`, { text: learnerText })).status, 200);

    const failed = await waitFor(async () => {
      const s = await state(id);
      return s.status === "error" ? s : undefined;
    });
    assert.equal(failed.retryable, true);
    assert.ok(failed.lastError);
    assert.ok(failed.items.some((i) => i.kind === "notice" && i.level === "error"));

    const learnerItemsBefore = failed.items.filter((i): i is Extract<ChatItem, { kind: "learner" }> => i.kind === "learner");
    const lastLearnerItem = learnerItemsBefore[learnerItemsBefore.length - 1];
    assert.equal(lastLearnerItem.text, learnerText);

    // Calling retry without client header fails with 403
    assert.equal((await fetch(srv.url + `/api/sessions/${id}/retry`, { method: "POST" })).status, 403);

    // Retrying re-submits the turn without adding a new learner bubble: snapshot first, then the rerun's statuses.
    const stream = sse(`${srv.url}/api/sessions/${id}/events`);
    try {
      await waitFor(() => stream.events[0]?.type === "snapshot");
      const before = stream.events.length;
      assert.equal((await post(`/api/sessions/${id}/retry`)).status, 200);
      await waitFor(() => stream.events.slice(before).some((e) => e.type === "status" && (e as { status: string }).status === "idle"));

      const live = stream.events.slice(before) as { type: string; status?: string; item?: { kind: string } }[];
      assert.equal(live[0].type, "snapshot");
      const runningAt = live.findIndex((e) => e.type === "status" && e.status === "running");
      const idleAt = live.findIndex((e) => e.type === "status" && e.status === "idle");
      assert.ok(runningAt >= 0 && idleAt > runningAt, "running comes before idle");
      assert.ok(!live.some((e) => e.type === "item" && e.item?.kind === "learner"), "retry adds no learner bubble");
    } finally {
      stream.close();
    }

    const retried = await state(id);
    assert.equal(retried.retryable, false);
    assert.ok(!retried.items.some((i) => i.kind === "notice" && i.level === "error"), "error notice is removed on retry");
    const learnerItemsAfter = retried.items.filter((i) => i.kind === "learner");
    assert.equal(learnerItemsAfter.length, learnerItemsBefore.length, "learner bubble is NOT duplicated");

    // Calling retry when not failed returns 400
    const invalidRetry = await post(`/api/sessions/${id}/retry`);
    assert.equal(invalidRetry.status, 400);
    assert.match(((await invalidRetry.json()) as { error: string }).error, /Nessun turno fallito da riprovare/);
  });

  it("lists newest first, closes, reloads, resumes", async () => {
    const id2 = ((await (await post("/api/sessions", { kind: "practice", course: "demo", model: "haiku" })).json()) as { id: string }).id;
    await idle(id2);
    const list = (await (await fetch(srv.url + "/api/sessions")).json()) as { id: string }[];
    assert.deepEqual(list.map((s) => s.id).slice(0, 2), [id2, id]);
    assert.equal((await post(`/api/sessions/${id2}/close`)).status, 200);
    assert.equal((await state(id2)).status, "closed");
    assert.equal((await post(`/api/sessions/${id2}/message`, { text: "x" })).status, 409);
    // state.json is written 300 ms after the last event: closing the binary before that leaves the
    // last saved turn as `running` with a lastTurn, which the restart would rightly call a cut turn.
    await waitFor(() => {
      try {
        const saved = JSON.parse(fs.readFileSync(path.join(root, ".learner", "sessions", id, "state.json"), "utf-8"));
        return saved.state?.status === "idle" && !saved.lastTurn ? saved : undefined;
      } catch {
        return undefined; // not written yet
      }
    });
    await srv.close();
    srv = await start();
    assert.equal((await state(id)).status, "idle");
    assert.equal((await state(id2)).status, "closed");
    const before = (await state(id)).usage.turns;
    assert.equal((await post(`/api/sessions/${id}/message`, { text: "ciao di nuovo" })).status, 200);
    await waitFor(async () => {
      const s = await state(id);
      return s.status === "idle" && s.usage.turns > before;
    });
  });

  it("starts a free teach session for a standalone lesson, provisioning courses/lezioni-singole/", async () => {
    fs.rmSync(path.join(root, "courses", "lezioni-singole"), { recursive: true, force: true });
    const res = await post("/api/sessions", { kind: "teach", course: "lezioni-singole", model: "haiku", ankiOptIn: false, target: { mode: "free" }, note: "Trasformata di Fourier" });
    assert.equal(res.status, 200);
    const sid = ((await res.json()) as { id: string }).id;
    await idle(sid);
    assert.equal(fs.existsSync(path.join(root, "courses", "lezioni-singole", "MISSION.md")), true);
    const s = await state(sid);
    assert.equal(s.config.course, "lezioni-singole");
    assert.equal(s.config.target?.mode, "free");
    assert.equal(s.title, "Lezione singola · Trasformata di Fourier");
    const opening = s.items.find((i): i is Extract<ChatItem, { kind: "learner" }> => i.kind === "learner");
    assert.ok(opening);
    assert.match(opening.text, /Trasformata di Fourier/);
    const courses = (await (await fetch(srv.url + "/api/courses")).json()) as { slug: string }[];
    assert.ok(!courses.some((c) => c.slug === "lezioni-singole"), "lezioni-singole stays out of GET /api/courses");
  });

  it("an interrupted turn that never reports a result is given up by the watchdog", async () => {
    const created = await post("/api/sessions", { kind: "practice", course: "demo", model: "haiku" });
    assert.equal(created.status, 200);
    const wid = ((await created.json()) as { id: string }).id;
    await idle(wid);
    // The engine ignores the interrupt and never sends a result: only the 10 s watchdog can end the turn.
    assert.equal((await post(`/api/sessions/${wid}/message`, { text: "FAKE:stubborn" })).status, 200);
    await waitFor(async () => (await state(wid)).items.some((i) => i.kind === "teacher"));
    const started = Date.now();
    assert.equal((await post(`/api/sessions/${wid}/interrupt`)).status, 200);
    await waitFor(async () => (await state(wid)).status === "idle", 20000);
    assert.ok(Date.now() - started >= 9000, "the idle came from the watchdog, not the engine");
    const notices = (await state(wid)).items.filter((i): i is Extract<ChatItem, { kind: "notice" }> => i.kind === "notice");
    assert.equal(notices.filter((n) => n.level === "info" && n.text === "Turno interrotto.").length, 1);
    assert.ok(!notices.some((n) => n.level === "error"), "the watchdog is not an error notice");
  });

  it("a turn cut by a restart comes back as a retryable error", async () => {
    const created = await post("/api/sessions", { kind: "practice", course: "demo", model: "haiku" });
    assert.equal(created.status, 200);
    const rid = ((await created.json()) as { id: string }).id;
    await idle(rid);

    assert.equal((await post(`/api/sessions/${rid}/message`, { text: "FAKE:slow:15" })).status, 200);
    await waitFor(async () => (await state(rid)).status === "running");

    // The cut needs the turn on disk before the process dies: status running and the last turn saved.
    const file = path.join(root, ".learner", "sessions", rid, "state.json");
    await waitFor(() => {
      try {
        const saved = JSON.parse(fs.readFileSync(file, "utf-8"));
        return saved.state?.status === "running" && saved.lastTurn ? saved : undefined;
      } catch {
        return undefined; // not written yet
      }
    });
    await srv.close();
    srv = await start();

    const cut = await state(rid);
    assert.equal(cut.status, "error");
    assert.equal(cut.retryable, true);
    assert.equal(cut.lastError, "Sessione interrotta prima del completamento del turno");
    const list = (await (await fetch(srv.url + "/api/sessions")).json()) as { id: string }[];
    assert.ok(list.some((s) => s.id === rid), "the restarted server lists the saved session");

    const learners = cut.items.filter((i) => i.kind === "learner").length;
    assert.equal((await post(`/api/sessions/${rid}/retry`)).status, 200);
    await waitFor(async () => (await state(rid)).status === "idle", 20000);
    assert.equal((await state(rid)).items.filter((i) => i.kind === "learner").length, learners, "retry adds no learner bubble");
  });

  it("free answer: an explain quiz returns the typed text, refuses quiz and finish until graded, then records the grade", async () => {
    const res = await post("/api/sessions", { kind: "teach", course: "demo", model: "haiku", ankiOptIn: false, target: { mode: "planned", title: "Prima lezione" } });
    assert.equal(res.status, 200);
    const sid = ((await res.json()) as { id: string }).id;
    await idle(sid);

    assert.equal((await post(`/api/sessions/${sid}/message`, {
      text: "FAKE:tool:quiz:" + b64({ kind: "probe", type: "explain", question: "Perché il cielo è blu?", explanation: "Diffusione di Rayleigh." }),
    })).status, 200);
    const w = await waiting(sid);
    const pending = w.items.find((i): i is Extract<ChatItem, { kind: "quiz" }> => i.kind === "quiz" && i.requestId === w.pendingRequestId);
    assert.equal(pending?.input.type, "explain");

    assert.equal((await post(`/api/sessions/${sid}/answer`, {
      requestId: w.pendingRequestId,
      kind: "quiz",
      answer: { selected: [], dontKnow: false, confidence: 70, text: "Per la diffusione della luce" },
    })).status, 200);
    await idle(sid);

    const t1 = await texts(sid);
    assert.match(t1[t1.length - 1].text, /"awaitingGrade":true/);
    assert.match(t1[t1.length - 1].text, /Per la diffusione della luce/);
    const q1 = (await state(sid)).items.filter((i): i is Extract<ChatItem, { kind: "quiz" }> => i.kind === "quiz");
    assert.equal(q1.length, 1);
    assert.equal(q1[0].result?.text, "Per la diffusione della luce");
    assert.equal(q1[0].result?.outcome, undefined);

    const mcq = { kind: "probe", question: "Quanto fa 1+1?", options: [{ label: "1" }, { label: "2" }], correctAnswer: "2", explanation: "Fa 2." };
    assert.equal((await post(`/api/sessions/${sid}/message`, { text: "FAKE:tool:quiz:" + b64(mcq) })).status, 200);
    await idle(sid);
    const t2 = await texts(sid);
    assert.match(t2[t2.length - 1].text, /grade_answer/);
    assert.equal((await state(sid)).items.filter((i) => i.kind === "quiz").length, 1);

    assert.equal((await post(`/api/sessions/${sid}/message`, {
      text: "FAKE:tool:finish_lesson:" + b64({ recordTitle: "r", summary: "s", evidence: "e", implications: "i" }),
    })).status, 200);
    await idle(sid);
    const t3 = await texts(sid);
    assert.match(t3[t3.length - 1].text, /grade_answer/);

    assert.equal((await post(`/api/sessions/${sid}/message`, {
      text: "FAKE:tool:grade_answer:" + b64({ outcome: "partial", diagnosis: "Manca la lunghezza d'onda." }),
    })).status, 200);
    await idle(sid);

    const q2 = (await state(sid)).items.find((i): i is Extract<ChatItem, { kind: "quiz" }> => i.kind === "quiz");
    assert.equal(q2?.result?.outcome, "partial");
    assert.equal(q2?.result?.correct, false);
    assert.equal(q2?.result?.diagnosis, "Manca la lunghezza d'onda.");

    const lines = fs.readFileSync(path.join(root, "courses", "demo", "progress.jsonl"), "utf-8").trim().split("\n");
    const last = JSON.parse(lines[lines.length - 1]) as { outcome?: string; diagnosis?: string };
    assert.equal(last.outcome, "partial");
    assert.equal(last.diagnosis, "Manca la lunghezza d'onda.");
  });

  it("short answer: a right choice after Mostra opzioni is partial with no grade_answer", async () => {
    const res = await post("/api/sessions", { kind: "teach", course: "demo", model: "haiku", ankiOptIn: false, target: { mode: "planned", title: "Prima lezione" } });
    assert.equal(res.status, 200);
    const sid = ((await res.json()) as { id: string }).id;
    await idle(sid);

    assert.equal((await post(`/api/sessions/${sid}/message`, {
      text: "FAKE:tool:quiz:" + b64({
        kind: "probe",
        type: "short-answer",
        question: "Quanto fa 2+2?",
        options: [{ label: "3" }, { label: "4" }],
        correctAnswer: "4",
        explanation: "Fa 4.",
      }),
    })).status, 200);
    const w = await waiting(sid);

    assert.equal((await post(`/api/sessions/${sid}/answer`, {
      requestId: w.pendingRequestId,
      kind: "quiz",
      answer: { selected: ["4"], dontKnow: false, confidence: 60, revealedOptions: true },
    })).status, 200);
    await idle(sid);

    const q = (await state(sid)).items.find((i): i is Extract<ChatItem, { kind: "quiz" }> => i.kind === "quiz");
    assert.equal(q?.result?.outcome, "partial");
    assert.equal(q?.result?.correct, false);

    const lines = fs.readFileSync(path.join(root, "courses", "demo", "progress.jsonl"), "utf-8").trim().split("\n");
    const last = JSON.parse(lines[lines.length - 1]) as { outcome?: string };
    assert.equal(last.outcome, "partial");

    assert.equal((await post(`/api/sessions/${sid}/message`, {
      text: "FAKE:tool:quiz:" + b64({ kind: "probe", question: "Quanto fa 1+1?", options: [{ label: "1" }, { label: "2" }], correctAnswer: "2", explanation: "Fa 2." }),
    })).status, 200);
    const w2 = await waiting(sid);
    assert.equal((await post(`/api/sessions/${sid}/answer`, {
      requestId: w2.pendingRequestId,
      kind: "quiz",
      answer: { selected: ["2"], dontKnow: false, confidence: 80 },
    })).status, 200);
    await idle(sid);
  });

  const lastLedger = () =>
    JSON.parse(fs.readFileSync(path.join(root, "courses", "demo", "progress.jsonl"), "utf-8").trim().split("\n").at(-1)!) as {
      outcome?: string;
      type?: string;
      diagnosis?: string;
    };

  it("ordering: 5/5 correct, 3/5 partial, 2/5 wrong in the ledger; a malformed order is refused", async () => {
    const res = await post("/api/sessions", { kind: "teach", course: "demo", model: "haiku", ankiOptIn: false, target: { mode: "planned", title: "Prima lezione" } });
    assert.equal(res.status, 200);
    const sid = ((await res.json()) as { id: string }).id;
    await idle(sid);

    const quiz = { kind: "probe", type: "ordering", question: "Ordina", steps: ["uno", "due", "tre", "quattro", "cinque"], explanation: "In ordine." };
    assert.equal((await post(`/api/sessions/${sid}/message`, { text: "FAKE:tool:quiz:" + b64(quiz) })).status, 200);
    const w = await waiting(sid);
    const pending = w.items.find((i): i is Extract<ChatItem, { kind: "quiz" }> => i.kind === "quiz" && i.requestId === w.pendingRequestId);
    assert.ok(pending);
    assert.deepEqual([...pending.displayOrder].sort((a, b) => a - b), [0, 1, 2, 3, 4]);
    assert.notDeepEqual(pending.displayOrder, [0, 1, 2, 3, 4]);

    assert.equal((await post(`/api/sessions/${sid}/answer`, {
      requestId: w.pendingRequestId,
      kind: "quiz",
      answer: { selected: [], dontKnow: false, confidence: 60, order: [0, 0, 1, 2, 3] },
    })).status, 400);
    assert.equal((await state(sid)).pendingRequestId, w.pendingRequestId);

    const cases: [number[], "correct" | "partial" | "wrong"][] = [
      [[0, 1, 2, 3, 4], "correct"],
      [[0, 1, 2, 4, 3], "partial"],
      [[0, 1, 3, 4, 2], "wrong"],
    ];
    for (const [idx, [order, outcome]] of cases.entries()) {
      let reqId = w.pendingRequestId;
      if (idx > 0) {
        assert.equal((await post(`/api/sessions/${sid}/message`, { text: "FAKE:tool:quiz:" + b64(quiz) })).status, 200);
        reqId = (await waiting(sid)).pendingRequestId;
      }
      assert.equal((await post(`/api/sessions/${sid}/answer`, {
        requestId: reqId,
        kind: "quiz",
        answer: { selected: [], dontKnow: false, confidence: 60, order },
      })).status, 200);
      await idle(sid);

      const t = await texts(sid);
      assert.match(t[t.length - 1].text, new RegExp(`"outcome":"${outcome}"`));
      const q = (await state(sid)).items.filter((i): i is Extract<ChatItem, { kind: "quiz" }> => i.kind === "quiz").at(-1);
      assert.equal(q?.result?.outcome, outcome);
      assert.equal(q?.result?.correct, outcome === "correct");
      const entry = lastLedger();
      assert.equal(entry.outcome, outcome);
      assert.equal(entry.type, "ordering");
    }
  });

  it("classification: 6/6 correct, 3/6 partial, 2/6 wrong in the ledger", async () => {
    const res = await post("/api/sessions", { kind: "teach", course: "demo", model: "haiku", ankiOptIn: false, target: { mode: "planned", title: "Prima lezione" } });
    assert.equal(res.status, 200);
    const sid = ((await res.json()) as { id: string }).id;
    await idle(sid);

    const quiz = {
      kind: "probe",
      type: "classification",
      question: "Pari o dispari?",
      categories: ["Pari", "Dispari"],
      cases: [
        { text: "2", category: "Pari" },
        { text: "4", category: "Pari" },
        { text: "6", category: "Pari" },
        { text: "1", category: "Dispari" },
        { text: "3", category: "Dispari" },
        { text: "5", category: "Dispari" },
      ],
      explanation: "Divisibile per 2.",
    };
    assert.equal((await post(`/api/sessions/${sid}/message`, { text: "FAKE:tool:quiz:" + b64(quiz) })).status, 200);
    const w = await waiting(sid);

    assert.equal((await post(`/api/sessions/${sid}/answer`, {
      requestId: w.pendingRequestId,
      kind: "quiz",
      answer: { selected: [], dontKnow: false, confidence: 60, assignments: ["Primo", "Pari", "Pari", "Dispari", "Dispari", "Dispari"] },
    })).status, 400);
    assert.equal((await state(sid)).pendingRequestId, w.pendingRequestId);

    const cases: [string[], "correct" | "partial" | "wrong"][] = [
      [["Pari", "Pari", "Pari", "Dispari", "Dispari", "Dispari"], "correct"],
      [["Pari", "Pari", "Pari", "Pari", "Pari", "Pari"], "partial"],
      [["Dispari", "Dispari", "Pari", "Pari", "Pari", "Dispari"], "wrong"],
    ];
    for (const [idx, [assignments, outcome]] of cases.entries()) {
      let reqId = w.pendingRequestId;
      if (idx > 0) {
        assert.equal((await post(`/api/sessions/${sid}/message`, { text: "FAKE:tool:quiz:" + b64(quiz) })).status, 200);
        reqId = (await waiting(sid)).pendingRequestId;
      }
      assert.equal((await post(`/api/sessions/${sid}/answer`, {
        requestId: reqId,
        kind: "quiz",
        answer: { selected: [], dontKnow: false, confidence: 60, assignments },
      })).status, 200);
      await idle(sid);

      const t = await texts(sid);
      assert.match(t[t.length - 1].text, new RegExp(`"outcome":"${outcome}"`));
      const q = (await state(sid)).items.filter((i): i is Extract<ChatItem, { kind: "quiz" }> => i.kind === "quiz").at(-1);
      assert.equal(q?.result?.outcome, outcome);
      assert.equal(q?.result?.correct, outcome === "correct");
      const entry = lastLedger();
      assert.equal(entry.outcome, outcome);
      assert.equal(entry.type, "classification");
    }
  });

  it("fill-in: the typed blanks go to the tutor and grade_answer settles them", async () => {
    const res = await post("/api/sessions", { kind: "teach", course: "demo", model: "haiku", ankiOptIn: false, target: { mode: "planned", title: "Prima lezione" } });
    assert.equal(res.status, 200);
    const sid = ((await res.json()) as { id: string }).id;
    await idle(sid);

    assert.equal((await post(`/api/sessions/${sid}/message`, {
      text: "FAKE:tool:quiz:" + b64({
        kind: "probe",
        type: "fill-in",
        question: "Completa",
        text: "La luce si ___ per la ___.",
        blanks: ["diffonde", "lunghezza d'onda"],
        explanation: "Rayleigh.",
      }),
    })).status, 200);
    const w = await waiting(sid);

    assert.equal((await post(`/api/sessions/${sid}/answer`, {
      requestId: w.pendingRequestId,
      kind: "quiz",
      answer: { selected: [], dontKnow: false, confidence: 70, blanks: ["sparpaglia", "lunghezza d'onda"] },
    })).status, 200);
    await idle(sid);

    const t1 = await texts(sid);
    assert.match(t1[t1.length - 1].text, /"blanks":\["sparpaglia","lunghezza d'onda"\]/);
    assert.match(t1[t1.length - 1].text, /"awaitingGrade":true/);
    const q1 = (await state(sid)).items.filter((i): i is Extract<ChatItem, { kind: "quiz" }> => i.kind === "quiz");
    assert.equal(q1.length, 1);
    assert.equal(q1[0].result?.outcome, undefined);

    const mcq = { kind: "probe", question: "Quanto fa 1+1?", options: [{ label: "1" }, { label: "2" }], correctAnswer: "2", explanation: "Fa 2." };
    assert.equal((await post(`/api/sessions/${sid}/message`, { text: "FAKE:tool:quiz:" + b64(mcq) })).status, 200);
    await idle(sid);
    const t2 = await texts(sid);
    assert.match(t2[t2.length - 1].text, /grade_answer/);
    assert.equal((await state(sid)).items.filter((i) => i.kind === "quiz").length, 1);

    assert.equal((await post(`/api/sessions/${sid}/message`, {
      text: "FAKE:tool:grade_answer:" + b64({ outcome: "correct", diagnosis: "Sinonimo accettato." }),
    })).status, 200);
    await idle(sid);

    const q2 = (await state(sid)).items.find((i): i is Extract<ChatItem, { kind: "quiz" }> => i.kind === "quiz");
    assert.equal(q2?.result?.outcome, "correct");
    assert.equal(q2?.result?.correct, true);
    assert.equal(q2?.result?.diagnosis, "Sinonimo accettato.");

    const entry = lastLedger();
    assert.equal(entry.outcome, "correct");
    assert.equal(entry.type, "fill-in");
    assert.equal(entry.diagnosis, "Sinonimo accettato.");
  });

  it("a quiz with 9 steps is refused with a clear error and shows no card", async () => {
    const res = await post("/api/sessions", { kind: "teach", course: "demo", model: "haiku", ankiOptIn: false, target: { mode: "planned", title: "Prima lezione" } });
    assert.equal(res.status, 200);
    const sid = ((await res.json()) as { id: string }).id;
    await idle(sid);

    assert.equal((await post(`/api/sessions/${sid}/message`, {
      text: "FAKE:tool:quiz:" + b64({
        kind: "probe",
        type: "ordering",
        question: "Troppi passi",
        steps: ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"],
        explanation: "Troppi.",
      }),
    })).status, 200);
    await idle(sid);

    const t = await texts(sid);
    assert.match(t[t.length - 1].text, /steps: Too big: expected array to have <=8 items/);
    assert.equal((await state(sid)).items.filter((i) => i.kind === "quiz").length, 0);
  });

  it("a session saved before free answers loads with its quiz cards unchanged", async () => {
    const legacyDir = path.join(root, ".learner", "sessions", "legacy-quiz");
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyItems = [
      {
        id: "req:legacy-1",
        at: "2026-01-01T00:00:00Z",
        kind: "quiz",
        requestId: "legacy-1",
        displayOrder: [1, 0],
        input: {
          kind: "probe",
          question: "Quanto fa 1+1?",
          options: [{ label: "2" }, { label: "3" }],
          explanation: "Fa 2.",
          correctAnswer: "2",
        },
        result: { selected: ["2"], dontKnow: false, confidence: 80, correct: true },
      },
    ];
    fs.writeFileSync(
      path.join(legacyDir, "state.json"),
      JSON.stringify({
        state: {
          id: "legacy-quiz",
          config: { kind: "teach", course: "demo" },
          title: "Vecchia sessione",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:01Z",
          status: "idle",
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, turns: 1 },
          items: legacyItems,
          pendingRequestId: null,
          plan: null,
          exercises: [],
        },
        provider: "claude",
        canRetry: false,
      }),
    );

    await srv.close();
    srv = await start();
    const loaded = await state("legacy-quiz");
    assert.deepEqual(loaded.items, legacyItems);
  });
});
