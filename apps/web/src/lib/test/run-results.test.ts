// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { QUESTION_ABANDONED } from "@appstrate/core/run-status";
import { classifyRunResults } from "../run-results";

const classify = (overrides: Partial<Parameters<typeof classifyRunResults>[0]> = {}) =>
  classifyRunResults({
    status: "success",
    output: null,
    finalMessage: null,
    expectedDocumentCount: 0,
    loadedDocumentCount: 0,
    hasRunMemory: false,
    hasPrimaryDocument: false,
    ...overrides,
  });

describe("run results classification", () => {
  it("does not treat an empty structured object as production", () => {
    expect(classify({ output: {} }).hasProduction).toBe(false);
  });

  it("counts the documents the server reports before any is loaded", () => {
    expect(classify({ expectedDocumentCount: 2 })).toMatchObject({
      shouldRenderDocuments: true,
      hasProduction: true,
    });
  });

  it("counts the message a run ended on when it returned no output", () => {
    expect(classify({ finalMessage: "Which dates?" })).toMatchObject({
      hasFinalMessage: true,
      hasProduction: true,
    });
  });

  it("finds no production in a failed run that left nothing", () => {
    expect(classify({ status: "failed" })).toMatchObject({
      shouldRenderDocuments: false,
      hasProduction: false,
      isPartial: false,
    });
  });

  it("marks retained output from failed and cancelled runs as partial", () => {
    expect(classify({ status: "failed", output: { step: 2 } }).isPartial).toBe(true);
    expect(classify({ status: "cancelled", hasRunMemory: true }).isPartial).toBe(true);
    // It asked a question once its work was done.
    const abandoned = { status: "cancelled", error: QUESTION_ABANDONED, hasRunMemory: true };
    expect(classify(abandoned).isPartial).toBe(false);
  });
});
