// SPDX-License-Identifier: Apache-2.0

/**
 * Request-side gate for the run-kickoff connect-offer relay: the
 * caller ASKED for a `connect_url` (`RUN_CONNECT_OFFERS_HEADER`, whose docblock
 * says who may), and the actor could have minted the same link by hand — it
 * holds `integrations:connect`, the permission guarding the connect routes.
 */

import type { Context } from "hono";
import { RUN_CONNECT_OFFERS_HEADER } from "@appstrate/core/start-run-client";
import { callerPermissions } from "./permissions.ts";
import { connectionPrincipal, writesDelegated } from "./connection-principal.ts";
import type { AppEnv } from "../types/index.ts";
import { callerBlockLifts } from "./package-access.ts";
import type { BlockLifts } from "../services/package-settings.ts";

export interface ConnectOfferPolicy {
  /** Actor holds `integrations:connect` — may be handed a connect capability. */
  canConnect: boolean;
  /** The levels of `block_user_connections` the actor lifts. */
  lifts: BlockLifts;
  /** The caller is bound (`writesDelegated`): its links write and reconnect space-scope rows only. */
  delegated: boolean;
}

/**
 * Exact, not truthy: a capability-granting switch must be asked for in the
 * documented spelling, so a proxy's `0` or an echoed default cannot turn it on.
 */
const OPT_IN_VALUE = "1";

/**
 * `null` when the header is absent or carries another value — the
 * overwhelmingly common case, and the one that must cost nothing downstream.
 */
export function connectOfferPolicyFromRequest(
  c: Context<AppEnv>,
  /** The caller's in the space the links connect in, when it is not the request's own. */
  permissions: ReadonlySet<string> = callerPermissions(c),
): ConnectOfferPolicy | null {
  if (c.req.header(RUN_CONNECT_OFFERS_HEADER) !== OPT_IN_VALUE) return null;
  return {
    canConnect: permissions.has("integrations:connect"),
    lifts: callerBlockLifts(c, permissions),
    delegated: writesDelegated(connectionPrincipal(c)),
  };
}
