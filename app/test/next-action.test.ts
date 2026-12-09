import { test } from "node:test";
import assert from "node:assert/strict";
import { actionView, findOpenSession, lessonSubtext, nextAction, recommend, type NextAction } from "../web/src/next-action.ts";
import type { CourseLesson, CourseOverview, SessionConfig, SessionSummary } from "../shared/protocol.ts";

const taught = (title: string, inProgress = false): CourseLesson => ({ title, slug: title, lessonPath: `courses/c/lessons/${title}.html`, inProgress });
const todo = (title: string): CourseLesson => ({ title, slug: title });
const course = (lessons: CourseLesson[], orphans: CourseLesson[] = []): CourseOverview => ({
  slug: "c", title: "Corso", lessons, orphans, hasExercises: false, hasMission: true,
});

test("lesson in progress wins over the next planned one", () => {
  const a = nextAction(course([taught("A"), taught("B", true), todo("C")]));
  assert.equal(a.kind, "continue");
  assert.equal(a.heading, "Continua");
  assert.equal(a.lessonTitle, "B");
  assert.deepEqual(a.config.target, { mode: "existing", lessonPath: "courses/c/lessons/B.html" });
});

test("an in-progress orphan is continued too", () => {
  const a = nextAction(course([todo("A")], [taught("X", true)]));
  assert.equal(a.kind, "continue");
  assert.equal(a.heading, "Continua");
  assert.equal(a.lessonTitle, "X");
});

test("first planned lesson not taught, numbered by plan position", () => {
  const a = nextAction(course([taught("A"), todo("B"), todo("C")]));
  assert.equal(a.kind, "start");
  assert.equal(a.heading, "Inizia la lezione 2");
  assert.equal(a.lessonTitle, "B");
  assert.deepEqual(a.config, { kind: "teach", course: "c", target: { mode: "planned", title: "B" } });
});

test("everything taught (or nothing planned): plan the next lessons", () => {
  for (const c of [course([taught("A")]), course([])]) {
    const a = nextAction(c);
    assert.equal(a.kind, "plan");
    assert.equal(a.heading, "Pianifica le prossime lezioni");
    assert.equal(a.lessonTitle, undefined);
    assert.deepEqual(a.config, { kind: "plan", course: "c", chapterTitle: "Corso" });
  }
});

test("recommend: anki loading, offline or 0 due -> lesson", () => {
  const start: NextAction = { kind: "start", heading: "Inizia", lessonTitle: "B", config: planned };
  assert.equal(recommend(start, undefined), "lesson");
  assert.equal(recommend(start, { online: false, due: 9 }), "lesson");
  assert.equal(recommend(start, { online: true, due: 0 }), "lesson");
});

test("recommend: due 1 with start or plan -> review", () => {
  const start: NextAction = { kind: "start", heading: "Inizia", lessonTitle: "B", config: planned };
  const plan: NextAction = { kind: "plan", heading: "Pianifica", config: { kind: "plan", course: "c" } };
  assert.equal(recommend(start, { online: true, due: 1 }), "review");
  assert.equal(recommend(plan, { online: true, due: 1 }), "review");
});

test("recommend: continue + due <= 5 -> lesson; continue + due 6 -> review", () => {
  const cont: NextAction = { kind: "continue", heading: "Continua", lessonTitle: "B", config: planned };
  assert.equal(recommend(cont, { online: true, due: 5 }), "lesson");
  assert.equal(recommend(cont, { online: true, due: 6 }), "review");
});

const sess = (config: SessionConfig, status: SessionSummary["status"] = "idle", lessonPath?: string): SessionSummary => ({
  id: "s1", config, title: "t", createdAt: "", updatedAt: "", status, lessonPath, usage: {} as SessionSummary["usage"],
});
const planned: SessionConfig = { kind: "teach", course: "c", target: { mode: "planned", title: "B" } };

test("findOpenSession: same planned title or same lesson file is reused, closed or other course is not", () => {
  assert.equal(findOpenSession([sess(planned)], planned)?.id, "s1");
  assert.equal(findOpenSession([sess(planned, "closed")], planned), undefined);
  assert.equal(findOpenSession([sess({ ...planned, course: "d" })], planned), undefined);
  const existing: SessionConfig = { kind: "teach", course: "c", target: { mode: "existing", lessonPath: "courses/c/lessons/B.html" } };
  assert.equal(findOpenSession([sess(planned, "running", "courses/c/lessons/B.html")], existing)?.id, "s1");
  assert.equal(findOpenSession([sess(planned)], { kind: "teach", course: "c", target: { mode: "free" } }), undefined);
});

test("actionView: small backlog on in-progress lesson keeps Continua first with quiet Ripasso alt", () => {
  const next = nextAction(course([taught("A"), taught("B", true), todo("C")]));
  assert.deepEqual(actionView(next, { online: true, due: 3, learning: 0, deckExists: true }), {
    rec: "lesson",
    primary: "Continua · B",
    alt: "oppure Ripasso · 3 card",
    ankiNote: undefined,
  });
});

test("actionView: large backlog (due + learning) puts Ripasso first with quiet Continua alt", () => {
  const next = nextAction(course([taught("A"), taught("B", true), todo("C")]));
  assert.deepEqual(actionView(next, { online: true, due: 10, learning: 2, deckExists: true }), {
    rec: "review",
    primary: "Ripasso · 12 card",
    alt: "oppure Continua · B",
  });
});

test("actionView: planned lesson with any due puts Ripasso first", () => {
  const next = nextAction(course([taught("A"), todo("B")]));
  assert.deepEqual(actionView(next, { online: true, due: 1, learning: 0, deckExists: true }), {
    rec: "review",
    primary: "Ripasso · 1 card",
    alt: "oppure Inizia la lezione 2 · B",
  });
});

test("actionView: plan kind and Anki unavailable / empty / loading states", () => {
  const plan = nextAction(course([taught("A")]));
  assert.deepEqual(actionView(plan, { online: false }), {
    rec: "lesson",
    primary: "Pianifica le prossime lezioni",
    alt: undefined,
    ankiNote: "Apri Anki per ripassare",
  });
  assert.deepEqual(actionView(plan, { online: true, due: 0, deckExists: false }), {
    rec: "lesson",
    primary: "Pianifica le prossime lezioni",
    alt: undefined,
    ankiNote: "Nessuna card ancora",
  });
  assert.deepEqual(actionView(plan, { online: true, due: 0, learning: 0, deckExists: true }), {
    rec: "lesson",
    primary: "Pianifica le prossime lezioni",
    alt: undefined,
    ankiNote: "Niente da ripassare ora",
  });
  assert.deepEqual(actionView(plan, undefined), {
    rec: "lesson",
    primary: "Pianifica le prossime lezioni",
    alt: undefined,
    ankiNote: undefined,
  });
});

test("lessonSubtext: formats start, continue, plan and optional lastStudied date", () => {
  const startCourse = course([taught("A"), todo("B"), todo("C")]);
  assert.equal(lessonSubtext(startCourse, nextAction(startCourse)), "Lezione 2 di 3 · 1 fatte");

  const contCourse = course([taught("A"), taught("B", true)]);
  assert.equal(lessonSubtext(contCourse, nextAction(contCourse)), "Lezione 2 di 2 · 1 fatte");

  const planCourse = course([taught("A")]);
  assert.equal(lessonSubtext(planCourse, nextAction(planCourse)), "1/1 lezioni fatte");
  assert.equal(
    lessonSubtext(planCourse, nextAction(planCourse), "2026-10-28T12:00:00.000Z"),
    "1/1 lezioni fatte · ultimo studio 28 ottobre",
  );

  const orphanCourse = course([taught("A")], [taught("X", true)]);
  assert.equal(lessonSubtext(orphanCourse, nextAction(orphanCourse)), "1/1 fatte");
});

test("actionView: newCards do not create a backlog and SMALL_BACKLOG boundary sums due + learning", () => {
  const cont = nextAction(course([taught("A"), taught("B", true)]));
  assert.deepEqual(actionView(cont, { online: true, due: 0, learning: 0, newCards: 7, deckExists: true }), {
    rec: "lesson",
    primary: "Continua · B",
    alt: undefined,
    ankiNote: "Niente da ripassare ora",
  });
  assert.deepEqual(actionView(cont, { online: true, due: 3, learning: 2, deckExists: true }), {
    rec: "lesson",
    primary: "Continua · B",
    alt: "oppure Ripasso · 5 card",
    ankiNote: undefined,
  });
  assert.deepEqual(actionView(cont, { online: true, due: 4, learning: 2, deckExists: true }), {
    rec: "review",
    primary: "Ripasso · 6 card",
    alt: "oppure Continua · B",
  });
});
