// SPDX-License-Identifier: Apache-2.0

/**
 * Generic resource-server auth-challenge registry.
 *
 * The platform auth pipeline owns the `/api/*` 401 (missing/invalid
 * credential). RFC 9728 §5.1 / the MCP authorization spec want a protected
 * resource to answer it with a `WWW-Authenticate: Bearer
 * resource_metadata="…", scope="…"` challenge so a client can discover the
 * authorization server and start an OAuth flow.
 *
 * Rather than special-case one path inside the shared auth code, a resource
 * server registers a challenge for its path prefix here, and a single generic
 * responder middleware attaches the header to any 401 it produces on a
 * matching path. Any future protected resource reuses this with one
 * `registerAuthChallenge` call — no edits to the auth pipeline.
 *
 * A 403 is never challenged here. Its status does not say why it was refused,
 * and `insufficient_scope` asks the user for a wider token: only the code that
 * found the token short of a scope may send it, as a header of its own error.
 *
 * Independently of the registry, the responder also guarantees the RFC 6750
 * §3 baseline: every 401 it sees carries at least a generic
 * `WWW-Authenticate: Bearer` challenge (with `error="invalid_token"` when a
 * credential was presented but rejected). A disabled module that never
 * registers leaves no richer trace — its paths simply get the generic
 * challenge like everything else.
 */

import type { Context, MiddlewareHandler } from "hono";
import { parseBearer } from "@appstrate/core/bearer";
import type { AppEnv } from "../types/index.ts";
import { getPublicAppOrigin } from "./public-url.ts";
import { isRelayedResponse } from "./proxy-status.ts";

interface AuthChallengeArgs {
  /** Canonical public app origin, e.g. `https://instance.example`. */
  origin: string;
  /**
   * Path of the inbound request, e.g. `/api/mcp/o/<orgId>`. A prefix-registered
   * builder uses this to derive a per-resource challenge (e.g. the per-org MCP
   * PRM URL) for the concrete resource that was requested, not just the prefix.
   */
  path: string;
  /**
   * The request carried a bearer credential, which was refused: the challenge owes
   * `error="invalid_token"`. Without one it SHOULD carry no error code (RFC 6750 §3.1).
   */
  credentialPresented: boolean;
}

/**
 * Builds the `WWW-Authenticate` header value for a matched resource, or
 * `undefined` to decline — the request then takes the generic fallback below.
 */
type AuthChallengeBuilder = (args: AuthChallengeArgs) => string | undefined;

interface Entry {
  prefix: string;
  build: AuthChallengeBuilder;
}

const entries: Entry[] = [];

/**
 * Register a challenge for a path prefix. Idempotent per prefix (re-registering
 * replaces — safe across test-harness module reloads). Entries are matched
 * longest-prefix-first so a more specific resource wins over a broader one.
 */
export function registerAuthChallenge(prefix: string, build: AuthChallengeBuilder): void {
  const existing = entries.findIndex((e) => e.prefix === prefix);
  if (existing >= 0) entries[existing] = { prefix, build };
  else entries.push({ prefix, build });
  entries.sort((a, b) => b.prefix.length - a.prefix.length);
}

/** Test-only: clear the registry between cases. */
export function resetAuthChallenges(): void {
  entries.length = 0;
}

/**
 * Test-only: snapshot/restore the registry. The registry is a process-wide
 * singleton shared with the live app (a module registers its challenge once,
 * when its router is built). A unit test that mutates it via
 * `resetAuthChallenges` would otherwise LEAK — wiping the app's registration
 * for every test file that runs afterwards in the same `bun test` process. Wrap
 * such a test with `beforeAll(snapshot)` / `afterAll(restore)` so it leaves the
 * registry exactly as it found it, making cross-file order irrelevant.
 */
export function snapshotAuthChallenges(): readonly Entry[] {
  return entries.slice();
}
export function restoreAuthChallenges(snapshot: readonly Entry[]): void {
  entries.length = 0;
  entries.push(...snapshot);
}

/** Resolve the challenge builder for a request path, if any prefix matches. */
export function resolveAuthChallenge(path: string): AuthChallengeBuilder | undefined {
  return entries.find((e) => path === e.prefix || path.startsWith(`${e.prefix}/`))?.build;
}

/**
 * Middleware that, after the downstream chain runs, attaches a
 * `WWW-Authenticate` challenge to a 401 response. Never overwrites a challenge
 * a handler already set. Mounted once, near the top of the pipeline, so it
 * wraps the auth middleware.
 *
 * Precedence:
 *   0. A response a proxy relayed (`Proxy-Status: …; received-status=`) is the
 *      upstream's: its 401 says nothing about the caller's platform credential.
 *   1. A handler-set `WWW-Authenticate` is left untouched.
 *   2. A registered (RFC 9728) challenge on a matching path prefix —
 *      e.g. the MCP resource-metadata challenge — wins next.
 *   3. Otherwise — no builder matched, or the one that did declined — every
 *      401 falls back to the generic RFC 6750 §3 Bearer challenge:
 *      `Bearer error="invalid_token"` when the request carried a bearer
 *      credential that failed validation, bare `Bearer` when it carried none
 *      (§3.1 says the error code SHOULD be omitted in that case).
 */
export function authChallengeResponder(): MiddlewareHandler<AppEnv> {
  return async (c: Context<AppEnv>, next) => {
    await next();
    if (c.res.status !== 401) return;
    if (c.res.headers.has("WWW-Authenticate") || isRelayedResponse(c.res.headers)) return;
    const build = resolveAuthChallenge(c.req.path);
    const credentialPresented = parseBearer(c.req.header("Authorization")) !== null;
    const challenge =
      build?.({ origin: getPublicAppOrigin(), path: c.req.path, credentialPresented }) ??
      (credentialPresented ? 'Bearer error="invalid_token"' : "Bearer");

    const headers = new Headers(c.res.headers);
    headers.set("WWW-Authenticate", challenge);
    c.res = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers,
    });
  };
}
