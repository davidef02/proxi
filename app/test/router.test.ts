// Unit tests for parseRoute(): hash fragments → Route values.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANKI_GUIDE_HREF, parseRoute } from "../web/src/router.ts";

test("parseRoute(#/guida-anki) returns ankiGuide", () => {
  assert.deepEqual(parseRoute("#/guida-anki"), { name: "ankiGuide" });
});

test("parseRoute(#/guida-anki/) returns ankiGuide", () => {
  assert.deepEqual(parseRoute("#/guida-anki/"), { name: "ankiGuide" });
});

test("parseRoute(ANKI_GUIDE_HREF) returns ankiGuide", () => {
  assert.deepEqual(parseRoute(ANKI_GUIDE_HREF), { name: "ankiGuide" });
});

test("parseRoute does not confuse similar paths with ankiGuide", () => {
  assert.deepEqual(parseRoute("#/guida-ankiX"), { name: "home" });
  assert.deepEqual(parseRoute("#/c/guida-anki"), { name: "course", slug: "guida-anki" });
});

test("parseRoute keeps existing routes unaffected", () => {
  assert.deepEqual(parseRoute("#/"), { name: "home" });
  assert.deepEqual(parseRoute("#/c/demo"), { name: "course", slug: "demo" });
});
