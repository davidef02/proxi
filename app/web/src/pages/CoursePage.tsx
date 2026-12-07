// #/c/<course>: destination, the one primary action (NextAction), Da rinforzare, lessons, then closed accordions: Fuori dal piano, Esercizi. Lezione libera / Riorganizza corso / Esercizi live in the top bar's "⋯" menu.
import { Check, ChevronRight, CircleDashed, CircleDot } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api.ts";
import { NextAction } from "../components/NextAction.tsx";
import { usePopoverDismiss } from "../map/dismiss.ts";
import { nextAction } from "../next-action.ts";
import { exerciseHref, lessonHref, referenceHref } from "../router.ts";
import { TopBarSlot } from "../shell/TopBarSlot.tsx";
import { useData } from "../shell/data.tsx";
import { useSessionStarter } from "../shell/start.ts";
import type {
  CourseLesson,
  CourseOverview,
  ExerciseInfo,
  MapNode,
  SessionConfig,
} from "../../../shared/protocol.ts";

const link = "inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground";
const sectionLabel = "text-[11px] text-muted-foreground";
const menuItem = "flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-foreground hover:bg-accent disabled:opacity-50";

// no state: the browser opens and closes it
function Fold({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="group mt-8">
      <summary className="flex list-none items-center gap-1.5 py-1 hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight size={13} aria-hidden className="shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
        <span className={sectionLabel}>{title}</span>
      </summary>
      <div className="mt-2">{children}</div>
    </details>
  );
}

function LessonRow({ l, n }: { l: CourseLesson; n?: number }) {
  const taught = !!l.lessonPath;
  const Icon = !taught ? CircleDashed : l.inProgress ? CircleDot : Check;
  return (
    <li className={`flex items-start gap-3 py-2.5 ${taught ? "" : "text-muted-foreground"}`}>
      <span className="w-5 shrink-0 pt-0.5 text-right text-xs tabular-nums text-muted-foreground">{n ?? ""}</span>
      <Icon size={13} aria-hidden className={`mt-1 shrink-0 ${taught ? (l.inProgress ? "text-warn" : "text-good") : "text-muted-foreground"}`} />
      <span className="min-w-0 flex-1 font-prose text-[15px] leading-snug break-words">{l.title}</span>
      <span className="w-16 shrink-0 pt-0.5 text-right text-[11px] text-muted-foreground">
        {l.inProgress ? "in corso" : taught ? "fatta" : "da fare"}
      </span>
      <span className="flex w-40 shrink-0 justify-end gap-3 pt-0.5">
        {l.lessonPath && <a className={link} href={lessonHref(l.lessonPath)}>Lezione</a>}
        {l.referencePath && <a className={link} href={referenceHref(l.referencePath)}>Sintesi</a>}
      </span>
    </li>
  );
}

function Reinforce({ nodes }: { nodes: MapNode[] }) {
  const shaky = nodes.filter((n) => n.status === "shaky");
  if (shaky.length === 0) return null;
  return (
    <section data-testid="reinforce" className="mt-10">
      <h2 className={`mb-1 ${sectionLabel}`}>Da rinforzare</h2>
      <ul className="divide-y divide-hairline border-y border-hairline">
        {shaky.map((n) => (
          <li key={n.key} className="flex items-baseline justify-between gap-3 py-2">
            <a
              className="min-w-0 flex-1 text-[13px] text-foreground hover:underline break-words"
              href={lessonHref(n.lessonPath, n.nodeId)}
            >
              {n.title}
            </a>
            <span className="shrink-0 text-xs text-muted-foreground">Lezione {n.lessonNumber}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Exercises({ course, hasExercises }: { course: string; hasExercises: boolean }) {
  const [list, setList] = useState<ExerciseInfo[]>([]);
  useEffect(() => {
    // empty until the fetch lands, so no stale list shows
    setList([]);
    if (!hasExercises) return;
    let live = true;
    api.exercises(course)
      .then((res) => {
        if (live) setList(res);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [course, hasExercises]);

  // gate on the fetched list, not hasExercises: the flag can be true with nothing on disk
  if (!list.length) return null;
  return (
    <Fold title={`Esercizi (${list.length})`}>
      <p className="mb-3 text-xs text-muted-foreground">
        Chiedi esercizi o lasciali scegliere al teacher: usa lezioni e card Anki del corso.
      </p>
      <ul className="divide-y divide-hairline border-y border-hairline">
        {list.map((e) => (
          <li key={e.name} className="flex items-start gap-3 py-2">
            <a className="min-w-0 flex-1 text-[13px] hover:underline break-words" href={exerciseHref(course, e.name)}>
              {e.name}
            </a>
            {e.final && <span className="shrink-0 text-[10px] text-warn">finale</span>}
          </li>
        ))}
      </ul>
    </Fold>
  );
}

function CourseMenu({ course, showReplan, busy, onPick }: { course: CourseOverview; showReplan: boolean; busy: boolean; onPick(config: SessionConfig): void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  usePopoverDismiss(ref, open, close);

  const pick = (config: SessionConfig) => {
    setOpen(false);
    onPick(config);
  };

  return (
    <TopBarSlot>
      <div ref={ref} className="relative">
        <button
          type="button"
          aria-label="Altre azioni del corso"
          title="Altre azioni del corso"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="rounded px-1.5 py-0.5 text-sm leading-none text-muted-foreground hover:bg-accent/60 hover:text-foreground"
        >
          ⋯
        </button>
        {open && (
          <div
            role="menu"
            aria-label="Azioni del corso"
            className="absolute right-0 top-full z-50 mt-1 min-w-44 rounded-lg border border-border bg-card p-1 text-xs shadow-xl"
          >
            <button
              type="button"
              role="menuitem"
              autoFocus
              disabled={busy}
              className={menuItem}
              onClick={() => pick({ kind: "teach", course: course.slug, target: { mode: "free" } })}
            >
              Lezione libera
            </button>
            {showReplan && (
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                className={menuItem}
                onClick={() => pick({ kind: "plan", course: course.slug, chapterTitle: course.title })}
              >
                Riorganizza corso
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              data-testid="exercises-action"
              disabled={busy}
              className={menuItem}
              onClick={() => pick({ kind: "practice", course: course.slug, practiceNodes: [] })}
            >
              Esercizi
            </button>
          </div>
        )}
      </div>
    </TopBarSlot>
  );
}

export function CoursePage({ slug }: { slug: string }) {
  const { courses, error } = useData();
  const [courseNodes, setCourseNodes] = useState<MapNode[]>([]);
  const menu = useSessionStarter();
  const course: CourseOverview | undefined = courses?.find((c) => c.slug === slug);

  useEffect(() => {
    if (!course) return;
    let active = true;
    const load = () => {
      api.map()
        .then((m) => {
          if (active) setCourseNodes(m.nodes.filter((n) => n.course === course.slug));
        })
        .catch(() => {});
      api.ankiImport(course.slug)
        .then((res) => {
          if (active && res.imported > 0) {
            api.map()
              .then((m) => {
                if (active) setCourseNodes(m.nodes.filter((n) => n.course === course.slug));
              })
              .catch(() => {});
          }
        })
        .catch(() => undefined);
    };
    load();
    window.addEventListener("focus", load);
    return () => {
      active = false;
      window.removeEventListener("focus", load);
    };
  }, [course?.slug]);

  if (!course)
    return (
      <p className="p-8 text-xs text-muted-foreground" role={error ? "alert" : "status"}>
        {error ? `Non riesco a caricare i corsi: ${error}` : courses ? "Corso non trovato." : "Caricamento…"}
      </p>
    );

  const dates = courseNodes.map((n) => n.lastAt).filter((d): d is string => !!d);
  const lastStudied = dates.length ? dates.reduce((a, b) => (a > b ? a : b)) : undefined;

  return (
    <div className="mx-auto w-full max-w-3xl px-8 py-10">
      <h1 className="font-prose text-[26px] font-semibold leading-tight">{course.title}</h1>
      {course.destination && <p className="mt-2 max-w-[60ch] font-prose text-[15px] leading-relaxed text-muted-foreground">{course.destination}</p>}

      <NextAction course={course} lastStudied={lastStudied} />
      {menu.fail && <p role="alert" className="mt-3 text-xs text-bad">{menu.fail}</p>}
      <CourseMenu course={course} showReplan={nextAction(course).kind !== "plan"} busy={menu.busy} onPick={(c) => void menu.go(c)} />

      <Reinforce nodes={courseNodes} />

      <section className="mt-10">
        <h2 className={`mb-1 ${sectionLabel}`}>Lezioni</h2>
        {course.lessons.length === 0 ? (
          <p className="py-3 text-xs text-muted-foreground">Nessuna lezione pianificata: parti da «Pianifica le prossime lezioni».</p>
        ) : (
          <ol className="divide-y divide-hairline border-y border-hairline">
            {course.lessons.map((l, i) => <LessonRow key={l.slug} l={l} n={i + 1} />)}
          </ol>
        )}
      </section>

      {course.orphans.length > 0 && (
        <Fold title={`Fuori dal piano (${course.orphans.length})`}>
          <ul className="divide-y divide-hairline border-y border-hairline">
            {course.orphans.map((l) => <LessonRow key={l.slug} l={l} />)}
          </ul>
        </Fold>
      )}

      <Exercises course={course.slug} hasExercises={course.hasExercises} />
    </div>
  );
}
