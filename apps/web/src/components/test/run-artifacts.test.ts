// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the run overview's "partial deliverables" card logic
 * (`run-detail/run-warnings.tsx`). The web test runner has no DOM, so we exercise
 * the pure helpers that decide WHETHER the card renders and WHICH failed names
 * + code labels it shows.
 */

import { describe, it, expect } from "bun:test";
import {
  ARTIFACT_FAILURE_CODES,
  artifactFailureCodeKey,
  isWholeOutputsFailure,
  partialArtifactFailures,
} from "../run-artifacts.ts";

describe("partialArtifactFailures", () => {
  it("returns the failed list when the summary is partial", () => {
    const failures = partialArtifactFailures({
      status: "partial",
      published: 1,
      failed: [
        { name: "outputs/", code: "listing_truncated" },
        { name: "big.csv", code: "file_too_large" },
        { name: "late.md", code: "conflict" },
        { name: "extra.md", code: "file_limit" },
      ],
    });
    expect(failures).toEqual([
      { name: "outputs/", code: "listing_truncated" },
      { name: "big.csv", code: "file_too_large" },
      { name: "late.md", code: "conflict" },
      { name: "extra.md", code: "file_limit" },
    ]);
  });

  it("returns null for a complete summary (nothing lost)", () => {
    expect(partialArtifactFailures({ status: "complete", published: 3, failed: [] })).toBeNull();
  });

  it("returns null when the run has no artifacts summary at all", () => {
    expect(partialArtifactFailures(null)).toBeNull();
    expect(partialArtifactFailures(undefined)).toBeNull();
  });

  it("returns null for a `partial` summary with an empty failed list", () => {
    // Nothing was lost → nothing to warn about.
    expect(partialArtifactFailures({ status: "partial", published: 0, failed: [] })).toBeNull();
  });
});

describe("artifactFailureCodeKey", () => {
  it("maps each known code to its own i18n key", () => {
    expect(artifactFailureCodeKey("file_too_large")).toBe("run.artifacts.code.file_too_large");
    expect(artifactFailureCodeKey("quota_exceeded")).toBe("run.artifacts.code.quota_exceeded");
    expect(artifactFailureCodeKey("conflict")).toBe("run.artifacts.code.conflict");
    expect(artifactFailureCodeKey("upload_failed")).toBe("run.artifacts.code.upload_failed");
    expect(artifactFailureCodeKey("file_limit")).toBe("run.artifacts.code.file_limit");
    expect(artifactFailureCodeKey("listing_truncated")).toBe(
      "run.artifacts.code.listing_truncated",
    );
    expect(artifactFailureCodeKey("unsafe_name")).toBe("run.artifacts.code.unsafe_name");
    expect(ARTIFACT_FAILURE_CODES.map(artifactFailureCodeKey)).not.toContain(
      "run.artifacts.code.unknown",
    );
  });

  it("falls back to the `unknown` key for an unrecognised code (never a raw key)", () => {
    expect(artifactFailureCodeKey("something_new")).toBe("run.artifacts.code.unknown");
  });
});

describe("isWholeOutputsFailure", () => {
  it("recognises the row the summary names `outputs/` (the folder, not a file)", () => {
    expect(isWholeOutputsFailure("outputs/")).toBe(true);
  });

  it("leaves file rows alone, including a file whose path starts with `outputs`", () => {
    expect(isWholeOutputsFailure("report.md")).toBe(false);
    expect(isWholeOutputsFailure("outputs/report.md")).toBe(false);
    expect(isWholeOutputsFailure("outputs")).toBe(false);
  });
});
