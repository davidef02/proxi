import type { QuizInput } from "../../../../shared/protocol.ts";

export const BLANK = /_{3,}/;

export function splitBlanks(text: string): string[] {
  return text.split(BLANK);
}

export function isPermutation(order: unknown, n: number): order is number[] {
  if (!Array.isArray(order) || order.length !== n) return false;
  const seen = new Set<number>();
  for (const x of order) {
    if (typeof x !== "number" || !Number.isInteger(x) || x < 0 || x >= n || seen.has(x)) {
      return false;
    }
    seen.add(x);
  }
  return true;
}

function identityOrder(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i);
}

export function stepOrder(item: { input: QuizInput; displayOrder: number[] }): number[] {
  const n = item.input.steps?.length ?? 0;
  return isPermutation(item.displayOrder, n) ? item.displayOrder : identityOrder(n);
}

export function caseOrder(item: { input: QuizInput; displayOrder: number[] }): number[] {
  const n = item.input.cases?.length ?? 0;
  return isPermutation(item.displayOrder, n) ? item.displayOrder : identityOrder(n);
}

export function moveStep(order: number[], index: number, delta: -1 | 1): number[] {
  const target = index + delta;
  const copy = order.slice();
  if (index < 0 || index >= order.length || target < 0 || target >= order.length) {
    return copy;
  }
  [copy[index], copy[target]] = [copy[target], copy[index]];
  return copy;
}

export interface StepMark {
  step: number;
  text: string;
  right: boolean;
  rightPosition: number;
}

export function stepMarks(input: QuizInput, order: number[] | undefined): StepMark[] {
  const steps = input.steps ?? [];
  const ord = isPermutation(order, steps.length) ? order : identityOrder(steps.length);
  return ord.map((step, k) => ({
    step,
    text: steps[step],
    right: step === k,
    rightPosition: step + 1,
  }));
}

export interface CaseMark {
  index: number;
  text: string;
  chosen?: string;
  category: string;
  right: boolean;
  misplaced: boolean;
}

export function caseMarks(
  input: QuizInput,
  order: number[],
  assignments: string[] | undefined,
): CaseMark[] {
  const cases = input.cases ?? [];
  const ord = isPermutation(order, cases.length) ? order : identityOrder(cases.length);
  return ord.map((i) => {
    const c = cases[i];
    const chosen = assignments?.[i];
    const right = chosen === c.category;
    return {
      index: i,
      text: c.text,
      chosen,
      category: c.category,
      right,
      misplaced: chosen !== undefined && !right,
    };
  });
}

export function structuredReady(
  input: QuizInput,
  s: { blanks?: string[]; assignments?: (string | undefined)[] },
): boolean {
  if (input.type === "fill-in") {
    const expected = input.blanks?.length ?? 0;
    return (
      expected > 0 &&
      (s.blanks?.length ?? 0) === expected &&
      s.blanks!.every((b) => b.trim() !== "")
    );
  }
  if (input.type === "classification") {
    const cases = input.cases ?? [];
    return cases.length > 0 && cases.every((_, i) => s.assignments?.[i] !== undefined);
  }
  if (input.type === "ordering") {
    return true;
  }
  return false;
}
