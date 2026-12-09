// The next study step at the end of a lesson, Sintesi, passed exercise or FinishCard: the course's NextAction, or whole-deck Ripasso for lezioni singole.
import { ArrowRight } from "lucide-react";
import { useState } from "react";
import { api } from "../api.ts";
import { deckReviewLabel } from "../next-action.ts";
import { BrailleSpinner } from "../shell/BrailleSpinner.tsx";
import { STANDALONE_COURSE } from "../shell/breadcrumb.ts";
import { useData } from "../shell/data.tsx";
import { useSessionStarter } from "../shell/start.ts";
import { NextAction } from "./NextAction.tsx";

export function NextStep({
  course,
  finishedLessonPath,
  className,
}: {
  course?: string;
  finishedLessonPath?: string;
  className?: string;
}) {
  const { courses } = useData();
  if (!course) return null;
  if (course === STANDALONE_COURSE) return <DeckReview className={className} />;
  const c = courses?.find((x) => x.slug === course);
  if (!c) return null;
  return (
    <div className={className}>
      <NextAction course={c} finishedLessonPath={finishedLessonPath} />
    </div>
  );
}

function DeckReview({ className }: { className?: string }) {
  const { ankiTotals } = useData();
  const { busy, fail, run } = useSessionStarter();
  const [msg, setMsg] = useState<string>();
  const label = deckReviewLabel(ankiTotals);
  if (!label && !fail && !msg) return null;
  return (
    <div className={className}>
      <section className="mt-6">
        {label && (
          <button
            type="button"
            data-testid="next-action"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                setMsg(undefined);
                await api.ankiReview();
                setMsg("Ripasso aperto in Anki.");
              })
            }
            className="inline-flex max-w-full items-center gap-2 rounded-md bg-primary px-4 py-2 text-left text-sm font-medium text-primary-foreground break-words hover:opacity-90 disabled:opacity-60"
          >
            {label}
            {busy ? <BrailleSpinner /> : <ArrowRight size={13} aria-hidden className="shrink-0 opacity-70" />}
          </button>
        )}
        {msg && (
          <p role="status" className="mt-2 text-xs text-muted-foreground">
            {msg}
          </p>
        )}
        {fail && (
          <p role="alert" className="mt-2 text-xs text-bad">
            {fail}
          </p>
        )}
      </section>
    </div>
  );
}
