import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { QuizInput } from "../shared/protocol.ts";
import {
  caseMarks,
  caseOrder,
  isPermutation,
  moveStep,
  splitBlanks,
  stepMarks,
  stepOrder,
  structuredReady,
} from "../web/src/session/cards/structured-quiz.ts";

describe("splitBlanks", () => {
  it("splits on runs of 3 or more underscores", () => {
    assert.deepEqual(splitBlanks("a ___ b _____ c"), ["a ", " b ", " c"]);
  });

  it("ignores runs shorter than 3 underscores", () => {
    assert.deepEqual(splitBlanks("a __ b"), ["a __ b"]);
  });
});

describe("isPermutation", () => {
  it("accepts a valid permutation of 0..n-1", () => {
    assert.equal(isPermutation([2, 0, 1], 3), true);
    assert.equal(isPermutation([], 0), true);
  });

  it("rejects duplicates, wrong length, out of range, and non-integers", () => {
    assert.equal(isPermutation([0, 0, 1], 3), false);
    assert.equal(isPermutation([0, 1], 3), false);
    assert.equal(isPermutation([0, 1, 3], 3), false);
    assert.equal(isPermutation([-1, 0, 1], 3), false);
    assert.equal(isPermutation([0, 1, 1.5], 3), false);
    assert.equal(isPermutation([0, 1, "2"], 3), false);
    assert.equal(isPermutation(null, 3), false);
  });
});

describe("stepOrder and caseOrder", () => {
  const orderingInput: QuizInput = {
    kind: "check",
    type: "ordering",
    question: "Ordina",
    steps: ["uno", "due", "tre"],
    explanation: "e",
  };

  it("uses valid displayOrder and falls back to identity when malformed", () => {
    assert.deepEqual(stepOrder({ input: orderingInput, displayOrder: [2, 0, 1] }), [2, 0, 1]);
    assert.deepEqual(stepOrder({ input: orderingInput, displayOrder: [0, 0, 1] }), [0, 1, 2]);
  });

  it("uses valid displayOrder for cases and falls back to identity when malformed", () => {
    const classInput: QuizInput = {
      kind: "check",
      type: "classification",
      question: "Classifica",
      categories: ["A", "B"],
      cases: [
        { text: "c1", category: "A" },
        { text: "c2", category: "B" },
      ],
      explanation: "e",
    };
    assert.deepEqual(caseOrder({ input: classInput, displayOrder: [1, 0] }), [1, 0]);
    assert.deepEqual(caseOrder({ input: classInput, displayOrder: [0, 0] }), [0, 1]);
  });
});

describe("moveStep", () => {
  it("returns a copy unchanged when target is out of range", () => {
    const orig = [2, 0, 1];
    const moved = moveStep(orig, 0, -1);
    assert.deepEqual(moved, [2, 0, 1]);
    assert.notEqual(moved, orig);
  });

  it("swaps adjacent steps in a new array", () => {
    assert.deepEqual(moveStep([2, 0, 1], 0, 1), [0, 2, 1]);
  });
});

describe("stepMarks", () => {
  const orderingInput: QuizInput = {
    kind: "check",
    type: "ordering",
    question: "Ordina",
    steps: ["a", "b", "c", "d", "e"],
    explanation: "e",
  };

  it("marks right and misplaced steps with 1-based rightPosition", () => {
    const marks = stepMarks(orderingInput, [0, 1, 2, 4, 3]);
    assert.deepEqual(
      marks.map((m) => m.right),
      [true, true, true, false, false],
    );
    assert.equal(marks[3].rightPosition, 5);
    assert.equal(marks[4].rightPosition, 4);
    assert.equal(marks[3].text, "e");
    assert.equal(marks[4].text, "d");
  });

  it("falls back to identity with all right when order is undefined", () => {
    const marks = stepMarks(orderingInput, undefined);
    assert.deepEqual(
      marks.map((m) => m.right),
      [true, true, true, true, true],
    );
    assert.deepEqual(
      marks.map((m) => m.step),
      [0, 1, 2, 3, 4],
    );
  });
});

describe("caseMarks", () => {
  const classInput: QuizInput = {
    kind: "check",
    type: "classification",
    question: "Classifica",
    categories: ["Pari", "Dispari"],
    cases: [
      { text: "2", category: "Pari" },
      { text: "3", category: "Dispari" },
      { text: "4", category: "Pari" },
    ],
    explanation: "e",
  };

  it("marks a wrong chosen category misplaced and an unassigned case not misplaced", () => {
    const marks = caseMarks(classInput, [2, 0, 1], ["Dispari", "Dispari", "Pari"]);
    assert.deepEqual(marks, [
      { index: 2, text: "4", chosen: "Pari", category: "Pari", right: true, misplaced: false },
      { index: 0, text: "2", chosen: "Dispari", category: "Pari", right: false, misplaced: true },
      { index: 1, text: "3", chosen: "Dispari", category: "Dispari", right: true, misplaced: false },
    ]);

    const unassigned = caseMarks(classInput, [0, 1, 2], undefined);
    assert.equal(unassigned[0].misplaced, false);
    assert.equal(unassigned[0].right, false);
    assert.equal(unassigned[0].chosen, undefined);
  });
});

describe("structuredReady", () => {
  it("checks fill-in blanks are all non-empty", () => {
    const fillIn: QuizInput = {
      kind: "check",
      type: "fill-in",
      question: "Completa",
      text: "a ___ b ___",
      blanks: ["x", "y"],
      explanation: "e",
    };
    assert.equal(structuredReady(fillIn, { blanks: ["x", "  "] }), false);
    assert.equal(structuredReady(fillIn, { blanks: ["x"] }), false);
    assert.equal(structuredReady(fillIn, { blanks: ["x", "y"] }), true);
  });

  it("checks classification has every case assigned", () => {
    const classInput: QuizInput = {
      kind: "check",
      type: "classification",
      question: "Classifica",
      categories: ["A", "B"],
      cases: [
        { text: "c1", category: "A" },
        { text: "c2", category: "B" },
      ],
      explanation: "e",
    };
    assert.equal(structuredReady(classInput, { assignments: ["A", undefined] }), false);
    assert.equal(structuredReady(classInput, { assignments: ["A", "B"] }), true);
  });

  it("returns true for ordering", () => {
    const ordering: QuizInput = {
      kind: "check",
      type: "ordering",
      question: "Ordina",
      steps: ["a", "b"],
      explanation: "e",
    };
    assert.equal(structuredReady(ordering, {}), true);
  });
});
