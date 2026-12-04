// SPDX-License-Identifier: Apache-2.0

import type { Context } from "hono";
import type { ModelConfigProvidedBy } from "@appstrate/db/schema";
import type { AppEnv } from "../../types/index.ts";
import { isUserPrincipal } from "../../lib/principal.ts";
import { lookupCatalogModel, piProviderOf, restrictsToOffer } from "../model-catalog.ts";
import { catalogFamilyOf, getModelProvider, isOAuthModelProvider } from "./registry.ts";

/**
 * The provider a configuration of `providerId`'s family is stored under: the family's own
 * registered provider when there is one (`claude-code` → `anthropic`), else `providerId`
 * itself (`codex`, whose family `openai-codex` is no registered provider), the family's single
 * member (the registry refuses a second).
 */
export function configProviderOf(providerId: string): string {
  const family = catalogFamilyOf(providerId);
  return getModelProvider(family) ? family : providerId;
}

/** A provider whose endpoint is chosen per configuration (`baseUrlOverridable`). */
export function isGatewayProvider(providerId: string): boolean {
  return getModelProvider(providerId)?.baseUrlOverridable === true;
}

/**
 * Whether a connection of `connectionProviderId` may join a configuration of
 * `configProviderId`: the same catalog family, and for a gateway the same provider.
 */
export function connectionFitsConfig(
  connectionProviderId: string,
  configProviderId: string,
): boolean {
  if (!getModelProvider(connectionProviderId)) return false;
  if (catalogFamilyOf(connectionProviderId) !== catalogFamilyOf(configProviderId)) return false;
  return !isGatewayProvider(configProviderId) || connectionProviderId === configProviderId;
}

/**
 * Whether a connection of `connectionProviderId` serves `modelId` of a configuration of
 * `configProviderId`: it fits, and the model is in its offer (a gateway, or a provider not
 * restricted to its offer, serves any id). A subscription serves only its catalog's ids.
 */
export function servesModel(
  connectionProviderId: string,
  configProviderId: string,
  modelId: string,
): boolean {
  if (!connectionFitsConfig(connectionProviderId, configProviderId)) return false;
  const def = getModelProvider(connectionProviderId)!;
  if (piProviderOf(def) === null) return true;
  return lookupCatalogModel(def, modelId) !== null || !restrictsToOffer(def);
}

/** A connection of a configuration, as the serving order reads it. */
export interface ConnectionCandidate {
  id: string;
  providerId: string;
  ownerUserId: string | null;
  createdAt: Date;
  /** Set aside by whoever manages it: it serves nothing until resumed. */
  suspended: boolean;
}

/**
 * Whether a connection (`ownerUserId`, `null` for the organization's) is of the side a
 * configuration's `provided_by` names. One of the other side serves nothing.
 */
export function connectionFitsSide(
  providedBy: ModelConfigProvidedBy,
  ownerUserId: string | null,
): boolean {
  return (ownerUserId === null) === (providedBy === "organization");
}

/** Who asks for a model of a configuration, and how. */
export interface CandidateQuery {
  /** The configuration's provider. */
  configProviderId: string;
  providedBy: ModelConfigProvidedBy;
  modelId: string;
  /** An alias is never served by a subscription (and lives in an `organization` configuration only). */
  aliased: boolean;
  /** The member whose own connections serve a `members` configuration (`null`: none does). */
  payerUserId: string | null;
  /** The LLM proxy never serves a subscription. */
  viaProxy?: boolean;
}

/**
 * Whether a connection of the configuration may serve the model: of its side — the
 * organization's for `organization`, the payer's own for `members` — and fit for the model.
 */
export function candidateServes(
  c: Pick<ConnectionCandidate, "providerId" | "ownerUserId">,
  query: CandidateQuery,
): boolean {
  return (
    connectionFitsSide(query.providedBy, c.ownerUserId) &&
    (c.ownerUserId === null || c.ownerUserId === query.payerUserId) &&
    // A subscription is a bearer swap: neither the proxy nor an alias's body rewrite runs on one.
    !((query.viaProxy || query.aliased) && isOAuthModelProvider(c.providerId)) &&
    servesModel(c.providerId, query.configProviderId, query.modelId)
  );
}

/**
 * The serving order: subscription (oauth2) before API key, then oldest, then lowest id: two
 * connections written in one transaction share `created_at`, and the tie must not be the
 * database's to break.
 */
export function compareServingOrder(
  a: Pick<ConnectionCandidate, "id" | "providerId" | "createdAt">,
  b: Pick<ConnectionCandidate, "id" | "providerId" | "createdAt">,
): number {
  const rank = (c: typeof a): number => (isOAuthModelProvider(c.providerId) ? 0 : 1);
  return (
    rank(a) - rank(b) ||
    a.createdAt.getTime() - b.createdAt.getTime() ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/**
 * The connections that may serve the model ({@link candidateServes}), in
 * {@link compareServingOrder}. Pure: no read. `connections` are the configuration's.
 */
export function rankCandidates<
  T extends Pick<ConnectionCandidate, "id" | "providerId" | "ownerUserId" | "createdAt">,
>(connections: readonly T[], query: CandidateQuery): T[] {
  return connections.filter((c) => candidateServes(c, query)).sort(compareServingOrder);
}

/**
 * The user whose personal credentials may serve a call of this request: the caller
 * when it is the platform user itself (see `isUserPrincipal`), never a delegate
 * (API key, third-party OAuth token) or an end user.
 */
export function requestPayerUserId(c: Context<AppEnv>): string | null {
  return isUserPrincipal(c) ? c.get("user").id : null;
}
