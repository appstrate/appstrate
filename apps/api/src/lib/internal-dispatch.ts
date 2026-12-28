// SPDX-License-Identifier: Apache-2.0

/**
 * Internal self-dispatch marker.
 *
 * When a module re-enters the platform in-process via `app.fetch()` (the MCP
 * server's tools do, each dispatching to the route it stands for — see
 * `modules/mcp/tools.ts` and `modules/mcp/api-call-batch.ts`), the synthetic
 * request carries the SAME bearer token the external caller presented. That
 * token may be audience-bound to a single protected resource (e.g.
 * `/api/mcp/o/:org`); the outbound half of `enforceResourceAudience`
 * (`protected-resources.ts`) rejects such a token on any route OUTSIDE its
 * resource so it cannot be lifted and replayed against the rest of the API.
 *
 * The in-process dispatch is the one legitimate exception: it targets a
 * non-resource route (`/api/agents`, …) but has ALREADY cleared the resource
 * boundary's inbound audience check at `/api/mcp/o/:org`. We mark it with a
 * per-process
 * secret header so the confinement middleware can let it through without
 * opening a forgeable bypass.
 *
 * Security properties:
 * - The token is 256 bits of CSPRNG output minted once per process and never
 *   leaves it (never logged, never serialized into a response). An external
 *   attacker cannot guess it, so sending the header name on a direct request
 *   does nothing.
 * - The comparison is constant-time, so the marker cannot be brute-forced via
 *   response-timing analysis.
 * - The marker grants exactly ONE thing: an exemption from outbound resource
 *   confinement. It does not authenticate or elevate — the dispatched request
 *   still runs the full auth pipeline + RBAC, under the caller's own identity.
 *   It can only narrow: `requireDashboardSession` refuses a marked request, so
 *   a decision reserved to a person on screen cannot be made through the MCP.
 */

import type { Context } from "hono";
import { setRowTargetChecker } from "@appstrate/core/permissions";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { randomBytes, timingSafeEqual } from "node:crypto";

/** Lower-case so it round-trips through `Headers` (which lower-cases names). */
const INTERNAL_DISPATCH_HEADER = "x-appstrate-internal-dispatch";

/** Per-process secret. Regenerated every boot — no persistence, no config. */
const DISPATCH_TOKEN = randomBytes(32).toString("hex");
const DISPATCH_TOKEN_BYTES = Buffer.from(DISPATCH_TOKEN, "utf8");

/**
 * Header name + value to stamp onto an in-process dispatched request. Returned
 * as a tuple so the caller does `headers.set(...internalDispatchHeader())`.
 */
export function internalDispatchHeader(): readonly [string, string] {
  return [INTERNAL_DISPATCH_HEADER, DISPATCH_TOKEN];
}

/**
 * True iff `headers` carries the current process's internal-dispatch marker.
 * Constant-time on the value; a length mismatch (the common case for a forged
 * or absent header) short-circuits without leaking position information, which
 * is safe because the token length is a fixed public constant.
 */
export function isInternalDispatch(headers: Headers): boolean {
  const value = headers.get(INTERNAL_DISPATCH_HEADER);
  if (value === null) return false;
  const candidate = Buffer.from(value, "utf8");
  if (candidate.length !== DISPATCH_TOKEN_BYTES.length) return false;
  return timingSafeEqual(candidate, DISPATCH_TOKEN_BYTES);
}

/**
 * The `c.env` keys of an in-process dispatch's server-side context. Only `dispatchInProcess` passes
 * an env holding them, so a request cannot forge them; read through {@link dispatchPin} and
 * {@link dispatchOrigin}.
 */
const DISPATCH_PIN = Symbol("appstrate.dispatchPin");
const DISPATCH_ORIGIN = Symbol("appstrate.dispatchOrigin");

/** The space a dispatch is confined to; `endpoint`: the space-pinned endpoint's org, when the pin is its. */
export interface DispatchPin {
  spaceId: string;
  endpoint?: { orgId: string };
}

/** The tool call of a run an in-process request serves: recorded on the runs it creates (`runs.origin_*`). */
export interface LaunchOrigin {
  runId: string;
  toolCallId: string | null;
  /** What that run opens on, for a launch made before anything of it is stored: stored with the launch. */
  opening?: TranscriptEntryBody | undefined;
}

/** What an in-process dispatch carries beside its request. */
export interface DispatchContext {
  pin?: DispatchPin | undefined;
  /** What launched the runs the request creates (`runs.origin_*`). */
  origin?: LaunchOrigin | undefined;
}

/** The `app.fetch` env of a dispatch; `undefined` when it carries nothing. */
export function dispatchEnv(context: DispatchContext): Record<symbol, unknown> | undefined {
  const { pin, origin } = context;
  if (pin === undefined && origin === undefined) return undefined;
  return {
    ...(pin !== undefined ? { [DISPATCH_PIN]: pin } : {}),
    ...(origin !== undefined ? { [DISPATCH_ORIGIN]: origin } : {}),
  };
}

/** The pin of this request when it is a confined dispatch. */
export function dispatchPin(c: Context): DispatchPin | undefined {
  const env = c.env as Record<symbol, DispatchPin | undefined> | undefined;
  return env?.[DISPATCH_PIN];
}

/** What launched this request's runs, when an in-process caller said so. Never set over HTTP. */
export function dispatchOrigin(c: Context): LaunchOrigin | undefined {
  const env = c.env as Record<symbol, LaunchOrigin | undefined> | undefined;
  return env?.[DISPATCH_ORIGIN];
}

/** A row-addressed route can determine its target only after authorizing the row.
 * Associate the platform's per-call check with the in-process Request itself. */
type TargetCheck = (
  spaceId: string | null,
  permissions: ReadonlySet<string> | undefined,
) => Promise<void>;
const targetChecks = new WeakMap<Request, TargetCheck>();

export function onDispatchTarget(request: Request, check: TargetCheck): void {
  targetChecks.set(request, check);
}

// Core owns the public module guard. The platform supplies its request-bound MCP check.
setRowTargetChecker(async (context, spaceId) => {
  const c = context as Context;
  await targetChecks.get(c.req.raw)?.(spaceId, c.get("permissions"));
});

/** Routes can report additional spaces after proving their own authority, before a mutation. */
type SpaceRecorder = (spaceIds: readonly string[]) => Promise<unknown>;
const spaceRecorders = new WeakMap<Request, SpaceRecorder>();

export function onDispatchSpaces(request: Request, record: SpaceRecorder): void {
  spaceRecorders.set(request, record);
}

/** True only when the in-process caller asked the route to record its actual spaces. */
export async function recordDispatchSpaces(
  c: Context,
  spaceIds: readonly string[],
): Promise<boolean> {
  const record = spaceRecorders.get(c.req.raw);
  if (!record) return false;
  await record(spaceIds);
  return true;
}
