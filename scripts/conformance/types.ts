// SPDX-License-Identifier: Apache-2.0

/**
 * Shared types for the system-package conformance harness.
 *
 * The harness connects to / spawns each system package "for real" and
 * verifies that its declared surface (tools, scopes, auth) matches what the
 * server actually exposes. Findings are collected across class-specific
 * handlers and rendered by `report.ts`.
 */

/** Severity of a single conformance finding. */
export type Severity = "fail" | "warn" | "info";

/**
 * Behavioural class of a system package — drives which handler runs.
 *
 *   - `integration-local`  → `type: "integration"`, `source.kind: "local"`, bundled server spawned over stdio (deterministic).
 *   - `mcp-remote`        → `type: "integration"`, `source.kind: "remote"` (3rd-party MCP).
 *   - `integration-cred`  → `type: "integration"`, `source.kind: "none"` (credential-only proxy).
 *   - `integration-runtime` → `type: "integration"` bound to the runtime (`isRuntimeBoundIntegration`, e.g. `@appstrate/platform`): its `source.remote.url` is a placeholder never contacted, so no live probe; manifest ↔ runtime parity is tested by `apps/api/test/integration/routes/run-tools-mcp.test.ts`.
 *   - `other`             → agents, skills, etc. — no live surface, static only.
 */
export type PackageClass =
  "integration-local" | "mcp-remote" | "integration-cred" | "integration-runtime" | "other";

/** A single conformance result for one package + check. */
export interface Finding {
  /** Canonical package id, e.g. "@appstrate/github-git". */
  packageId: string;
  /** Check that produced this finding, e.g. "mcp-local-parity". */
  check: string;
  severity: Severity;
  message: string;
}
