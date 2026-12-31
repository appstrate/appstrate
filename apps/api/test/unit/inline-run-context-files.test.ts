// SPDX-License-Identifier: Apache-2.0

/** The `context_files` argument of an inline run, before any file is read. */

import { describe, it, expect } from "bun:test";
import { normalizeContextFileUris } from "../../src/services/inline-run.ts";
import { ApiError } from "../../src/lib/errors.ts";

const DOC_A = "appfile://file_aaaaaaaa";
const DOC_B = "appfile://file_bbbbbbbb";

describe("normalizeContextFileUris", () => {
  it("returns [] for an absent argument", () => {
    expect(normalizeContextFileUris(undefined)).toEqual([]);
    expect(normalizeContextFileUris(null)).toEqual([]);
  });

  it("passes appfile:// URIs through, once each, in their order", () => {
    expect(normalizeContextFileUris([DOC_B, DOC_A, DOC_B])).toEqual([DOC_B, DOC_A]);
  });

  it("rejects a non-array argument", () => {
    expect(() => normalizeContextFileUris(DOC_A)).toThrow(ApiError);
  });

  it("rejects entries that are not appfile:// URIs", () => {
    expect(() => normalizeContextFileUris(["upload://upl_1"])).toThrow(ApiError);
    expect(() => normalizeContextFileUris(["https://example.com/a.pdf"])).toThrow(ApiError);
    expect(() => normalizeContextFileUris([42])).toThrow(ApiError);
  });

  it("renders a malformed entry as JSON in the error message", () => {
    expect(() => normalizeContextFileUris([{ uri: DOC_A }])).toThrow(`got {"uri":"${DOC_A}"}`);
    expect(() => normalizeContextFileUris(["upload://upl_1"])).toThrow(`got "upload://upl_1"`);
  });
});
