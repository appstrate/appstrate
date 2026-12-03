// SPDX-License-Identifier: Apache-2.0

import { pgTable, text, timestamp, boolean, index } from "drizzle-orm/pg-core";

/**
 * `realm` discriminates audiences sharing the Better Auth `user` table.
 *
 *   - `"platform"` — operator of the Appstrate platform itself (admins,
 *     org members, dashboard users). Default for any signup outside an
 *     OIDC end-user flow.
 *   - `"end_user:<spaceId>"` — end-user of a third-party product whose
 *     space uses Appstrate as its OIDC IdP at `level=space`. Assigned by
 *     the OIDC module's realm resolver at BA user creation time, when the
 *     transaction (social state, magic-link binding, or the server's own
 *     binding on an in-process sign-up) names a space-level OAuth client.
 *
 * The realm guards prevent audience collision: a session minted via the
 * OIDC end-user flow cannot be replayed against platform routes, and an
 * end-user session for space A cannot be replayed against space B's
 * `/authorize`. Without this, the single-user-pool made any BA session
 * interchangeable across audiences — a dashboard fixture for OIDC
 * end-users by construction.
 */
export const user = pgTable(
  "user",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    realm: text("realm").notNull().default("platform"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("user_realm_idx").on(t.realm)],
);

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Denormalized copy of `user.realm` captured at session-create time so
    // the request-time realm guard in the auth pipeline can reject mismatched
    // audiences without a user-table join on every request.
    realm: text("realm").notNull().default("platform"),
  },
  (t) => [
    index("session_realm_idx").on(t.realm),
    // FK cascade target: user delete cascades sessions by user_id; also
    // serves Better Auth's list-sessions-for-user reads.
    index("session_user_id_idx").on(t.userId),
  ],
);

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // FK cascade target + Better Auth's credential lookup
  // (find-account-by-user on every email/password sign-in).
  (t) => [index("account_user_id_idx").on(t.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  // Better Auth reads verification rows by identifier on every
  // verify/consume — without this it seq-scans the table.
  (t) => [index("verification_identifier_idx").on(t.identifier)],
);
