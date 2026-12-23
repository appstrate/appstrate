// SPDX-License-Identifier: Apache-2.0

/**
 * End-user mapping service.
 *
 * When an end-user authenticates via the OIDC flow for a specific space,
 * this service maps the global Better Auth `user` identity to a space-
 * scoped `end_users` row — creating both the `end_users` record and the
 * module-owned `oidc_end_user_profiles` shadow row on first sight.
 *
 * Resolution order (mirrors the Google Accounts → per-service profile model):
 *   1. Join `end_users ⋈ oidc_end_user_profiles` on `authUserId` within the
 *      target `spaceId`. If a profile already links this auth identity
 *      to an end-user in this space, return it.
 *   2. If the auth identity's email is strictly verified, look for an API-
 *      created `end_users` row in this space with the same email AND no profile
 *      row yet (or a profile row with `authUserId IS NULL`). If found, link it.
 *   3. Otherwise create a fresh `end_users` row + companion profile row.
 *
 * All linking steps handle the race where two concurrent token issuances hit
 * the same auth identity simultaneously. On unique-constraint violation we
 * re-fetch rather than propagate the error.
 *
 * The core `end_users` table is NEVER widened — `authUserId`,
 * `status`, and `emailVerified` live on `oidc_end_user_profiles`, keyed by
 * `end_user_id`: core `end_users` has no OIDC vocabulary.
 */

import { eq, and, isNull, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { endUsers, spaces } from "@appstrate/db/schema";
import { isUniqueViolation } from "../../../lib/db-helpers.ts";
import { logger } from "../../../lib/logger.ts";
import { prefixedId } from "@appstrate/db/ids";
import { SPACE_CONTEXT_COLUMNS, type SpaceContextRow } from "../../../lib/space-lookup.ts";
import type { AuthIdentity } from "../auth/types.ts";
import { oidcEndUserProfiles } from "@appstrate/db/schema";

/**
 * Load a space row by id — shared helper for callers that need the
 * full `SpaceContextRow` shape outside the Hono middleware chain (e.g. the
 * access-token claim extension in `auth/plugins.ts`, which holds only the
 * client's `referencedSpaceId` at token-mint time). Returns `null`
 * if the space has been deleted between client registration and
 * token mint.
 */
export async function loadSpaceById(spaceId: string): Promise<SpaceContextRow | null> {
  const [row] = await db
    .select(SPACE_CONTEXT_COLUMNS)
    .from(spaces)
    .where(eq(spaces.id, spaceId))
    .limit(1);
  return row ?? null;
}

async function requireSpaceById(spaceId: string): Promise<SpaceContextRow> {
  const space = await loadSpaceById(spaceId);
  if (!space) {
    throw new Error(`OIDC: space '${spaceId}' not found`);
  }
  return space;
}

interface ResolvedEndUser {
  endUserId: string;
  spaceId: string;
  orgId: string;
  email: string | null;
  name: string | null;
}

/**
 * Thrown when the OIDC flow cannot safely create / adopt an end-user because
 * a row with the same email already exists in the space and the auth
 * identity has not strictly verified ownership of that email. Bubbling up an
 * explicit error (rather than silently adopting or raw-crashing on the unique
 * index) prevents account-takeover via unverified login.
 */
export class UnverifiedEmailConflictError extends Error {
  readonly spaceId: string;
  readonly email: string;
  constructor(spaceId: string, email: string) {
    super(
      `OIDC: an end-user with email '${email}' already exists in space '${spaceId}' ` +
        `and the authenticating identity has not verified the email address. Refusing to link.`,
    );
    this.name = "UnverifiedEmailConflictError";
    this.spaceId = spaceId;
    this.email = email;
  }
}

/** Thrown by `resolveOrCreateEndUser` step 3 when the client's `allowSignup` is `false`. */
export class SpaceSignupClosedError extends Error {
  readonly spaceId: string;
  readonly authUserId: string;
  constructor(spaceId: string, authUserId: string) {
    super(`OIDC: signup is disabled for space '${spaceId}'`);
    this.name = "SpaceSignupClosedError";
    this.spaceId = spaceId;
    this.authUserId = authUserId;
  }
}

/**
 * Resolve (or create) the space-scoped end-user for an authenticated
 * Better Auth identity.
 *
 * Accepts either a fully-loaded `SpaceContextRow` (preferred — callers on the
 * hot path like the access-token claim extension in `auth/plugins.ts` load the
 * space once per token mint and pass it through) or a bare `spaceId` string
 * (kept for the integration tests and any caller that hasn't threaded the
 * middleware-resolved `space` through yet — the function loads the row itself
 * and throws a clear error if the space is missing).
 *
 * ## Race-safety invariant
 *
 * Two concurrent token-mint closures for the same `authUser.id` +
 * `spaceId` are race-safe without a top-level transaction because
 * each step is individually atomic:
 *
 *  1. `findLinkedEndUser` — single SELECT. Idempotent.
 *  2. `adoptEndUserByEmail` — SELECT then `linkProfileAtomic` which is an
 *     upsert with `WHERE auth_user_id IS NULL`. Only one caller wins; the
 *     loser re-fetches via step 1. An unverified email adopts nothing: a row
 *     with that email is refused, unless step 1, asked again, finds it linked.
 *  3. `createEndUser` — INSERT `end_users` + INSERT `oidc_end_user_profiles`
 *     wrapped in `db.transaction()`. If the email index collides (another
 *     concurrent insert won), the whole transaction rolls back and we
 *     retry from step 1.
 *
 * A single enveloping transaction would NOT make this safer — two
 * concurrent SERIALIZABLE transactions doing the same SELECT-then-INSERT
 * still collide at commit time. The retry-on-unique-violation pattern
 * below is the correct concurrent-insert idiom.
 */
export async function resolveOrCreateEndUser(
  authUser: AuthIdentity,
  spaceOrId: SpaceContextRow | string,
  policy: { allowSignup: boolean },
): Promise<ResolvedEndUser> {
  const space = typeof spaceOrId === "string" ? await requireSpaceById(spaceOrId) : spaceOrId;
  const spaceId = space.id;
  // Step 1: already linked via oidc_end_user_profiles → return existing end-user.
  const linked = await findLinkedEndUser(authUser.id, spaceId);
  if (linked) return linked;

  // Step 2: API-created end-user with matching email, not yet linked to any auth identity.
  // Strict === true guard: reject undefined / null / false to prevent takeover when
  // SMTP verification is disabled or the auth provider reports an unverified address.
  const email = authUser.email ? authUser.email.toLowerCase().trim() : null;
  if (email && authUser.emailVerified === true) {
    const adopted = await adoptEndUserByEmail(authUser, spaceId);
    if (adopted) return adopted;
  } else if (email) {
    // Email is known but not strictly verified — if a row with this email already
    // exists in the space, we MUST NOT silently create a duplicate or adopt.
    // Refuse and let the caller surface a "verify your email" prompt.
    const clash = await db
      .select({ id: endUsers.id })
      .from(endUsers)
      .where(and(eq(endUsers.spaceId, spaceId), eq(endUsers.email, email)))
      .limit(1);
    if (clash.length > 0) {
      // A concurrent sign-in of this identity may have created that row since step 1.
      const linkedSince = await findLinkedEndUser(authUser.id, spaceId);
      if (linkedSince) return linkedSince;
      throw new UnverifiedEmailConflictError(spaceId, email);
    }
  }

  // Step 3: signup gate. Closed clients reject fresh creation — the admin
  // must pre-create the end-user via the headless API.
  if (!policy.allowSignup) throw new SpaceSignupClosedError(spaceId, authUser.id);
  return createEndUser(authUser, space);
}

async function findLinkedEndUser(
  authUserId: string,
  spaceId: string,
): Promise<ResolvedEndUser | null> {
  const [row] = await db
    .select({
      endUserId: endUsers.id,
      spaceId: endUsers.spaceId,
      orgId: endUsers.orgId,
      email: endUsers.email,
      name: endUsers.name,
    })
    .from(oidcEndUserProfiles)
    .innerJoin(endUsers, eq(endUsers.id, oidcEndUserProfiles.endUserId))
    .where(and(eq(oidcEndUserProfiles.authUserId, authUserId), eq(endUsers.spaceId, spaceId)))
    .limit(1);
  return row ?? null;
}

async function adoptEndUserByEmail(
  authUser: AuthIdentity,
  spaceId: string,
): Promise<ResolvedEndUser | null> {
  const email = authUser.email.toLowerCase().trim();

  // LEFT JOIN so we pick up end_users with no profile row yet (orphaned API-created).
  const [candidate] = await db
    .select({
      endUserId: endUsers.id,
      spaceId: endUsers.spaceId,
      orgId: endUsers.orgId,
      email: endUsers.email,
      name: endUsers.name,
      existingAuthUserId: oidcEndUserProfiles.authUserId,
    })
    .from(endUsers)
    .leftJoin(oidcEndUserProfiles, eq(oidcEndUserProfiles.endUserId, endUsers.id))
    .where(
      and(
        eq(endUsers.spaceId, spaceId),
        eq(endUsers.email, email),
        // Not already linked to a DIFFERENT auth identity.
        // (Either no profile row at all, or profile row with null authUserId.)
        sql`(${oidcEndUserProfiles.authUserId} IS NULL OR ${oidcEndUserProfiles.authUserId} = ${authUser.id})`,
      ),
    )
    .limit(1);

  if (!candidate) return null;

  const result = {
    endUserId: candidate.endUserId,
    spaceId: candidate.spaceId,
    orgId: candidate.orgId,
    email: candidate.email,
    name: candidate.name,
  };

  // If a profile row already exists and already links to this auth identity, we're done.
  if (candidate.existingAuthUserId === authUser.id) return result;

  // Otherwise upsert the profile row with this auth identity.
  const linked = await linkProfileAtomic(candidate.endUserId, authUser.id);
  // Lost the race — re-fetch via step 1.
  if (!linked) return findLinkedEndUser(authUser.id, spaceId);

  logger.info("Linked existing end-user to OIDC auth identity", {
    module: "oidc",
    endUserId: candidate.endUserId,
    authUserId: authUser.id,
    spaceId,
  });
  return result;
}

/**
 * Atomically upsert the profile row so the link only succeeds if no other
 * auth identity has claimed this end-user in the meantime.
 *
 * Returns `true` if we won the race, `false` if somebody else did.
 *
 * Invariant: this function is reached only via `adoptEndUserByEmail`, which
 * is guarded upstream by `authUser.emailVerified === true` (see
 * `resolveOrCreateEndUser` step 2). Consequently `emailVerified: true` on
 * the profile row reflects the real auth-time state rather than a hardcoded
 * placeholder. Do not call this function from any new path that has not
 * enforced the same guard — use `adoptEndUserByEmail` instead.
 */
async function linkProfileAtomic(endUserId: string, authUserId: string): Promise<boolean> {
  const now = new Date();
  const rows = await db
    .insert(oidcEndUserProfiles)
    .values({
      endUserId,
      authUserId,
      emailVerified: true,
      status: "active",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: oidcEndUserProfiles.endUserId,
      set: { authUserId, emailVerified: true, updatedAt: now },
      where: isNull(oidcEndUserProfiles.authUserId),
    })
    .returning({ endUserId: oidcEndUserProfiles.endUserId });
  return rows.length > 0;
}

/**
 * Atomically create a new `end_users` row + companion
 * `oidc_end_user_profiles` row in a single DB transaction. If the profile
 * insert fails, the end-user insert is rolled back so we never leave a
 * dangling `end_users` row with no shadow profile.
 *
 * On unique-constraint violation (another concurrent sign-in won the race
 * and created the same email/authUserId first), we fall through to
 * `findLinkedEndUser` / `adoptEndUserByEmail` — the committed row from the
 * other transaction is now visible and the resolution completes without
 * a duplicate.
 */
async function createEndUser(
  authUser: AuthIdentity,
  space: SpaceContextRow,
): Promise<ResolvedEndUser> {
  const spaceId = space.id;
  const endUserId = prefixedId("eu");
  const email = authUser.email ? authUser.email.toLowerCase().trim() : null;
  const now = new Date();

  try {
    const row = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(endUsers)
        .values({
          id: endUserId,
          spaceId,
          orgId: space.orgId,
          externalId: email, // OIDC-created end-users use email as externalId by default
          email,
          name: authUser.name ?? email,
          createdAt: now,
          updatedAt: now,
        })
        .returning({
          endUserId: endUsers.id,
          spaceId: endUsers.spaceId,
          orgId: endUsers.orgId,
          email: endUsers.email,
          name: endUsers.name,
        });
      if (inserted.length === 0) {
        throw new Error("OIDC: failed to create end-user row");
      }
      await tx.insert(oidcEndUserProfiles).values({
        endUserId,
        authUserId: authUser.id,
        emailVerified: authUser.emailVerified === true,
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      return inserted[0]!;
    });
    logger.info("Created end-user via OIDC", {
      module: "oidc",
      endUserId,
      authUserId: authUser.id,
      spaceId,
    });
    return row;
  } catch (err) {
    // Unique-constraint race on the email or external-id index → re-run step 1, then step 2.
    // The losing transaction was rolled back wholesale (end_users + profile
    // row both absent), so we retry against the committed state of the
    // winning transaction.
    if (isUniqueViolation(err)) {
      const linked = await findLinkedEndUser(authUser.id, spaceId);
      if (linked) return linked;
      if (authUser.email && authUser.emailVerified === true) {
        const adopted = await adoptEndUserByEmail(authUser, spaceId);
        if (adopted) return adopted;
      }
    }
    throw err;
  }
}

/**
 * Light-weight lookup used by the auth strategy when the incoming JWT already
 * carries `endUserId` + `spaceId` claims — skip the full resolve path and
 * just pull the owning org.
 */
export async function lookupEndUser(
  endUserId: string,
): Promise<(ResolvedEndUser & { status: string }) | null> {
  const [row] = await db
    .select({
      endUserId: endUsers.id,
      spaceId: endUsers.spaceId,
      orgId: endUsers.orgId,
      email: endUsers.email,
      name: endUsers.name,
      status: oidcEndUserProfiles.status,
    })
    .from(endUsers)
    .leftJoin(oidcEndUserProfiles, eq(oidcEndUserProfiles.endUserId, endUsers.id))
    .where(eq(endUsers.id, endUserId))
    .limit(1);
  if (!row) return null;
  return { ...row, status: row.status ?? "active" };
}
