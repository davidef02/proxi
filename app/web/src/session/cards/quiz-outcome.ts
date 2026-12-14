import type { QuizInput, QuizResult } from "../../../../shared/protocol.ts";

export type BadgeTone = "good" | "warn" | "bad" | "muted";

export const isFreeQuiz = (input: QuizInput) => (input.type ?? "mcq") !== "mcq";

export function quizBadge(input: QuizInput, result: QuizResult): { label: string; tone: BadgeTone } {
  if (result.dontKnow) return { label: "Non lo so", tone: "muted" };
  if (result.outcome === "correct") return { label: "Corretta", tone: "good" };
  if (result.outcome === "partial") return { label: "Parziale", tone: "warn" };
  if (result.outcome === "wrong") return { label: "Sbagliata", tone: "bad" };
  if (isFreeQuiz(input)) return { label: "In attesa di correzione", tone: "muted" };
  return result.correct ? { label: "Corretta", tone: "good" } : { label: "Non corretta", tone: "bad" };
}
