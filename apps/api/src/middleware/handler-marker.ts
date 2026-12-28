// SPDX-License-Identifier: Apache-2.0

/**
 * Tag a middleware so its MOUNT can be read back off Hono's route table.
 *
 * Several invariants in this API are properties of *where* a middleware is
 * mounted rather than of what it does at runtime — "this route de-duplicates
 * on `Idempotency-Key`" (`middleware/idempotency.ts`), "this route proves
 * permission before it looks an agent up" (`middleware/guards.ts`). A
 * hand-maintained list of such routes drifts away from the mounts silently; a
 * marker carried by the middleware itself cannot.
 *
 * A symbol property rather than `handler.name`: a name survives neither
 * wrapping nor minification. The property survives minification, and survives
 * wrapping because {@link hasHandlerMarker} explicitly unwraps.
 */

import type { Context, MiddlewareHandler } from "hono";
import { findTargetHandler } from "hono/utils/handler";
import type { AppEnv } from "../types/index.ts";

/** Stamp `marker` on `handler` and return it, for a factory to `return` directly. */
export function markHandler<T extends object>(
  handler: T,
  marker: symbol,
  value: unknown = true,
): T {
  Object.defineProperty(handler, marker, { value });
  return handler;
}

/** Mount `guard` on the requests `applies` to alone: its markers are read off the route all the same. */
export function guardWhen(
  applies: (c: Context<AppEnv>) => boolean,
  guard: MiddlewareHandler<AppEnv>,
): MiddlewareHandler<AppEnv> {
  const conditional: MiddlewareHandler<AppEnv> = async (c, next) =>
    applies(c) ? guard(c, next) : next();
  for (const marker of Object.getOwnPropertySymbols(guard)) {
    markHandler(conditional, marker, readHandlerMarker(guard, marker));
  }
  return conditional;
}

/**
 * True when `handler` carries `marker`.
 *
 * The marker is read *through* Hono's own handler wrapping. `app.route(path,
 * sub)` re-wraps every handler of `sub` when the sub-app installed its own
 * `onError()` (hono 5 `hono-base.js` `route()`), keeping the original only
 * under the `COMPOSED_HANDLER` property. A naive property read on the wrapper
 * returns `undefined`, so every marker mounted on a sub-router with an
 * `onError()` would silently read as absent. `findTargetHandler` is Hono's own
 * recursive unwrapper for exactly that property, so this tracks their wrapping
 * instead of guessing at it.
 */
export function hasHandlerMarker(handler: unknown, marker: symbol): boolean {
  return readHandlerMarker(handler, marker) === true;
}

/** The value stamped under `marker` (e.g. a guard's requirement string), or `undefined`. */
export function readHandlerMarker(handler: unknown, marker: symbol): unknown {
  if (typeof handler !== "function") return undefined;
  const target = findTargetHandler(handler as (...args: never[]) => unknown);
  return (target as unknown as Record<symbol, unknown>)[marker];
}
