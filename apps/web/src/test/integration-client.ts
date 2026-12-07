// SPDX-License-Identifier: Apache-2.0

import type { IntegrationClient } from "../hooks/use-integrations.ts";
import type { ReachAccess } from "../lib/reach-axes.ts";

/** A client's fields, its access's parts named at the top level. */
export type ClientOverrides = Partial<Omit<IntegrationClient, "access">> & Partial<ReachAccess>;

/** An OAuth client as a list reads it: homed in `spc_home`, reaching nothing else, every action allowed. */
export function integrationClient(
  ref: string,
  {
    all_personal_spaces = false,
    all_team_spaces = false,
    space_ids = [],
    ...overrides
  }: ClientOverrides = {},
): IntegrationClient {
  return {
    client_ref: ref,
    home_space_id: "spc_home",
    access: { all_personal_spaces, all_team_spaces, space_ids },
    allowed_actions: ["edit", "delete", "manage_access"],
    default_in_use: false,
    client_id: `${ref}.apps.example.com`,
    client_id_fingerprint: null,
    last_refresh_error: null,
    last_refresh_error_at: null,
    auto_provisioned: false,
    has_client_secret: true,
    token_endpoint_auth_method: null,
    redirect_uri: null,
    system_client_ref: null,
    available: true,
    connection_count: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}
