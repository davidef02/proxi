// The course page's one primary action (Continua / Inizia / Pianifica or Ripasso, by recommend()), the other as quiet text, one muted line; reused at the end of lessons, Sintesi, exercises and the FinishCard.
import { ArrowRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api.ts";
import { actionView, lessonSubtext, markLessonDone, nextAction } from "../next-action.ts";
import { ANKI_GUIDE_HREF, ANKI_GUIDE_TITLE } from "../router.ts";
import { BrailleSpinner } from "../shell/BrailleSpinner.tsx";
import { useSessionStarter } from "../shell/start.ts";
import type { AnkiStatusResponse, CourseOverview } from "../../../shared/protocol.ts";

export function NextAction({
  course,
  lastStudied,
  finishedLessonPath,
  starter,
}: {
  course: CourseOverview;
  lastStudied?: string;
  /** Lesson just finished in this session: counted done before `/api/courses` refreshes. */
  finishedLessonPath?: string;
  starter?: ReturnType<typeof useSessionStarter>;
}) {
  const [anki, setAnki] = useState<AnkiStatusResponse | undefined>();
  const [reviewMsg, setReviewMsg] = useState<string>();
  const ownStarter = useSessionStarter();
  const { busy, fail, run, go } = starter ?? ownStarter;

  useEffect(() => {
    setAnki(undefined);
    setReviewMsg(undefined);
    let active = true;
    const load = () =>
      api.anki(course.slug)
        .then((r) => active && setAnki(r))
        .catch(() => active && setAnki({ online: false }));
    load();
    window.addEventListener("focus", load);
    return () => {
      active = false;
      window.removeEventListener("focus", load);
    };
  }, [course.slug]);

  const shown = useMemo(() => markLessonDone(course, finishedLessonPath), [course, finishedLessonPath]);
  const next = nextAction(shown);
  const view = actionView(next, anki);
  // Ripasso is on screen, as primary or as the quiet alternative.
  const showsReview = view.rec === "review" || view.alt !== undefined;
  const onLesson = () => {
    setReviewMsg(undefined);
    void go(next.config, next.kind !== "plan");
  };
  const onReview = () =>
    void run(async () => {
      setReviewMsg(undefined);
      await api.ankiReview(course.slug);
      setReviewMsg("Ripasso aperto in Anki.");
    });
  const primaryClick = view.rec === "review" ? onReview : onLesson;
  const altClick = view.rec === "review" ? onLesson : onReview;

  return (
    <section className="mt-6">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-2">
        <button
          type="button"
          data-testid="next-action"
          disabled={busy}
          onClick={primaryClick}
          className="inline-flex max-w-full items-center gap-2 rounded-md bg-primary px-4 py-2 text-left text-sm font-medium text-primary-foreground break-words hover:opacity-90 disabled:opacity-60"
        >
          {view.primary}
          {busy ? <BrailleSpinner /> : <ArrowRight size={13} aria-hidden className="shrink-0 opacity-70" />}
        </button>
        {view.alt && (
          <button
            type="button"
            data-testid="alt-action"
            disabled={busy}
            onClick={altClick}
            className="text-xs text-muted-foreground break-words hover:text-foreground hover:underline disabled:opacity-50"
          >
            {view.alt}
          </button>
        )}
        {showsReview && (
          <a
            href={ANKI_GUIDE_HREF}
            data-testid="anki-guide-link"
            className="text-xs text-muted-foreground break-words hover:text-foreground hover:underline"
          >
            {ANKI_GUIDE_TITLE}
          </a>
        )}
      </div>
      <p data-testid="action-subtext" className="mt-2 text-xs text-muted-foreground">
        {[lessonSubtext(shown, next, lastStudied), view.ankiNote].filter(Boolean).join(" · ")}
      </p>
      {reviewMsg && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {reviewMsg}
        </p>
      )}
      {fail && (
        <p role="alert" className="mt-2 text-xs text-bad">
          {fail}
        </p>
      )}
    </section>
  );
}
