import assert from "node:assert/strict";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "node:test";
import { TurnError } from "../web/src/session/Composer.tsx";

// tsx compiles JSX in app/web/src with the root tsconfig (classic runtime) when run via `npm run test:app`.
Object.assign(globalThis, { React });

describe("TurnError", () => {
  it("renders nothing when status is not error and not retryable", () => {
    for (const status of ["idle", "running", "waiting", "starting", "closed"] as const) {
      const html = renderToStaticMarkup(
        createElement(TurnError, { sessionId: "s1", status, retryable: false, lastError: "Errore vecchio" }),
      );
      assert.equal(html, "", `expected empty markup for status=${status}`);
    }
  });

  it("falls back to the generic Italian sentence when lastError is missing", () => {
    const html = renderToStaticMarkup(
      createElement(TurnError, { sessionId: "s1", status: "error", retryable: false }),
    );
    assert.match(html, /role="alert"/);
    assert.match(html, /Il turno precedente non è andato a buon fine\./);
    assert.doesNotMatch(html, /composer-retry-button/);
    assert.doesNotMatch(html, />Riprova</);
  });

  it("shows the specific non-retryable error without a Riprova button", () => {
    const html = renderToStaticMarkup(
      createElement(TurnError, { sessionId: "s1", status: "error", retryable: false, lastError: "Errore fatale" }),
    );
    assert.match(html, /role="alert"/);
    assert.match(html, /Errore fatale/);
    assert.doesNotMatch(html, /composer-retry-button/);
  });

  it("shows a single Riprova button when retryable is true", () => {
    const html = renderToStaticMarkup(
      createElement(TurnError, { sessionId: "s1", status: "error", retryable: true, lastError: "Rate limit" }),
    );
    assert.match(html, /Rate limit/);
    assert.equal(html.match(/data-testid="composer-retry-button"/g)?.length ?? 0, 1);
    assert.match(html, />.*Riprova</);

    const idleRetryable = renderToStaticMarkup(
      createElement(TurnError, { sessionId: "s1", status: "idle", retryable: true }),
    );
    assert.match(idleRetryable, /Il turno precedente non è andato a buon fine\./);
    assert.equal(idleRetryable.match(/data-testid="composer-retry-button"/g)?.length ?? 0, 1);
  });
});
