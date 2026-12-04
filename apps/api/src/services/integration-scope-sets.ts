// SPDX-License-Identifier: Apache-2.0

/**
 * Scope sets (`integration_scope_sets`): named lists of OAuth scopes of one auth of one
 * integration, defined for the whole organization and offered by the connect dialog.
 *
 * Write-strict, read-lenient: a write requires an oauth2 auth with a `scope_catalog` and every
 * scope in it; a read reports in `unknown_scopes` the stored scopes the current catalog no longer
 * lists instead of refusing.
 */

import { and, asc, count, desc, eq, exists, isNull, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  connectionRequestRecipients,
  connectionRequests,
  integrationScopeSets,
} from "@appstrate/db/schema";
import {
  partitionScopesByAuthCatalog,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import { conflict, invalidRequest, notFound, validationFailed } from "../lib/errors.ts";
import { isUniqueViolation, isUuid } from "../lib/db-helpers.ts";
import { toISORequired } from "../lib/date-helpers.ts";
import type { OrgScope } from "../lib/scope.ts";
import { loadManifestOrThrow } from "./integration-connections.ts";
import { renotifyScopeSetRequests } from "./connection-requests.ts";
import { deleteConnectionRequestNotices } from "./state/notifications.ts";

const SCOPE_SETS_PER_AUTH_MAX = 50;
const NAME_TAKEN_CONSTRAINT = "uq_integration_scope_sets_name";

type ManifestAuth = NonNullable<IntegrationManifest["auths"]>[string];
type ScopeSetRow = typeof integrationScopeSets.$inferSelect;

interface ScopeSetWire {
  id: string;
  auth_key: string;
  name: string;
  description: string | null;
  scopes: string[];
  unknown_scopes: string[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Guard caller-supplied `scopes` against the auth's `scope_catalog` (§7.4): a typo is otherwise
 * carried to the provider's consent screen, where it fails as an opaque `invalid_scope`.
 * Membership (and the no-catalog carve-out) is `partitionScopesByAuthCatalog`.
 */
export function assertScopesInAuthCatalog(
  auth: { scope_catalog?: readonly { value: string }[] },
  authKey: string,
  scopes: readonly string[] | undefined,
): void {
  const { undeclared } = partitionScopesByAuthCatalog(auth, scopes);
  if (undeclared.length === 0) return;
  throw validationFailed([
    {
      field: "scopes",
      code: "scope_not_in_catalog",
      title: "Scope Not in Catalog",
      message: `Scopes not declared in scope_catalog of auth '${authKey}': ${undeclared.join(", ")}`,
    },
  ]);
}

function lookupAuth(manifest: IntegrationManifest, authKey: string): ManifestAuth {
  const auth = manifest.auths?.[authKey];
  if (!auth) throw notFound(`Integration '${manifest.name}' has no auth '${authKey}'`);
  return auth;
}

/** The auth a set is written against: oauth2, with a catalog to choose from. */
function assertScopeSetAuth(auth: ManifestAuth, authKey: string): void {
  if (auth.type !== "oauth2") {
    throw invalidRequest(`Auth '${authKey}' is type '${auth.type}', not oauth2: it has no scopes`);
  }
  if (!auth.scope_catalog || auth.scope_catalog.length === 0) {
    throw invalidRequest(`Auth '${authKey}' declares no scope_catalog: there is nothing to choose`);
  }
}

function toWire(row: ScopeSetRow, auth: ManifestAuth | undefined): ScopeSetWire {
  // An auth the manifest no longer declares leaves every stored scope unknown.
  const unknown = auth
    ? new Set(partitionScopesByAuthCatalog(auth, row.scopes).undeclared)
    : new Set(row.scopes);
  return {
    id: row.id,
    auth_key: row.authKey,
    name: row.name,
    description: row.description,
    scopes: row.scopes,
    unknown_scopes: row.scopes.filter((s) => unknown.has(s)),
    createdAt: toISORequired(row.createdAt),
    updatedAt: toISORequired(row.updatedAt),
  };
}

/** The audited view of a set. */
export function auditedScopeSet(
  set: Pick<ScopeSetWire, "auth_key" | "name" | "description" | "scopes">,
) {
  return {
    authKey: set.auth_key,
    name: set.name,
    description: set.description,
    scopes: set.scopes,
  };
}

export async function listScopeSets(
  scope: OrgScope,
  packageId: string,
  authKey: string,
): Promise<ScopeSetWire[]> {
  const manifest = await loadManifestOrThrow(scope, packageId);
  const auth = lookupAuth(manifest, authKey);
  const rows = await db
    .select()
    .from(integrationScopeSets)
    .where(
      and(
        eq(integrationScopeSets.orgId, scope.orgId),
        eq(integrationScopeSets.packageId, packageId),
        eq(integrationScopeSets.authKey, authKey),
      ),
    )
    .orderBy(asc(integrationScopeSets.name));
  return rows.map((row) => toWire(row, auth));
}

export async function createScopeSet(
  scope: OrgScope,
  packageId: string,
  authKey: string,
  actorUserId: string | null,
  input: { name: string; description: string | null; scopes: string[] },
): Promise<ScopeSetWire> {
  const manifest = await loadManifestOrThrow(scope, packageId);
  const auth = lookupAuth(manifest, authKey);
  assertScopeSetAuth(auth, authKey);
  assertScopesInAuthCatalog(auth, authKey, input.scopes);

  try {
    // The cap counts rows that may not exist yet, which no row lock covers: writers of one auth
    // take an advisory lock, so two concurrent creates cannot both count under it.
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`scope-sets:${scope.orgId}:${packageId}:${authKey}`})::bigint)`,
      );
      const [existing] = await tx
        .select({ n: count() })
        .from(integrationScopeSets)
        .where(
          and(
            eq(integrationScopeSets.orgId, scope.orgId),
            eq(integrationScopeSets.packageId, packageId),
            eq(integrationScopeSets.authKey, authKey),
          ),
        );
      if ((existing?.n ?? 0) >= SCOPE_SETS_PER_AUTH_MAX) {
        throw conflict(
          "scope_sets_limit",
          `At most ${SCOPE_SETS_PER_AUTH_MAX} scope sets per integration auth`,
        );
      }
      const [row] = await tx
        .insert(integrationScopeSets)
        .values({
          orgId: scope.orgId,
          packageId,
          authKey,
          name: input.name,
          description: input.description,
          scopes: input.scopes,
          createdBy: actorUserId,
        })
        .returning();
      return toWire(row!, auth);
    });
  } catch (err) {
    if (isUniqueViolation(err, NAME_TAKEN_CONSTRAINT)) throw nameTaken(input.name);
    throw err;
  }
}

/** A PATCH body: absent = unchanged, `description: null` clears. */
interface ScopeSetPatch {
  name?: string;
  description?: string | null;
  scopes?: string[];
}

export async function updateScopeSet(
  scope: OrgScope,
  packageId: string,
  scopeSetId: string,
  patch: ScopeSetPatch,
): Promise<{ previous: ScopeSetWire; updated: ScopeSetWire }> {
  const manifest = await loadManifestOrThrow(scope, packageId);
  const row = await readRow(scope, packageId, scopeSetId);
  const auth = manifest.auths?.[row.authKey];
  // Only a change of scopes is judged against the catalog; a rename leaves stored scopes alone.
  if (patch.scopes !== undefined) {
    const declared = lookupAuth(manifest, row.authKey);
    assertScopeSetAuth(declared, row.authKey);
    assertScopesInAuthCatalog(declared, row.authKey, patch.scopes);
  }

  let updated: ScopeSetRow;
  try {
    const [written] = await db
      .update(integrationScopeSets)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.scopes !== undefined ? { scopes: patch.scopes } : {}),
        updatedAt: new Date(),
      })
      .where(rowFilter(scope, packageId, scopeSetId))
      .returning();
    if (!written) throw notFound("Scope set not found");
    updated = written;
  } catch (err) {
    if (patch.name !== undefined && isUniqueViolation(err, NAME_TAKEN_CONSTRAINT)) {
      throw nameTaken(patch.name);
    }
    throw err;
  }
  // What the set's requests expect moved: their recipients who no longer cover it are asked again.
  if (row.scopes.join(" ") !== updated.scopes.join(" ")) {
    await renotifyScopeSetRequests(scope.orgId, scopeSetId);
  }
  return { previous: toWire(row, auth), updated: toWire(updated, auth) };
}

/**
 * Deletes a set no open request uses; refuses with a 409 listing the open requests (a recipient
 * has neither declined nor been fulfilled). Closed requests go with the set through the FK cascade.
 */
export async function deleteScopeSet(
  scope: OrgScope,
  packageId: string,
  scopeSetId: string,
): Promise<Pick<ScopeSetWire, "auth_key" | "name" | "description" | "scopes">> {
  if (!isUuid(scopeSetId)) throw notFound("Scope set not found");
  // The closed requests' notices carry no FK, so go in the same transaction.
  return db.transaction(async (tx) => {
    // Locked: a request being created on the set waits for this check, or sees the set gone.
    const [row] = await tx
      .select()
      .from(integrationScopeSets)
      .where(rowFilter(scope, packageId, scopeSetId))
      .for("update");
    if (!row) throw notFound("Scope set not found");
    const open = await tx
      .select({ id: connectionRequests.id, spaceId: connectionRequests.spaceId })
      .from(connectionRequests)
      .where(
        and(
          eq(connectionRequests.scopeSetId, scopeSetId),
          exists(
            tx
              .select({ one: sql`1` })
              .from(connectionRequestRecipients)
              .where(
                and(
                  eq(connectionRequestRecipients.requestId, connectionRequests.id),
                  isNull(connectionRequestRecipients.declinedAt),
                  isNull(connectionRequestRecipients.fulfilledAt),
                ),
              ),
          ),
        ),
      )
      .orderBy(desc(connectionRequests.createdAt), desc(connectionRequests.id));
    if (open.length > 0) {
      throw conflict(
        "scope_set_in_use",
        `Scope set '${row.name}' is used by ${open.length} open connection request(s): cancel them before deleting it`,
        { requests: open.map((r) => ({ id: r.id, spaceId: r.spaceId })) },
      );
    }
    await tx.delete(integrationScopeSets).where(rowFilter(scope, packageId, scopeSetId));
    await deleteConnectionRequestNotices(tx, scope.orgId, {
      key: "scope_set_id",
      value: scopeSetId,
    });
    return {
      auth_key: row.authKey,
      name: row.name,
      description: row.description,
      scopes: row.scopes,
    };
  });
}

function nameTaken(name: string) {
  return conflict("scope_set_name_taken", `A scope set named '${name}' already exists`);
}

function rowFilter(scope: OrgScope, packageId: string, scopeSetId: string) {
  return and(
    eq(integrationScopeSets.id, scopeSetId),
    eq(integrationScopeSets.orgId, scope.orgId),
    eq(integrationScopeSets.packageId, packageId),
  );
}

/** A set that is not a row UUID, or not this org's for this integration, is a 404. */
async function readRow(
  scope: OrgScope,
  packageId: string,
  scopeSetId: string,
): Promise<ScopeSetRow> {
  if (!isUuid(scopeSetId)) throw notFound("Scope set not found");
  const [row] = await db
    .select()
    .from(integrationScopeSets)
    .where(rowFilter(scope, packageId, scopeSetId))
    .limit(1);
  if (!row) throw notFound("Scope set not found");
  return row;
}
