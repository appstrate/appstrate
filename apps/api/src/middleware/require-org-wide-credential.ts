// SPDX-License-Identifier: Apache-2.0

import type { Context, Next } from "hono";
import type { AppEnv } from "../types/index.ts";
import { forbidden } from "../lib/errors.ts";
import { callerActsOrgWide } from "../lib/package-access.ts";
import { hasHandlerMarker, markHandler } from "./handler-marker.ts";

/** Stamped on {@link requireOrgWideCredential}, so a conformance test can read off the route table
 *  which organization-level writes carry it. */
const ORG_WIDE_CREDENTIAL = Symbol.for("appstrate.orgWideCredential");

/** True when `handler` is a middleware produced by {@link requireOrgWideCredential}. */
export function isOrgWideCredentialGuard(handler: unknown): boolean {
  return hasHandlerMarker(handler, ORG_WIDE_CREDENTIAL);
}

/**
 * Middleware: refuse a write to a level that governs every space unless the caller acts through a
 * user credential unconfined to spaces, on no space-pinned endpoint ({@link callerActsOrgWide}).
 *
 * A credential confined to a space (a pinned MCP endpoint, a space-scoped key) is the boundary
 * that keeps a delegated client inside its space; an organization-level default reaches every
 * space, so the same boundary has to hold on every door that writes one. Mount it after the
 * permission guard of the route: a caller the permission refuses learns nothing from this one.
 */
export function requireOrgWideCredential() {
  return markHandler(async (c: Context<AppEnv>, next: Next) => {
    assertOrgWideCredential(c);
    return next();
  }, ORG_WIDE_CREDENTIAL);
}

/** The same refusal inside a handler, for a route whose body decides whether it writes such a level. */
export function assertOrgWideCredential(c: Context<AppEnv>): void {
  if (!callerActsOrgWide(c)) {
    throw forbidden(
      "Writing a level that governs every space requires a user credential unconfined to spaces.",
    );
  }
}
