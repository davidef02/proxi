import { Fragment, useEffect, useRef } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Markdown } from "./Markdown.tsx";
import { moveStep, splitBlanks } from "./cards/structured-quiz.ts";
import { btn } from "./ui.tsx";

export function OrderingInput({
  steps,
  order,
  disabled,
  onChange,
}: {
  steps: string[];
  order: number[];
  disabled: boolean;
  onChange: (next: number[]) => void;
}) {
  const focusRef = useRef<{ step: number; dir: "up" | "down" } | null>(null);
  const buttonsRef = useRef(new Map<string, HTMLButtonElement>());

  const setButtonRef = (key: string) => (el: HTMLButtonElement | null) => {
    if (el) buttonsRef.current.set(key, el);
    else buttonsRef.current.delete(key);
  };

  useEffect(() => {
    const pending = focusRef.current;
    if (!pending) return;
    focusRef.current = null;
    const primary = buttonsRef.current.get(`${pending.step}:${pending.dir}`);
    const fallback = buttonsRef.current.get(`${pending.step}:${pending.dir === "up" ? "down" : "up"}`);
    const target = primary && !primary.disabled ? primary : fallback;
    target?.focus();
  }, [order]);

  const move = (pos: number, delta: -1 | 1, dir: "up" | "down") => {
    focusRef.current = { step: order[pos], dir };
    onChange(moveStep(order, pos, delta));
  };

  const handleKeyDown = (pos: number, e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!disabled && pos > 0) move(pos, -1, "up");
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!disabled && pos < order.length - 1) move(pos, 1, "down");
    }
  };

  return (
    <ol aria-label="Passi da ordinare" className="mt-3 space-y-1.5">
      {order.map((step, pos) => (
        <li key={step} data-testid="dock-step" className="flex items-start gap-2 rounded-md border border-hairline px-3 py-2">
          <span aria-hidden className="mt-0.5 w-4 shrink-0 text-right text-[11px] text-muted-foreground">
            {pos + 1}
          </span>
          <div className="min-w-0 flex-1">
            <Markdown text={steps[step]} className="sm" />
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              ref={setButtonRef(`${step}:up`)}
              type="button"
              aria-label="Sposta su"
              disabled={disabled || pos === 0}
              className={`${btn} px-1.5 py-1`}
              onClick={() => move(pos, -1, "up")}
              onKeyDown={(e) => handleKeyDown(pos, e)}
            >
              <ChevronUp className="h-3.5 w-3.5" aria-hidden />
            </button>
            <button
              ref={setButtonRef(`${step}:down`)}
              type="button"
              aria-label="Sposta giù"
              disabled={disabled || pos === order.length - 1}
              className={`${btn} px-1.5 py-1`}
              onClick={() => move(pos, 1, "down")}
              onKeyDown={(e) => handleKeyDown(pos, e)}
            >
              <ChevronDown className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>
        </li>
      ))}
    </ol>
  );
}

export function FillInInput({
  text,
  values,
  disabled,
  onChange,
}: {
  text: string;
  values: string[];
  disabled: boolean;
  onChange: (index: number, value: string) => void;
}) {
  const segments = splitBlanks(text);
  return (
    <div className="mt-3 whitespace-pre-wrap font-prose text-[15px] leading-9">
      {segments.map((seg, i) => (
        <Fragment key={i}>
          {seg && <Markdown text={seg} inline className="sm" />}
          {i < segments.length - 1 && (
            <input
              type="text"
              aria-label={`Spazio ${i + 1}`}
              value={values[i] ?? ""}
              disabled={disabled}
              className="mx-1 inline-block w-36 rounded-md border border-border bg-background px-2 py-0.5 font-prose text-[15px] text-foreground focus-visible:outline-1 focus-visible:outline-primary"
              onChange={(e) => onChange(i, e.target.value)}
            />
          )}
        </Fragment>
      ))}
    </div>
  );
}

export function ClassificationInput({
  cases,
  order,
  categories,
  assignments,
  disabled,
  onAssign,
}: {
  cases: { text: string; category: string }[];
  order: number[];
  categories: string[];
  assignments: (string | undefined)[];
  disabled: boolean;
  onAssign: (caseIndex: number, category: string) => void;
}) {
  return (
    <div className="mt-3 space-y-2">
      {order.map((i, pos) => (
        <div key={i} data-testid="dock-case" className="rounded-md border border-hairline px-3 py-2">
          <Markdown text={cases[i].text} className="sm" />
          <div role="group" aria-label={`Categoria del caso ${pos + 1}`} className="mt-1.5 flex flex-wrap gap-1.5">
            {categories.map((c) => {
              const pressed = assignments[i] === c;
              return (
                <button
                  key={c}
                  type="button"
                  aria-pressed={pressed}
                  disabled={disabled}
                  className={`rounded-md border px-2.5 py-1 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-40 ${
                    pressed ? "border-primary bg-accent" : "border-hairline hover:border-border hover:bg-accent/60"
                  }`}
                  onClick={() => onAssign(i, c)}
                >
                  {c}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
