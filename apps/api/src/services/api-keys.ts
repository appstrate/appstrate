// SPDX-License-Identifier: Apache-2.0

import { eq, and, isNull, lt, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  apiKeys,
  user as userTable,
  profiles,
  organizations,
  organizationMembers,
} from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { logger } from "../lib/logger.ts";
import { forbidden } from "../lib/errors.ts";
import { lockOrgMember } from "./space-members.ts";
import type { ApiKeyInfo } from "@appstrate/shared-types";
import type { OrgRole } from "../types/index.ts";
import { toISO, toISORequired } from "../lib/date-helpers.ts";
import type { SpaceScope, OrgScope } from "../lib/scope.ts";

/**
 * `apst_` + 30 base62 random chars (~178 bits) + 6 base62 chars of CRC32: a
 * secret scanner can validate a leaked key offline, and auth drops a malformed
 * one without a database round-trip.
 */
export const API_KEY_PREFIX = "apst_";
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const RANDOM_LENGTH = 30;
const CHECKSUM_LENGTH = 6;
const API_KEY_RE = new RegExp(
  `^${API_KEY_PREFIX}([0-9A-Za-z]{${RANDOM_LENGTH}})([0-9A-Za-z]{${CHECKSUM_LENGTH}})$`,
);
/** Stored and displayed so a holder can tell keys apart: the prefix + 8 random chars. */
const DISPLAY_PREFIX_LENGTH = API_KEY_PREFIX.length + 8;

function randomBase62(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length))) {
      // 248 = 4 × 62: dropping the top 8 byte values keeps every digit equiprobable.
      if (byte < 248 && out.length < length) out += BASE62[byte % 62];
    }
  }
  return out;
}

function checksum(random: string): string {
  let n = Bun.hash.crc32(random);
  let out = "";
  for (let i = 0; i < CHECKSUM_LENGTH; i++) {
    out = BASE62[n % 62] + out;
    n = Math.floor(n / 62);
  }
  return out;
}

/** Generate a new API key in the current checksummed format. */
export function generateApiKey(): string {
  const random = randomBase62(RANDOM_LENGTH);
  return `${API_KEY_PREFIX}${random}${checksum(random)}`;
}

/** Shape and checksum only — no lookup. A `false` here never reaches the database. */
export function isWellFormedApiKey(rawKey: string): boolean {
  const match = API_KEY_RE.exec(rawKey);
  return match !== null && checksum(match[1]!) === match[2];
}

/** SHA-256 hash of a raw key, returned as hex string. */
export async function hashApiKey(rawKey: string): Promise<string> {
  const data = new TextEncoder().encode(rawKey);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function extractKeyPrefix(rawKey: string): string {
  return rawKey.slice(0, DISPLAY_PREFIX_LENGTH);
}

interface ValidatedApiKey {
  keyId: string;
  userId: string;
  email: string;
  name: string;
  orgId: string;
  orgSlug: string;
  orgName: string;
  spaceId: string;
  scopes: string[];
  creatorRole: OrgRole;
  /** `null`: the key never expires. */
  expiresAt: Date | null;
}

/** The key `match` names, while in force: neither revoked nor expired, its creator a member. */
async function loadLiveApiKey(match: SQL | undefined): Promise<ValidatedApiKey | null> {
  const rows = await db
    .select({
      id: apiKeys.id,
      orgId: apiKeys.orgId,
      spaceId: apiKeys.spaceId,
      createdBy: apiKeys.createdBy,
      scopes: apiKeys.scopes,
      expiresAt: apiKeys.expiresAt,
      revokedAt: apiKeys.revokedAt,
      userName: userTable.name,
      userEmail: userTable.email,
      orgSlug: organizations.slug,
      orgName: organizations.name,
      creatorRole: organizationMembers.role,
    })
    .from(apiKeys)
    .innerJoin(userTable, eq(apiKeys.createdBy, userTable.id))
    .innerJoin(organizations, eq(organizations.id, apiKeys.orgId))
    .innerJoin(
      organizationMembers,
      and(
        eq(organizationMembers.orgId, apiKeys.orgId),
        eq(organizationMembers.userId, apiKeys.createdBy),
      ),
    )
    .where(match)
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  // Check revoked
  if (row.revokedAt) return null;

  // Check expired (null = never expires)
  if (row.expiresAt && row.expiresAt < new Date()) return null;

  return {
    keyId: row.id,
    userId: row.createdBy!,
    email: row.userEmail,
    name: row.userName,
    orgId: row.orgId,
    orgSlug: row.orgSlug,
    orgName: row.orgName,
    spaceId: row.spaceId,
    scopes: row.scopes,
    creatorRole: row.creatorRole,
    expiresAt: row.expiresAt,
  };
}

/**
 * Validate a raw API key. Returns key info if valid, null otherwise.
 * Updates lastUsedAt fire-and-forget.
 */
export async function validateApiKey(rawKey: string): Promise<ValidatedApiKey | null> {
  if (!isWellFormedApiKey(rawKey)) return null;

  const key = await loadLiveApiKey(eq(apiKeys.keyHash, await hashApiKey(rawKey)));
  if (!key) return null;

  // Update lastUsedAt (fire-and-forget, no await)
  db.update(apiKeys)
    .set({ lastUsedAt: new Date() })
    .where(eq(apiKeys.id, key.keyId))
    .catch((err) => {
      logger.warn("Failed to update lastUsedAt for API key", {
        keyId: key.keyId,
        error: getErrorMessage(err),
      });
    });

  return key;
}

/** The key a run was launched with, as {@link validateApiKey} would answer it now. */
export function findLiveApiKey(scope: SpaceScope, keyId: string): Promise<ValidatedApiKey | null> {
  return loadLiveApiKey(
    and(eq(apiKeys.id, keyId), eq(apiKeys.orgId, scope.orgId), eq(apiKeys.spaceId, scope.spaceId)),
  );
}

/**
 * Create a new API key record. Returns the record ID. 403 when the creator is
 * not (or no longer) a member.
 */
export async function createApiKeyRecord(params: {
  scope: SpaceScope;
  name: string;
  keyHash: string;
  keyPrefix: string;
  createdBy: string;
  expiresAt: Date | null;
  scopes?: string[];
}): Promise<string> {
  const id = crypto.randomUUID();
  await db.transaction(async (tx) => {
    // The exit holds this row FOR UPDATE while it revokes the member's keys: a
    // key inserted without it could commit after the revocation and escape it.
    if (!(await lockOrgMember(tx, params.scope.orgId, params.createdBy))) {
      throw forbidden("Not a member of this organization");
    }
    await tx.insert(apiKeys).values({
      id,
      orgId: params.scope.orgId,
      spaceId: params.scope.spaceId,
      name: params.name,
      keyHash: params.keyHash,
      keyPrefix: params.keyPrefix,
      createdBy: params.createdBy,
      expiresAt: params.expiresAt,
      scopes: params.scopes ?? [],
    });
  });
  return id;
}

/**
 * List active (non-revoked) API keys.
 *
 * Session callers typically pass `OrgScope` — admins manage keys org-wide
 * from the dashboard, optionally narrowing via the `spaceId` option.
 * API-key callers pass their own `SpaceScope`: the listing is forced to the
 * key's bound space so a key in Space A cannot enumerate sibling spaces' keys.
 */
export async function listApiKeys(
  scope: OrgScope | SpaceScope,
  opts: { spaceId?: string } = {},
): Promise<ApiKeyInfo[]> {
  const conditions = [eq(apiKeys.orgId, scope.orgId), isNull(apiKeys.revokedAt)];
  const spaceFilter = "spaceId" in scope ? scope.spaceId : (opts.spaceId ?? undefined);
  if (spaceFilter) {
    conditions.push(eq(apiKeys.spaceId, spaceFilter));
  }

  const rows = await db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      keyPrefix: apiKeys.keyPrefix,
      scopes: apiKeys.scopes,
      createdBy: apiKeys.createdBy,
      expiresAt: apiKeys.expiresAt,
      lastUsedAt: apiKeys.lastUsedAt,
      revokedAt: apiKeys.revokedAt,
      createdAt: apiKeys.createdAt,
      displayName: profiles.displayName,
      userName: userTable.name,
    })
    .from(apiKeys)
    .leftJoin(userTable, eq(apiKeys.createdBy, userTable.id))
    .leftJoin(profiles, eq(apiKeys.createdBy, profiles.id))
    .where(and(...conditions))
    .orderBy(apiKeys.createdAt);

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    keyPrefix: r.keyPrefix,
    scopes: r.scopes,
    created_by: r.createdBy,
    created_by_name: r.displayName || r.userName || undefined,
    expiresAt: toISO(r.expiresAt),
    lastUsedAt: toISO(r.lastUsedAt),
    revokedAt: toISO(r.revokedAt),
    createdAt: toISORequired(r.createdAt),
  }));
}

/**
 * The space a live key belongs to, or `null`. `api-keys:*` is space-level (RBAC
 * spec §3.4), so the route reads this before it authorizes anything.
 */
export async function findApiKeySpace(scope: OrgScope, keyId: string): Promise<string | null> {
  const [row] = await db
    .select({ spaceId: apiKeys.spaceId })
    .from(apiKeys)
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.orgId, scope.orgId), isNull(apiKeys.revokedAt)))
    .limit(1);

  return row?.spaceId ?? null;
}

/**
 * Revoke (soft-delete) an API key. `SpaceScope` only: an org-wide UPDATE would
 * revoke a key in a space the caller holds no `api-keys:revoke` in.
 */
export async function revokeApiKey(scope: SpaceScope, keyId: string): Promise<boolean> {
  const rows = await db
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(apiKeys.id, keyId),
        eq(apiKeys.orgId, scope.orgId),
        eq(apiKeys.spaceId, scope.spaceId),
        isNull(apiKeys.revokedAt),
      ),
    )
    .returning({ id: apiKeys.id });

  return rows.length > 0;
}

/** Auto-revoke expired keys (called at startup). */
export async function cleanupExpiredKeys(): Promise<number> {
  const rows = await db
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(lt(apiKeys.expiresAt, new Date()), isNull(apiKeys.revokedAt)))
    .returning({ id: apiKeys.id });

  return rows.length;
}
