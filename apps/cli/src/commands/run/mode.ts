// SPDX-License-Identifier: Apache-2.0

/**
 * Execution mode resolution for `appstrate run`.
 *
 * Two modes:
 *
 * - `remote` — the pinned Appstrate instance executes the run (same path
 *   as the dashboard "Run" button). The CLI POSTs to
 *   `/api/agents/:scope/:name/run`, then polls the run until it ends
 *   (`remote-runner.ts`).
 *
 * - `local` — the bundle runs in-process via PiRunner with the caller's
 *   shell, FS, and env. Best for the dev-loop on a bundle you authored:
 *   sub-second feedback, `--snapshot` replays, planting in your debugger.
 *
 * Default rule (no flag): `target.kind === "id"` → remote, `path` → local.
 * Rationale: `./bundle.afps` is "this file I just built" (local makes
 * sense). `@scope/agent` is "the published agent the platform knows
 * about" (remote matches dashboard parity and isolates third-party code
 * from the user's shell). See PR description for the full tradeoff.
 *
 * Overrides:
 *
 * - `--local`  → force local. Works for both `id` (dev-loop on a
 *   published agent) and `path` (no-op since path defaults to local).
 * - `--remote` → force remote. With `path` mode the CLI rejects (v1
 *   does not upload local bundles to inline runs — would be silently
 *   different execution; explicit refusal is clearer than half-magic).
 *
 * `--local` and `--remote` are mutually exclusive.
 */

import type { parseRunTarget } from "./package-spec.ts";

export type ExecutionMode = "local" | "remote";

type RunTarget = ReturnType<typeof parseRunTarget>;

/** Subset of RunCommandOptions consumed by mode resolution + validation. */
interface ModeResolutionOpts {
  local?: boolean;
  remote?: boolean;
  // Local-only flags — flagged at validation time when in remote mode.
  snapshot?: string;
  credsFile?: string;
  llmApiKey?: string;
  modelApi?: string;
  modelSource?: string;
  integrations?: string;
  report?: string;
  reportFallback?: string;
  sinkTtl?: number;
  // Remote-only flags — flagged at validation time when in local mode.
  cancelOnExit?: boolean | undefined;
  attach?: string[];
}

export class ExecutionModeError extends Error {
  override readonly name = "ExecutionModeError";
  readonly hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    if (hint !== undefined) this.hint = hint;
  }
}

/**
 * Resolve the execution mode from the parsed target + opts.
 *
 * Throws `ExecutionModeError` only on flag conflicts (`--local --remote`)
 * or when `--remote` is paired with a path target. Default-mode resolution
 * never throws — it picks based on `target.kind`.
 */
export function resolveExecutionMode(target: RunTarget, opts: ModeResolutionOpts): ExecutionMode {
  if (opts.local && opts.remote) {
    throw new ExecutionModeError(
      "--local and --remote are mutually exclusive",
      "Drop one of the two flags.",
    );
  }

  if (opts.local) return "local";

  if (opts.remote) {
    if (target.kind === "path") {
      throw new ExecutionModeError(
        "--remote does not support local bundle paths",
        "Pass an `@scope/agent` id, or omit --remote to keep the local default for path-mode.",
      );
    }
    return "remote";
  }

  // No explicit flag — default by target kind.
  return target.kind === "id" ? "remote" : "local";
}

/**
 * Validate that the user-supplied flags are compatible with the resolved
 * execution mode. Local-only flags are rejected in remote mode with a
 * clear hint pointing at `--local` as the opt-in, and symmetrically for
 * remote-only flags in local mode.
 *
 * Kept separate from `resolveExecutionMode` so the dispatch can branch
 * on mode FIRST.
 */
export function validateOptsForMode(mode: ExecutionMode, opts: ModeResolutionOpts): void {
  const offenders: { flag: string; reason: string }[] = [];

  if (mode === "local") {
    // `--cancel-on-exit` decides what a signal does to a PLATFORM-side
    // run. A local run executes in this very process — it dies with the
    // CLI no matter what — so the flag has nothing to act on. Reject
    // rather than accept-and-ignore, same contract as the remote branch.
    if (opts.cancelOnExit !== undefined) {
      offenders.push({
        flag: opts.cancelOnExit ? "--cancel-on-exit" : "--no-cancel-on-exit",
        reason:
          "the in-process runner dies with the CLI; there is no platform-side run to keep alive",
      });
    }
    if (opts.attach?.length) {
      offenders.push({
        flag: "--attach",
        reason: "a file the platform stores cannot reach a run executed on this machine",
      });
    }
    refuseFlags(
      mode,
      offenders,
      "Drop these flags, or pass --remote with the agent's `@scope/agent` id to run it on the pinned instance.",
    );
    return;
  }

  // Remote mode — surface anything that only makes sense locally.
  // `--report*` and `--sink-ttl` are tied to the **local-execution**
  // observability path (HMAC sink → `/api/runs/remote`); a server-
  // executed run reports natively, so these flags are silently ignored
  // by the trigger. Reject so the user understands they have no effect.
  if (opts.snapshot !== undefined) {
    offenders.push({
      flag: "--snapshot",
      reason: "snapshot replay seeds the local ExecutionContext only",
    });
  }
  if (opts.credsFile !== undefined) {
    offenders.push({
      flag: "--creds-file",
      reason: "local credentials are read by the in-process resolver only",
    });
  }
  if (opts.llmApiKey !== undefined) {
    offenders.push({
      flag: "--llm-api-key",
      reason: "the server uses its own pinned LLM credentials",
    });
  }
  if (opts.modelApi !== undefined) {
    offenders.push({
      flag: "--model-api",
      reason: "the server resolves the API from the model preset",
    });
  }
  if (opts.modelSource !== undefined) {
    offenders.push({
      flag: "--model-source",
      reason: "the server always uses the preset path for remote runs",
    });
  }
  if (opts.integrations !== undefined && opts.integrations !== "remote") {
    offenders.push({
      flag: `--integrations=${opts.integrations}`,
      reason: "remote runs always resolve integrations via the platform",
    });
  }
  if (opts.report !== undefined) {
    offenders.push({
      flag: "--report",
      reason: "remote runs are reported natively — no client sink to configure",
    });
  }
  if (opts.reportFallback !== undefined) {
    offenders.push({
      flag: "--report-fallback",
      reason: "remote runs are reported natively — no client sink to configure",
    });
  }
  if (opts.sinkTtl !== undefined) {
    offenders.push({
      flag: "--sink-ttl",
      reason: "remote runs are reported natively — no client sink to configure",
    });
  }

  refuseFlags(
    mode,
    offenders,
    "Pass --local to opt into in-process execution, or drop these flags.",
  );
}

/** One refusal for every flag the mode does not take, so the user fixes them in one pass. */
function refuseFlags(
  mode: ExecutionMode,
  offenders: readonly { flag: string; reason: string }[],
  hint: string,
): void {
  if (offenders.length === 0) return;
  const list = offenders.map((o) => `  ${o.flag} — ${o.reason}`).join("\n");
  throw new ExecutionModeError(
    `The following flags are not supported in ${mode} execution mode:\n${list}`,
    hint,
  );
}
