// The one primary action of a course page. Pure: no I/O, easy to test (app/test/next-action.test.ts).
import type { AnkiStatusResponse, CourseLesson, CourseOverview, SessionConfig, SessionSummary } from "../../shared/protocol.ts";

export interface NextAction {
  kind: "continue" | "start" | "plan";
  /** Short action name: "Continua" | "Inizia la lezione N" | "Pianifica le prossime lezioni". */
  heading: string;
  /** Full lesson title (never truncated), absent for "plan". */
  lessonTitle?: string;
  /** Session to create when the learner clicks (model is left to the server: settings.teacherModel). */
  config: SessionConfig;
}

export function nextAction(course: CourseOverview): NextAction {
  const progress = (l: CourseLesson) => !!l.lessonPath && !!l.inProgress;
  const going = course.lessons.find(progress) ?? course.orphans.find(progress);
  if (going)
    return {
      kind: "continue",
      heading: "Continua",
      lessonTitle: going.title,
      config: { kind: "teach", course: course.slug, target: { mode: "existing", lessonPath: going.lessonPath! } },
    };
  const i = course.lessons.findIndex((l) => !l.lessonPath);
  if (i >= 0)
    return {
      kind: "start",
      heading: `Inizia la lezione ${i + 1}`,
      lessonTitle: course.lessons[i].title,
      config: { kind: "teach", course: course.slug, target: { mode: "planned", title: course.lessons[i].title } },
    };
  return {
    kind: "plan",
    heading: "Pianifica le prossime lezioni",
    config: { kind: "plan", course: course.slug, chapterTitle: course.title },
  };
}

/** Backlog at or below which an in-progress lesson still comes first. */
export const SMALL_BACKLOG = 5;

export type Recommended = "lesson" | "review";

/** Which action the course page's primary button offers. anki undefined = still loading. */
export function recommend(next: NextAction, anki?: { online: boolean; due?: number }): Recommended {
  const due = anki?.online ? anki.due ?? 0 : 0;
  if (due === 0) return "lesson";
  if (next.kind === "continue" && due <= SMALL_BACKLOG) return "lesson";
  return "review";
}

export interface ActionView {
  rec: Recommended;
  /** Full text of the filled button. */
  primary: string;
  /** Quiet alternative ("oppure …"), absent when Ripasso cannot be offered. */
  alt?: string;
  /** Anki state for the muted line when the lesson is recommended and Ripasso is not actionable. */
  ankiNote?: string;
}

export function lessonLabel(next: NextAction): string {
  return next.lessonTitle ? `${next.heading} · ${next.lessonTitle}` : next.heading;
}

export function actionView(next: NextAction, anki?: AnkiStatusResponse): ActionView {
  // Anki's due today = review + learning; new cards are not a backlog
  const due = (anki?.due ?? 0) + (anki?.learning ?? 0);
  const reviewable = !!anki?.online && anki.deckExists !== false && due > 0;
  const rec = reviewable ? recommend(next, { online: true, due }) : "lesson";
  const review = `Ripasso · ${due} card`;
  if (rec === "review") return { rec, primary: review, alt: "oppure " + lessonLabel(next) };
  const ankiNote =
    anki === undefined
      ? undefined
      : !anki.online
        ? "Apri Anki per ripassare"
        : anki.deckExists === false
          ? "Nessuna card ancora"
          : due === 0
            ? "Niente da ripassare ora"
            : undefined;
  return { rec, primary: lessonLabel(next), alt: reviewable ? "oppure " + review : undefined, ankiNote };
}

export function lessonSubtext(course: CourseOverview, next: NextAction, lastStudied?: string): string {
  const done = course.lessons.filter((l) => l.lessonPath && !l.inProgress).length;
  let text: string;
  if (next.kind === "plan") {
    text = `${done}/${course.lessons.length} lezioni fatte`;
  } else if (next.kind === "start") {
    const i = course.lessons.findIndex((l) => !l.lessonPath);
    const n = i >= 0 ? i + 1 : 1;
    text = `Lezione ${n} di ${course.lessons.length} · ${done} fatte`;
  } else {
    const progress = (l: CourseLesson) => !!l.lessonPath && !!l.inProgress;
    const going = course.lessons.find(progress);
    if (going) {
      const n = course.lessons.indexOf(going) + 1;
      text = `Lezione ${n} di ${course.lessons.length} · ${done} fatte`;
    } else {
      text = `${done}/${course.lessons.length} fatte`;
    }
  }
  if (lastStudied) text += " · ultimo studio " + new Date(lastStudied).toLocaleDateString("it-IT", { day: "numeric", month: "long" });
  return text;
}

/** A live (not closed) teach session already working on the same course + target, so the primary action resumes it
 *  instead of spawning a second claude process on the same lesson. Only teach sessions are matched. */
export function findOpenSession(sessions: SessionSummary[], config: SessionConfig): SessionSummary | undefined {
  const t = config.target;
  if (config.kind !== "teach" || !t || t.mode === "free") return undefined;
  return sessions.find((s) => {
    if (s.status === "closed" || s.config.kind !== "teach" || s.config.course !== config.course) return false;
    const st = s.config.target;
    if (t.mode === "existing") return s.lessonPath === t.lessonPath || (st?.mode === "existing" && st.lessonPath === t.lessonPath);
    return st?.mode === "planned" && st.title === t.title;
  });
}

export function courseOfPath(path: string): string | undefined {
  return /^courses\/([^/]+)\//.exec(path)?.[1];
}

/** Optimistically counts a lesson finished in this session as done before /api/courses catches up. */
export function markLessonDone(course: CourseOverview, lessonPath?: string): CourseOverview {
  if (!lessonPath) return course;
  const file = (lessonPath.split("/").pop() ?? lessonPath).replace(/\.html$/, "").replace(/^\d+-/, "");
  let matched = false;
  const mark = (l: CourseLesson): CourseLesson => {
    if (matched) return l;
    if (l.lessonPath === lessonPath || (!l.lessonPath && l.slug === file)) {
      matched = true;
      return { ...l, lessonPath, inProgress: false };
    }
    return l;
  };
  return { ...course, lessons: course.lessons.map(mark), orphans: course.orphans.map(mark) };
}

export function deckReviewLabel(totals?: { due: number; learning: number }): string | undefined {
  const n = (totals?.due ?? 0) + (totals?.learning ?? 0);
  return n > 0 ? `Ripasso · ${n} card` : undefined;
}
