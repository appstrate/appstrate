// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { parseResume, rawResumeOf, withAppstrateMetadata } from "../src/ui/resume-metadata.ts";

describe("a message's resume", () => {
  it("is none when the value is no resume", () => {
    expect(
      parseResume(rawResumeOf({ role: "user", metadata: { appstrate: { resume: { x: 1 } } } })),
    ).toBeNull();
  });
});

describe("withAppstrateMetadata", () => {
  it("lifts custom.appstrate to metadata.appstrate and drops the custom bag", () => {
    const resume = { packageId: "@a/b" };
    expect(
      withAppstrateMetadata({ role: "user", metadata: { custom: { appstrate: { resume } } } }),
    ).toEqual({ role: "user", metadata: { appstrate: { resume } } });
  });

  it("persists no custom bag when there is no appstrate metadata", () => {
    expect(withAppstrateMetadata({ role: "user", metadata: { custom: {} } })).toEqual({
      role: "user",
      metadata: {},
    });
    expect(withAppstrateMetadata({ role: "user" })).toEqual({ role: "user", metadata: {} });
  });

  it("drops any other metadata key a send carried", () => {
    expect(
      withAppstrateMetadata({ role: "user", metadata: { unstable_state: 1, custom: {} } }),
    ).toEqual({ role: "user", metadata: {} });
  });
});
