// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it } from "bun:test";
import {
  fileContextHeader,
  fileReaderPath,
  fileReaderUrl,
  otherSpaceFileContext,
  ownFileContext,
} from "../file-link.ts";

const CONTEXT = { orgId: "org_1", spaceId: "spc_1" };

describe("reader link", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  afterEach(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });

  it("is the file's Studio address in the scope given", () => {
    expect(fileReaderPath({ org: "acme", space: "spc_1" }, "file_1")).toBe(
      "/o/acme/s/spc_1/files/file_1",
    );
    expect(fileReaderPath({ org: "acme", space: "all" }, "file_1")).toBe(
      "/o/acme/s/all/files/file_1",
    );
  });

  it("is absolute on the app's origin when copied", () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { location: { origin: "https://app.example" } },
    });
    expect(fileReaderUrl({ org: "acme", space: "spc_1" }, "file_1")).toBe(
      "https://app.example/o/acme/s/spc_1/files/file_1",
    );
  });

  it("reads a file of another space in its own, never one of the current space", () => {
    expect(otherSpaceFileContext("spc_2", "org_1", "spc_1")).toEqual({
      orgId: "org_1",
      spaceId: "spc_2",
    });
    expect(otherSpaceFileContext("spc_1", "org_1", "spc_1")).toBeUndefined();
    // No current space (« Tous les espaces »): the row is read in its own space.
    expect(otherSpaceFileContext("spc_2", "org_1", null)).toEqual({
      orgId: "org_1",
      spaceId: "spc_2",
    });
    // No org yet, or no space on the row: nothing to read elsewhere.
    expect(otherSpaceFileContext("spc_2", null, "spc_1")).toBeUndefined();
    expect(otherSpaceFileContext(undefined, "org_1", "spc_1")).toBeUndefined();
  });

  it("names a known file's own space, the current one included", () => {
    expect(ownFileContext("spc_1", "org_1")).toEqual(CONTEXT);
    expect(ownFileContext("spc_1", null)).toBeUndefined();
    expect(ownFileContext(undefined, "org_1")).toBeUndefined();
  });

  it("sends the context as the scoping headers, and nothing without one", () => {
    expect(fileContextHeader(CONTEXT)).toEqual({ "X-Org-Id": "org_1", "X-Space-Id": "spc_1" });
    expect(fileContextHeader(undefined)).toBeUndefined();
  });
});
