// SPDX-License-Identifier: Apache-2.0

/** Unit tests for the prompt check of services/inline-run.ts. */

import { describe, it, expect } from "bun:test";
import { extractFileIdsFromText } from "@appstrate/core/file-uri";
import { assertPromptFilesCoveredByInput } from "../../src/services/inline-run.ts";
import { ApiError } from "../../src/lib/errors.ts";
import type { JSONSchemaObject } from "@appstrate/core/form";

const DOC_A = "appfile://file_aaaaaaaa";
const DOC_B = "appfile://file_bbbbbbbb";

// A manifest input schema declaring `file` (and `also`) as FILE fields
// (`format:"uri"` + `contentMediaType`) — the only fields whose `appfile://`
// values are mounted into the run workspace. Any other property is a plain
// string field whose `appfile://` value never mounts.
const FILE_SCHEMA = {
  type: "object",
  properties: {
    file: { type: "string", format: "uri", contentMediaType: "application/octet-stream" },
    also: { type: "string", format: "uri", contentMediaType: "application/octet-stream" },
    note: { type: "string" },
  },
} as unknown as JSONSchemaObject;

describe("inline-run helpers", () => {
  describe("assertPromptFilesCoveredByInput", () => {
    it("rejects a prompt appfile:// URI absent from the input", () => {
      let caught: unknown;
      try {
        assertPromptFilesCoveredByInput(`Read the file at ${DOC_A} please.`, null, undefined);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.status).toBe(400);
      expect(apiErr.code).toBe("validation_failed");
      expect(apiErr.fieldErrors?.[0]?.code).toBe("file_uri_in_prompt");
      // The offending URI is named so the model knows what to move into input.
      expect(apiErr.fieldErrors?.[0]?.message).toContain(DOC_A);
    });

    it("names every uncovered URI when several are pasted into the prompt", () => {
      let caught: unknown;
      try {
        assertPromptFilesCoveredByInput(`Images: ${DOC_A} and ${DOC_B}`, null, undefined);
      } catch (err) {
        caught = err;
      }
      const msg = (caught as ApiError).fieldErrors?.[0]?.message ?? "";
      expect(msg).toContain(DOC_A);
      expect(msg).toContain(DOC_B);
    });

    it("passes when the prompt URI is mounted through a declared file field", () => {
      expect(() =>
        assertPromptFilesCoveredByInput(`Read ${DOC_A}`, { file: DOC_A }, FILE_SCHEMA),
      ).not.toThrow();
    });

    it("passes when every prompt URI is covered even if input carries extra file fields", () => {
      expect(() =>
        assertPromptFilesCoveredByInput(`Read ${DOC_A}`, { file: DOC_A, also: DOC_B }, FILE_SCHEMA),
      ).not.toThrow();
    });

    it("counts a file the run is given back as mounted, and only that one", () => {
      const prompt = `${DOC_A} and ${DOC_B}`;
      const [a, b] = extractFileIdsFromText(prompt);
      expect(() =>
        assertPromptFilesCoveredByInput(prompt, null, undefined, [a!, b!]),
      ).not.toThrow();
      expect(() => assertPromptFilesCoveredByInput(prompt, null, undefined, [a!])).toThrow(
        ApiError,
      );
    });

    it("rejects when only some prompt URIs are mounted by file fields", () => {
      expect(() =>
        assertPromptFilesCoveredByInput(`${DOC_A} and ${DOC_B}`, { file: DOC_A }, FILE_SCHEMA),
      ).toThrow(ApiError);
    });

    // Behavior change: a URI placed in a NON-file input field is inert — it
    // never mounts, so a prompt reference to it is uncovered and must throw.
    // The old whole-input walk counted it as covered (false negative).
    it("rejects a prompt URI whose only input occurrence is a non-file field", () => {
      let caught: unknown;
      try {
        assertPromptFilesCoveredByInput(`Read ${DOC_A}`, { note: DOC_A }, FILE_SCHEMA);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ApiError);
      expect((caught as ApiError).fieldErrors?.[0]?.code).toBe("file_uri_in_prompt");
      expect((caught as ApiError).fieldErrors?.[0]?.message).toContain(DOC_A);
    });

    // With no schema, nothing mounts — every prompt URI is uncovered.
    it("rejects a prompt URI when the manifest declares no input schema", () => {
      expect(() =>
        assertPromptFilesCoveredByInput(`Read ${DOC_A}`, { file: DOC_A }, undefined),
      ).toThrow(ApiError);
    });

    it("passes for a prompt with no appfile:// URIs", () => {
      expect(() =>
        assertPromptFilesCoveredByInput("Summarise the user's recent emails.", null, undefined),
      ).not.toThrow();
    });
  });
});
