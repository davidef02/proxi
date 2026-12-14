import { Fragment } from "react";
import { Check, X } from "lucide-react";
import type { ChatItem } from "../../../../shared/protocol.ts";
import { Markdown } from "../Markdown.tsx";
import { ConfidenceRail, confidenceLabel } from "../ConfidenceRail.tsx";
import { isFreeQuiz, quizBadge, type BadgeTone } from "./quiz-outcome.ts";
import { caseMarks, caseOrder, splitBlanks, stepMarks } from "./structured-quiz.ts";

export type QuizItem = Extract<ChatItem, { kind: "quiz" }>;
export const LETTERS = "ABCDEF";
export const KIND_LABEL = { probe: "Per capire da dove partire", predict: "Prima di spiegare", check: "Verifica" } as const;

const TONE_CLASS: Record<BadgeTone, string> = { good: "text-good", warn: "text-warn", bad: "text-bad", muted: "" };

/** Options in display order; displayOrder falls back to the authored order if it is malformed. */
export function quizOptions(item: QuizItem) {
  const { input, displayOrder } = item;
  const opts = input.options ?? [];
  const order = displayOrder.length === opts.length && displayOrder.every((i) => opts[i]) ? displayOrder : opts.map((_, i) => i);
  return order.map((i) => ({ ...opts[i], value: opts[i].value ?? opts[i].label }));
}

/** The answered (or cancelled) quiz in the transcript. A pending one lives in the dock. */
export function QuizCard({ item }: { item: QuizItem }) {
  const { input, result, cancelled } = item;
  if (!result) return cancelled ? <p className="text-xs text-muted-foreground">Domanda interrotta (il docente o la sessione si sono interrotti).</p> : null;
  const options = quizOptions(item);
  const ca = input.correctAnswer ?? [];
  const correct = new Set(Array.isArray(ca) ? ca : [ca]);
  const chosen = new Set(result.selected);
  const free = isFreeQuiz(input);
  const badge = quizBadge(input, result);
  return (
    <section className="rounded-lg border border-hairline bg-card p-4">
      <div className="mb-2 flex items-center justify-between text-[11px] text-muted-foreground">
        <span>{KIND_LABEL[input.kind]}</span>
        <span className={TONE_CLASS[badge.tone]}>{badge.label}</span>
      </div>
      <Markdown text={input.question} className="sm font-medium" />
      {input.type === "ordering" ? (
        <OrderingResult item={item} />
      ) : input.type === "classification" ? (
        <ClassificationResult item={item} />
      ) : input.type === "fill-in" ? (
        (result.blanks || (result.outcome && result.outcome !== "correct")) && (
          <div className="mt-3 rounded-md border border-hairline px-3 py-2">
            {result.blanks && (
              <>
                <p className="text-[11px] text-muted-foreground">Le tue risposte</p>
                <div className="whitespace-pre-wrap font-prose text-sm">
                  {splitBlanks(input.text ?? "").map((seg, i, arr) => (
                    <Fragment key={i}>
                      {seg && <Markdown text={seg} inline className="sm" />}
                      {i < arr.length - 1 && (
                        <span data-testid="quiz-blank" className="rounded bg-accent px-1 font-medium">
                          {result.blanks![i] ?? ""}
                        </span>
                      )}
                    </Fragment>
                  ))}
                </div>
              </>
            )}
            {result.outcome && result.outcome !== "correct" && (
              <p className="mt-1 text-[11px] text-muted-foreground">Attese: {(input.blanks ?? []).join(" · ")}</p>
            )}
          </div>
        )
      ) : free && !result.revealedOptions ? (
        result.text && (
          <div className="mt-3 rounded-md border border-hairline px-3 py-2">
            <p className="text-[11px] text-muted-foreground">La tua risposta</p>
            <p className="whitespace-pre-wrap font-prose text-sm">{result.text}</p>
          </div>
        )
      ) : (
        <ul className="mt-3 space-y-1.5">
          {options.map((o, i) => {
            const isCorrect = correct.has(o.value);
            const isChosen = chosen.has(o.value);
            const miscon = isChosen && !isCorrect ? input.misconceptions?.find((m) => m.value === o.value)?.misconception : undefined;
            return (
              <li key={o.value} className={`rounded-md border px-3 py-1.5 ${isCorrect ? "border-good/60" : isChosen ? "border-bad/60" : "border-hairline opacity-70"}`}>
                <div className="flex items-start gap-2">
                  <span className="mt-1 w-4 shrink-0 text-[11px] text-muted-foreground" aria-hidden>
                    {LETTERS[i]}
                  </span>
                  <div className="min-w-0 flex-1">
                    <Markdown text={o.label} className="sm" />
                  </div>
                  <span className="mt-1.5 shrink-0" title={isCorrect ? (isChosen ? "Giusta, scelta da te" : "Giusta") : isChosen ? "Scelta da te" : undefined}>
                    {isCorrect && <Check className="h-3.5 w-3.5 text-good" aria-label="giusta" />}
                    {!isCorrect && isChosen && <X className="h-3.5 w-3.5 text-bad" aria-label="sbagliata, scelta da te" />}
                  </span>
                </div>
                {miscon && <Markdown text={miscon} className="sm mt-1 border-t border-bad/30 pt-1 text-muted-foreground" />}
              </li>
            );
          })}
        </ul>
      )}
      {result.diagnosis && (
        <div className="mt-3 border-t border-hairline pt-2">
          <p className="text-[11px] text-muted-foreground">Diagnosi</p>
          <Markdown text={result.diagnosis} className="sm" />
        </div>
      )}
      {result.confidence !== undefined && (
        <div className="mt-3 flex items-center gap-3 text-[11px] text-muted-foreground">
          <span className="shrink-0">
            Sicurezza {result.confidence}% · {confidenceLabel(result.confidence)}
          </span>
          <div className="w-32">
            <ConfidenceRail value={result.confidence} />
          </div>
        </div>
      )}
      {result.thinkingWhileReading && (
        <p className="mt-2 font-prose text-xs italic text-muted-foreground">Durante la lettura: {result.thinkingWhileReading}</p>
      )}
      {result.note && <p className="mt-2 font-prose text-sm italic text-muted-foreground">Perché: {result.note}</p>}
      {(!free || result.outcome) && (
        <div className="mt-3 border-t border-hairline pt-2">
          <Markdown text={input.explanation} className="sm" />
        </div>
      )}
    </section>
  );
}

function OrderingResult({ item }: { item: QuizItem }) {
  const { input, result } = item;
  const marks = stepMarks(input, result?.order);
  const hasOrder = !!result?.order;
  const right = marks.filter((m) => m.right).length;
  return (
    <>
      <p className="mt-3 text-[11px] text-muted-foreground">
        {hasOrder ? `${right} su ${marks.length} al posto giusto` : "Ordine giusto"}
      </p>
      <ol className="mt-1.5 space-y-1.5">
        {marks.map((m, k) => {
          const misplaced = hasOrder && !m.right;
          const border = misplaced ? "border-bad/60" : hasOrder ? "border-good/60" : "border-hairline";
          return (
            <li
              key={m.step}
              data-testid="quiz-step"
              data-misplaced={String(misplaced)}
              className={`flex items-start gap-2 rounded-md border px-3 py-1.5 ${border}`}
            >
              <span className="mt-1 w-4 shrink-0 text-[11px] text-muted-foreground" aria-hidden>
                {k + 1}
              </span>
              <div className="min-w-0 flex-1">
                <Markdown text={m.text} className="sm" />
              </div>
              {hasOrder && (
                <span className="mt-1 shrink-0">
                  {m.right ? (
                    <Check aria-label="al posto giusto" className="h-3.5 w-3.5 text-good" />
                  ) : (
                    <span className="text-[11px] text-bad">va in posizione {m.rightPosition}</span>
                  )}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </>
  );
}

function ClassificationResult({ item }: { item: QuizItem }) {
  const { input, result } = item;
  const marks = caseMarks(input, caseOrder(item), result?.assignments);
  const hasAssignments = !!result?.assignments;
  const rights = marks.filter((m) => m.right).length;
  return (
    <>
      <p className="mt-3 text-[11px] text-muted-foreground">
        {hasAssignments ? `${rights} su ${marks.length} nella categoria giusta` : "Categorie giuste"}
      </p>
      <ul className="mt-1.5 space-y-1.5">
        {marks.map((m) => {
          const border = m.misplaced ? "border-bad/60" : m.right ? "border-good/60" : "border-hairline";
          return (
            <li
              key={m.index}
              data-testid="quiz-case"
              data-misplaced={String(m.misplaced)}
              className={`rounded-md border px-3 py-1.5 ${border}`}
            >
              <Markdown text={m.text} className="sm" />
              {m.misplaced ? (
                <p className="mt-1 text-[11px] text-bad">
                  hai scelto {m.chosen} · giusta: {m.category}
                </p>
              ) : m.right ? (
                <p className="mt-1 flex items-center gap-1 text-[11px] text-good">
                  <span>{m.category}</span>
                  <Check aria-label="giusta" className="h-3.5 w-3.5" />
                </p>
              ) : (
                <p className="mt-1 text-[11px] text-muted-foreground">giusta: {m.category}</p>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
