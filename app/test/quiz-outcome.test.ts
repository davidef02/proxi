import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { QuizInput } from "../shared/protocol.ts";
import { isFreeQuiz, quizBadge } from "../web/src/session/cards/quiz-outcome.ts";

const mcqInput: QuizInput = {
  kind: "check",
  question: "Domanda?",
  options: [{ label: "A" }, { label: "B" }],
  correctAnswer: "B",
  explanation: "Spiegazione",
};

const explainInput: QuizInput = {
  kind: "probe",
  type: "explain",
  question: "Spiega perché",
  explanation: "Modello",
};

describe("isFreeQuiz", () => {
  it("returns false for missing type and mcq", () => {
    assert.equal(isFreeQuiz(mcqInput), false);
    assert.equal(isFreeQuiz({ ...mcqInput, type: "mcq" }), false);
  });

  it("returns true for the three free types", () => {
    assert.equal(isFreeQuiz({ ...explainInput, type: "short-answer" }), true);
    assert.equal(isFreeQuiz({ ...explainInput, type: "explain" }), true);
    assert.equal(isFreeQuiz({ ...explainInput, type: "find-error" }), true);
  });
});

describe("quizBadge", () => {
  it("preserves legacy mcq badges", () => {
    assert.deepEqual(quizBadge(mcqInput, { selected: ["B"], dontKnow: false, correct: true }), {
      label: "Corretta",
      tone: "good",
    });
    assert.deepEqual(quizBadge(mcqInput, { selected: ["A"], dontKnow: false, correct: false }), {
      label: "Non corretta",
      tone: "bad",
    });
    assert.deepEqual(quizBadge(mcqInput, { selected: [], dontKnow: true, correct: false }), {
      label: "Non lo so",
      tone: "muted",
    });
  });

  it("shows waiting badge for ungraded free quiz", () => {
    assert.deepEqual(quizBadge(explainInput, { selected: [], dontKnow: false, text: "La mia risposta" }), {
      label: "In attesa di correzione",
      tone: "muted",
    });
  });

  it("shows outcome badges for graded free quiz", () => {
    assert.deepEqual(
      quizBadge(explainInput, { selected: [], dontKnow: false, text: "x", outcome: "partial", correct: false }),
      { label: "Parziale", tone: "warn" },
    );
    assert.deepEqual(
      quizBadge(explainInput, { selected: [], dontKnow: false, text: "x", outcome: "correct", correct: true }),
      { label: "Corretta", tone: "good" },
    );
    assert.deepEqual(
      quizBadge(explainInput, { selected: [], dontKnow: false, text: "x", outcome: "wrong", correct: false }),
      { label: "Sbagliata", tone: "bad" },
    );
    assert.deepEqual(
      quizBadge(explainInput, { selected: [], dontKnow: true, outcome: "wrong", correct: false }),
      { label: "Non lo so", tone: "muted" },
    );
  });
});
