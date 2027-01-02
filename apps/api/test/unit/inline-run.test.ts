// SPDX-License-Identifier: Apache-2.0

/** Unit tests for the prompt check of services/inline-run.ts. */

import { describe, it, expect } from "bun:test";
import { extractFileIdsFromText } from "@appstrate/core/file-uri";
import { assertPromptFilesGiven } from "../../src/services/inline-run.ts";
import { ApiError } from "../../src/lib/errors.ts";

const DOC_A = "appfile://file_aaaaaaaa";
const DOC_B = "appfile://file_bbbbbbbb";

describe("assertPromptFilesGiven", () => {
  const prompt = `Compare ${DOC_A} and ${DOC_B}`;
  const [a, b] = extractFileIdsFromText(prompt) as [string, string];
  const refusal = (given: string[]): ApiError => {
    try {
      assertPromptFilesGiven(prompt, given);
    } catch (err) {
      if (err instanceof ApiError) return err;
    }
    throw new Error("not refused");
  };

  it("names every file of the prompt the run is not given", () => {
    const apiErr = refusal([]);
    expect(apiErr.status).toBe(400);
    const [error] = apiErr.fieldErrors!;
    expect(error).toMatchObject({ field: "prompt", code: "file_uri_in_prompt" });
    expect(error!.message).toContain(DOC_A);
    expect(error!.message).toContain(DOC_B);
    // Steers to the context_files argument, the no-manifest-surgery path.
    expect(error!.message).toContain("context_files");
  });

  it("names only those it is not given", () => {
    const { message } = refusal([a]).fieldErrors![0]!;
    expect(message).not.toContain(DOC_A);
    expect(message).toContain(DOC_B);
  });

  it("passes when each is given, or when it names none", () => {
    expect(() => assertPromptFilesGiven(prompt, [a, b])).not.toThrow();
    expect(() => assertPromptFilesGiven("Summarise the recent emails.", [])).not.toThrow();
  });
});
