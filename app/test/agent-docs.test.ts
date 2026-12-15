import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("agent docs", () => {
  it("agent-facing docs use proxi, not npm run lesson|anki|home|data", (t) => {
    // assembled at runtime so this file's own source never matches
    const pattern = ["npm run ", "(lesson|anki|home|data)", "\\b"].join("");
    const r = spawnSync(
      "git",
      [
        "grep",
        "-n",
        "-I",
        "-E",
        pattern,
        "--",
        "AGENTS.md",
        "CLAUDE.md",
        "CONTEXT.md",
        "README.md",
        "app/README.md",
        "docs/desktop.md",
        "skills",
        "docs/agents",
        "agents"
      ],
      { cwd: repoRoot, encoding: "utf8" }
    );
    if (r.error) return t.skip(`git not available: ${r.error.message}`);

    if (r.status === 0) {
      assert.fail(`agent docs still call npm run lesson|anki|home|data:\n${r.stdout.trim()}`);
    }
    if (r.status !== 1) assert.fail(r.stderr);
  });

  it("teach prompt and teach skill state the interleaving rule and its exemption", () => {
    for (const rel of ["app/prompts/teach.md", "skills/teach/SKILL.md"]) {
      const text = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      assert.ok(
        text.includes("**Interleaving (one per lesson, required).**"),
        `${rel} missing interleaving heading`
      );
      assert.ok(text.includes("`alsoTests`"), `${rel} missing \`alsoTests\``);
      assert.ok(
        text.includes("Exemption: when no earlier lesson has any concept"),
        `${rel} missing exemption sentence`
      );
    }
  });
});

const QUESTION_TYPES = [
  "Multiple choice",
  "Short answer",
  "Ordering",
  "Fill-in",
  "Find the error",
  "Explain in your own words",
  "Classification of contrasting cases",
] as const;

const INTERLEAVING = "Interleaving";

const VERIFIED_DOIS = new Set([
  "10.1111/j.1467-9280.2006.01693.x",
  "10.1177/0956797612443370",
  "10.1080/09541440601056620",
  "10.1037/xap0000004",
  "10.3389/fpsyg.2018.02412",
  "10.1037/a0037559",
  "10.3102/0034654316689306",
  "10.1177/09637214221100484",
  "10.1145/3141880.3141895",
  "10.1037/0278-7393.4.6.592",
  "10.3758/BF03193441",
  "10.1017/9781108894333.023",
  "10.1016/j.chb.2014.03.053",
  "10.1007/s40593-015-0064-x",
  "10.1016/j.learninstruc.2007.09.008",
  "10.1207/s15516709cog1803_3",
  "10.1007/s10648-018-9434-x",
  "10.1080/00461520.2014.965823",
  "10.1207/s1532690xci1604_4",
  "10.1037/a0025140",
  "10.1007/s11251-016-9368-y",
  "10.1007/s11251-007-9015-8",
  "10.1007/s10648-012-9201-3",
  "10.1037/edu0000367",
  "10.3758/s13423-021-01904-1",
]);

const REJECTED_DOIS = [
  "10.1145/3649217.3653645",
  "10.1037/0022-0663.99.2.437",
  "10.1037/edu0000366",
  "10.1017/9781108894333.020",
];

const POINTER_FILES = [
  "skills/teach/SKILL.md",
  "app/prompts/base.md",
  "app/prompts/teach.md",
];

const DOI_RE = /10\.\d{4,9}\/[^\s;,)<>"]+/g;

function readDoc(rel: string): string {
  return fs.readFileSync(path.join(repoRoot, rel), "utf8").replace(/\r\n/g, "\n");
}

function questionTypesSection(): string[] {
  const lines = readDoc("docs/agents/pedagogy.md").split("\n");
  const start = lines.indexOf("## Question types");
  assert.notEqual(start, -1, 'pedagogy.md has no "## Question types" heading');
  const rest = lines.slice(start + 1);
  const nextOffset = rest.findIndex((line) => /^#{1,2} /.test(line));
  const end = nextOffset === -1 ? lines.length : start + 1 + nextOffset;
  return lines.slice(start, end);
}

function entries(section: string[]): { name: string; lines: string[] }[] {
  const result: { name: string; lines: string[] }[] = [];
  for (const line of section) {
    const match = line.match(/^- \*\*(.+?)\*\*/);
    if (match) {
      result.push({ name: match[1], lines: [line] });
    } else if (result.length > 0) {
      result[result.length - 1].lines.push(line);
    }
  }
  return result;
}

function dois(text: string): string[] {
  return (text.match(DOI_RE) ?? []).map((d) => d.replace(/\.+$/, ""));
}

describe("pedagogy question types", () => {
  it("names the seven question types and the interleaving rule, in order", () => {
    const section = questionTypesSection();
    assert.deepEqual(
      entries(section).map((e) => e.name),
      [...QUESTION_TYPES, INTERLEAVING],
    );
  });

  it("gives every entry a When and a When not line and at least one doi.org source", () => {
    const section = questionTypesSection();
    for (const entry of entries(section)) {
      const text = entry.lines.join("\n");
      assert.ok(
        entry.lines.some((line) => /^\s+- When: \S/.test(line)),
        `${entry.name} is missing a "- When:" line`,
      );
      assert.ok(
        entry.lines.some((line) => /^\s+- When not: \S/.test(line)),
        `${entry.name} is missing a "- When not:" line`,
      );
      assert.ok(
        text.includes("https://doi.org/10."),
        `${entry.name} is missing a https://doi.org/10. source`,
      );
    }
  });

  it("states the interleaving rule", () => {
    const section = questionTypesSection();
    const interleaving = entries(section).find((e) => e.name === INTERLEAVING);
    assert.ok(interleaving, "missing Interleaving entry");
    const text = interleaving.lines.join("\n");
    assert.ok(
      text.includes("Every lesson has at least one question"),
      'Interleaving entry must include "Every lesson has at least one question"',
    );
    assert.ok(
      text.includes("earlier one"),
      'Interleaving entry must include "earlier one"',
    );
  });

  it("cites only verified DOIs, each as a doi.org link", () => {
    const sectionText = questionTypesSection().join("\n");
    const found = dois(sectionText);
    const unknown = found.filter((d) => !VERIFIED_DOIS.has(d));
    assert.deepEqual(unknown, [], `unknown DOIs: ${unknown.join(", ")}`);
    const linkCount = sectionText.match(/https:\/\/doi\.org\/10\./g)?.length ?? 0;
    assert.equal(found.length, linkCount, "every DOI must be written as a https://doi.org/ link");
  });

  it("reports no effect size except the verified d = 0.83", () => {
    const sectionText = questionTypesSection().join("\n");
    const matches = sectionText.match(/\b[dg]\s*=\s*-?\d*\.?\d+/g) ?? [];
    for (const match of matches) {
      assert.equal(match, "d = 0.83", `unexpected effect size: ${match}`);
    }
  });

  it("keeps rejected DOIs out of the docs and prompts", () => {
    for (const file of ["docs/agents/pedagogy.md", ...POINTER_FILES]) {
      const text = readDoc(file);
      for (const doi of REJECTED_DOIS) {
        assert.ok(!text.includes(doi), `${file} contains rejected DOI ${doi}`);
      }
    }
  });

  it("keeps the section within 60 lines", () => {
    const section = questionTypesSection();
    assert.ok(section.length <= 60, `section is ${section.length} lines (max 60)`);
  });

  it("the teach skill and the app prompts point to the section without citing", () => {
    for (const file of POINTER_FILES) {
      const text = readDoc(file);
      assert.ok(text.includes("Question types"), `${file} is missing "Question types"`);
      assert.ok(text.includes("pedagogy"), `${file} is missing "pedagogy"`);
      assert.ok(!/doi\.org|\b10\.\d{4,9}\//.test(text), `${file} must not cite a DOI`);
    }
  });
});
