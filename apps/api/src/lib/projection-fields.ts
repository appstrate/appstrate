// SPDX-License-Identifier: Apache-2.0

/** The keys a `?fields=` selector accepts, read by the route and by its OpenAPI parameter. */

export const INTEGRATION_LIST_FIELDS = [
  "id",
  "manifest",
  "orgId",
  "source",
  "active",
  "block_user_connections",
  "refuse_broader_connections",
  "organization",
  "user_connections_blocked",
] as const;

/** `models` is the heavy one: the whole catalog offer of a provider. */
export const MODEL_PROVIDER_REGISTRY_FIELDS = [
  "providerId",
  "displayName",
  "iconUrl",
  "description",
  "docsUrl",
  "apiShape",
  "defaultBaseUrl",
  "baseUrlOverridable",
  "authMode",
  "configProviderId",
  "featured",
  "live_model_search",
  "models",
] as const;
