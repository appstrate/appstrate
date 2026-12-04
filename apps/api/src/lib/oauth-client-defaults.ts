// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";

/**
 * `space_packages.oauth_client_defaults`: auth key → `integration_oauth_clients.id`. The column's
 * CHECK holds the same shape; a row that fails it is a defect to surface, never to read around.
 */
const oauthClientDefaultsSchema = z.record(z.string().min(1), z.string().min(1));

/** The map as stored; throws a `ZodError` (a 500) on any other shape. */
export function parseOauthClientDefaults(value: unknown): Record<string, string> {
  return oauthClientDefaultsSchema.parse(value);
}

/** Validate one entry before it is merged into the stored map. */
export function assertOauthClientDefaultEntry(authKey: string, clientId: string): void {
  oauthClientDefaultsSchema.parse({ [authKey]: clientId });
}
