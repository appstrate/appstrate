// SPDX-License-Identifier: Apache-2.0

/**
 * Pure helpers for the run "partial deliverables" card (`run-detail/run-warnings.tsx`).
 * Kept in a non-JSX module so the component file only exports components
 * (react-refresh) and so these can be unit-tested without a DOM.
 */

import type { RunArtifactsSummary } from "@appstrate/shared-types";

/**
 * The failure codes the outputs sweep reports (`summarizeArtifacts` in
 * `packages/runner-pi/src/workspace-files.ts`): its `UploadFailureCode`s,
 * `file_too_large` for an `oversized` skip, `file_limit` for a file left out
 * at the run's file cap, and `listing_truncated` / `unsafe_name` for
 * `outputs/` as a whole. Each maps to a `run.artifacts.code.<code>` i18n key;
 * an unrecognised code falls back to `run.artifacts.code.unknown` so a new
 * runner-side code never renders a raw key.
 */
export const ARTIFACT_FAILURE_CODES = [
  "file_too_large",
  "quota_exceeded",
  "conflict",
  "upload_failed",
  "file_limit",
  "listing_truncated",
  "listing_failed",
  "unsafe_name",
] as const;

const KNOWN_FAILURE_CODES: ReadonlySet<string> = new Set(ARTIFACT_FAILURE_CODES);

/** The `run.artifacts.code.<suffix>` i18n key for a failure code. */
export function artifactFailureCodeKey(code: string): string {
  return `run.artifacts.code.${KNOWN_FAILURE_CODES.has(code) ? code : "unknown"}`;
}

/**
 * Whether a failure concerns `outputs/` as a whole rather than one file: the
 * summary names that row `outputs/` (a listing cut before its end or that
 * failed, entries refused as unsafe). It is a folder, not a deliverable.
 */
export function isWholeOutputsFailure(name: string): boolean {
  return name === "outputs/";
}

/**
 * The list of LOST deliverables, returned ONLY when the run's outputs sweep is
 * genuinely `partial` (at least one failure); `null` otherwise, so the banner
 * renders nothing. The summary is fully described by the run DTO
 * (`RunArtifactsSummary | null`) — no re-narrowing of an `unknown` blob, which
 * only hid where the shape would drift. Pure — unit-tested without a DOM.
 */
export function partialArtifactFailures(
  artifacts: RunArtifactsSummary | null | undefined,
): RunArtifactsSummary["failed"] | null {
  if (!artifacts || artifacts.status !== "partial") return null;
  return artifacts.failed.length > 0 ? artifacts.failed : null;
}
