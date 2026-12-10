// Unit tests for breadcrumbSegments(): route + shared data → clickable top-bar path segments.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CourseLesson, CourseOverview, SessionSummary } from "../shared/protocol.ts";
import { breadcrumbSegments, type PathData } from "../web/src/shell/breadcrumb.ts";

const demoCourse: CourseOverview = {
  slug: "demo",
  title: "Demo",
  lessons: [
    {
      title: "Il primo passo",
      slug: "il-primo-passo",
      lessonPath: "courses/demo/lessons/01-il-primo-passo.html",
    },
  ],
  orphans: [
    {
      title: "Lezione orfana",
      slug: "orfana",
      lessonPath: "courses/demo/lessons/99-orfana.html",
    },
  ],
  hasExercises: true,
  hasMission: true,
};

const standaloneLesson: CourseLesson = {
  title: "Entropia di Shannon",
  slug: "entropia",
  lessonPath: "courses/lezioni-singole/lessons/0002-entropia.html",
};

const sessionWithCourse = {
  id: "s1",
  title: "Sessione uno",
  config: { kind: "teach", course: "demo" },
} as SessionSummary;

const sessionStandalone = {
  id: "s2",
  title: "Sessione libera",
  config: { kind: "teach", course: "lezioni-singole" },
} as SessionSummary;

const sessionNoCourse = {
  id: "s3",
  title: "Sessione senza corso",
  config: { kind: "plan", course: "" },
} as SessionSummary;

const data: PathData = {
  courses: [demoCourse],
  standaloneLessons: [standaloneLesson],
  sessions: [sessionWithCourse, sessionStandalone, sessionNoCourse],
};

test("home route returns only Proxi linking to #/", () => {
  assert.deepEqual(breadcrumbSegments({ name: "home" }, data), [{ label: "Proxi", href: "#/" }]);
});

test("course route uses course title for known slug and falls back to slug when unknown", () => {
  assert.deepEqual(breadcrumbSegments({ name: "course", slug: "demo" }, data), [
    { label: "Proxi", href: "#/" },
    { label: "Demo" },
  ]);
  assert.deepEqual(breadcrumbSegments({ name: "course", slug: "altro" }, data), [
    { label: "Proxi", href: "#/" },
    { label: "altro" },
  ]);
});

test("lesson route prefers leaf, falls back to data title, then file slug", () => {
  const path = "courses/demo/lessons/01-il-primo-passo.html";
  assert.deepEqual(breadcrumbSegments({ name: "lesson", path }, data, "Titolo live"), [
    { label: "Proxi", href: "#/" },
    { label: "Demo", href: "#/c/demo" },
    { label: "Titolo live" },
  ]);
  assert.deepEqual(breadcrumbSegments({ name: "lesson", path }, data), [
    { label: "Proxi", href: "#/" },
    { label: "Demo", href: "#/c/demo" },
    { label: "Il primo passo" },
  ]);
  assert.deepEqual(breadcrumbSegments({ name: "lesson", path: "courses/demo/lessons/02-x.html" }, data), [
    { label: "Proxi", href: "#/" },
    { label: "Demo", href: "#/c/demo" },
    { label: "02-x" },
  ]);
  assert.deepEqual(breadcrumbSegments({ name: "lesson", path: "courses/demo/lessons/99-orfana.html" }, data), [
    { label: "Proxi", href: "#/" },
    { label: "Demo", href: "#/c/demo" },
    { label: "Lezione orfana" },
  ]);
  assert.deepEqual(breadcrumbSegments({ name: "lesson", path: "other/03-fuori.html" }, data), [
    { label: "Proxi", href: "#/" },
    { label: "03-fuori" },
  ]);
});

test("reference route prefixes Sintesi: with leaf or file slug fallback", () => {
  const path = "courses/demo/reference/sintesi.html";
  assert.deepEqual(breadcrumbSegments({ name: "reference", path }, data, "Vettori"), [
    { label: "Proxi", href: "#/" },
    { label: "Demo", href: "#/c/demo" },
    { label: "Sintesi: Vettori" },
  ]);
  assert.deepEqual(breadcrumbSegments({ name: "reference", path }, data), [
    { label: "Proxi", href: "#/" },
    { label: "Demo", href: "#/c/demo" },
    { label: "Sintesi: sintesi" },
  ]);
  assert.deepEqual(breadcrumbSegments({ name: "reference", path: "standalone/sintesi.html" }, data, "Nota"), [
    { label: "Proxi", href: "#/" },
    { label: "Sintesi: Nota" },
  ]);
});

test("standalone lesson shows plain-text Lezioni singole middle with no href", () => {
  assert.deepEqual(
    breadcrumbSegments({ name: "lesson", path: "courses/lezioni-singole/lessons/0002-entropia.html" }, data),
    [
      { label: "Proxi", href: "#/" },
      { label: "Lezioni singole" },
      { label: "Entropia di Shannon" },
    ],
  );
});

test("exercise route without session uses course middle and exercise slug when leaf is absent", () => {
  assert.deepEqual(breadcrumbSegments({ name: "exercise", course: "demo", exercise: "01-vettori" }, data), [
    { label: "Proxi", href: "#/" },
    { label: "Demo", href: "#/c/demo" },
    { label: "01-vettori" },
  ]);
  assert.deepEqual(
    breadcrumbSegments({ name: "exercise", course: "demo", exercise: "01-vettori" }, data, "Somma di vettori"),
    [
      { label: "Proxi", href: "#/" },
      { label: "Demo", href: "#/c/demo" },
      { label: "Somma di vettori" },
    ],
  );
});

test("exercise route with sessionId links middle to session and falls back to id when unknown", () => {
  assert.deepEqual(
    breadcrumbSegments({ name: "exercise", course: "demo", exercise: "01-vettori", sessionId: "s1" }, data),
    [
      { label: "Proxi", href: "#/" },
      { label: "Sessione uno", href: "#/s/s1" },
      { label: "01-vettori" },
    ],
  );
  assert.deepEqual(
    breadcrumbSegments({ name: "exercise", course: "demo", exercise: "01-vettori", sessionId: "s-missing" }, data),
    [
      { label: "Proxi", href: "#/" },
      { label: "s-missing", href: "#/s/s-missing" },
      { label: "01-vettori" },
    ],
  );
});

test("session route handles course, empty course, unloaded session, and lezioni-singole", () => {
  assert.deepEqual(breadcrumbSegments({ name: "session", id: "s1" }, data), [
    { label: "Proxi", href: "#/" },
    { label: "Demo", href: "#/c/demo" },
    { label: "Sessione uno" },
  ]);
  assert.deepEqual(breadcrumbSegments({ name: "session", id: "s3" }, data), [
    { label: "Proxi", href: "#/" },
    { label: "Sessione senza corso" },
  ]);
  assert.deepEqual(breadcrumbSegments({ name: "session", id: "s-unknown" }, data), [
    { label: "Proxi", href: "#/" },
    { label: "s-unknown" },
  ]);
  assert.deepEqual(breadcrumbSegments({ name: "session", id: "s2" }, data), [
    { label: "Proxi", href: "#/" },
    { label: "Lezioni singole" },
    { label: "Sessione libera" },
  ]);
});

test("anki guide route: Proxi › Come configurare Anki", () => {
  assert.deepEqual(breadcrumbSegments({ name: "ankiGuide" }, data), [
    { label: "Proxi", href: "#/" },
    { label: "Come configurare Anki" },
  ]);
});
