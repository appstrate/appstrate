// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the stored-file URI helpers — focused on
 * {@link extractFileIdsFromText} (prose-scanning), a regression guard that
 * {@link extractFileIds} keeps matching only whole-string leaf values inside
 * structured JSON (objects/arrays) and never scans embedded prose, and the
 * single-scheme contract: `appfile://` is the only spelling written AND the
 * only one read. The `isUploadUri` block
 * covers the sibling `upload://` predicate, which every caller of the URI
 * helpers (the API parser, `packages/ui`'s `FileWidget`) shares; the last one,
 * the marker that stands for a file sent as an inline `data:` URI.
 */

import { describe, it, expect } from "bun:test";
import {
  FILE_URI_PREFIX,
  extractFileIds,
  extractFileIdsFromText,
  fileUri,
  isAttachmentUri,
  isFileUri,
  isUploadUri,
  parseFileUri,
  strippedDataUri,
  strippedDataUriName,
} from "../src/file-uri.ts";

const A = "file_aaaaaaaa";
const B = "file_bbbbbbbb";

describe("extractFileIdsFromText", () => {
  it("finds an appfile:// URI embedded in surrounding prose", () => {
    expect(extractFileIdsFromText(`Please read appfile://${A} carefully.`)).toEqual([A]);
  });

  it("finds every distinct URI in a text blob, insertion-order stable", () => {
    const text = `Images: appfile://${A} and then appfile://${B}. Go.`;
    expect(extractFileIdsFromText(text)).toEqual([A, B]);
  });

  it("de-duplicates a repeated URI", () => {
    const text = `appfile://${A} ... reference appfile://${A} again`;
    expect(extractFileIdsFromText(text)).toEqual([A]);
  });

  it("skips a malformed candidate whose id is too short", () => {
    expect(extractFileIdsFromText("see appfile://file_bad here")).toEqual([]);
  });

  it("keeps a valid URI even when a malformed one is present", () => {
    expect(extractFileIdsFromText(`appfile://file_bad and appfile://${A}`)).toEqual([A]);
  });

  it("returns [] for text with no appfile:// URIs", () => {
    expect(extractFileIdsFromText("summarise the latest emails")).toEqual([]);
  });

  it("returns [] for an empty or non-string input", () => {
    expect(extractFileIdsFromText("")).toEqual([]);
    expect(extractFileIdsFromText(undefined as unknown as string)).toEqual([]);
  });

  it("stops the id at a non-id character (URI immediately followed by punctuation)", () => {
    expect(extractFileIdsFromText(`the file (appfile://${A}) is attached`)).toEqual([A]);
  });
});

describe("extractFileIds — unchanged whole-string behavior on structured input", () => {
  it("collects ids from bare-URI leaf values in objects and arrays", () => {
    const input = { file: `appfile://${A}`, images: [`appfile://${B}`] };
    expect(extractFileIds(input)).toEqual([A, B]);
  });

  it("does NOT scan appfile:// URIs embedded inside a longer leaf string", () => {
    // A structured value whose string leaf merely mentions a URI in prose is
    // not a file reference — only the prose-scanning helper matches those.
    expect(extractFileIds({ note: `see appfile://${A} in the notes` })).toEqual([]);
  });
});

describe("single-scheme contract", () => {
  it("fileUri emits appfile:// and only appfile://", () => {
    expect(fileUri(A)).toBe(`${FILE_URI_PREFIX}${A}`);
    expect(fileUri(A)).toBe(`appfile://${A}`);
  });

  it("parseFileUri reads its own scheme, and rejects a malformed id and a foreign scheme", () => {
    expect(parseFileUri(`appfile://${A}`)).toBe(A);
    expect(parseFileUri("appfile://upl_aaaaaaaa")).toBeNull();
    expect(parseFileUri("appfile://file_bad")).toBeNull();
    expect(parseFileUri(`file://${A}`)).toBeNull();
    expect(parseFileUri(`upload://upl_aaaaaaaa`)).toBeNull();
  });

  it("isFileUri / isAttachmentUri accept appfile:// only", () => {
    expect(isFileUri(`appfile://${A}`)).toBe(true);
    expect(isFileUri(`file://${A}`)).toBe(false);
    // `upload://` is an attachment URI but never a stored-file URI: the two
    // predicates deliberately disagree on it, which is the whole reason both
    // exist.
    expect(isFileUri(`upload://upl_aaaaaaaa`)).toBe(false);
    expect(isAttachmentUri(`appfile://${A}`)).toBe(true);
    expect(isAttachmentUri(`upload://upl_aaaaaaaa`)).toBe(true);
    expect(isAttachmentUri(`https://example.com/x`)).toBe(false);
  });
});

describe("isUploadUri", () => {
  it("accepts valid upload:// strings", () => {
    expect(isUploadUri("upload://upl_abc")).toBe(true);
  });

  it("rejects other strings", () => {
    expect(isUploadUri("https://example.com/file")).toBe(false);
    expect(isUploadUri("")).toBe(false);
  });

  it("rejects non-string values", () => {
    // `FileWidget` (packages/ui) hands raw form-field values straight in, so the
    // predicate has to survive whatever a schema-driven field holds.
    expect(isUploadUri(null)).toBe(false);
    expect(isUploadUri(undefined)).toBe(false);
    expect(isUploadUri(123)).toBe(false);
    expect(isUploadUri({})).toBe(false);
  });
});

describe("strippedDataUri", () => {
  it("keeps the media type and the name, whatever characters it holds", () => {
    const marker = strippedDataUri("text/plain", "bilan, 50%;é.txt");
    expect(marker).toStartWith("data:text/plain;name=");
    expect(strippedDataUriName(marker)).toBe("bilan, 50%;é.txt");
  });

  it("reads the name of the payload-stripped marker, and of nothing else", () => {
    expect(strippedDataUriName("data:application/pdf;name=report.pdf;base64,")).toBe("report.pdf");
    expect(strippedDataUriName("data:text/plain;name=a%20b.txt;base64,")).toBe("a b.txt");
    expect(strippedDataUriName("data:text/plain;name=50%.txt;base64,")).toBe("50%.txt");
    // Payload present → a real inline file, not the marker.
    expect(strippedDataUriName("data:text/plain;name=a.txt;base64,aGk=")).toBeNull();
    // No name param → a (broken) plain empty data URI, not the marker.
    expect(strippedDataUriName("data:text/plain;base64,")).toBeNull();
    // Not a data URI at all.
    expect(strippedDataUriName("upload://upl_x")).toBeNull();
    expect(strippedDataUriName("data:text/plain;name=a.txt;base64")).toBeNull();
  });
});
