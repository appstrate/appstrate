// SPDX-License-Identifier: Apache-2.0

/**
 * The platform-level init context injected into each module. Which modules
 * load (`MODULES`) is `getModuleRegistry` in `module-loader.ts`.
 */

import { accountLocale } from "@appstrate/db/auth";
import { db } from "@appstrate/db/client";
import { organizationMembers, organizations, user } from "@appstrate/db/schema";
import { eq, and, inArray } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { ModuleInitContext, ModuleOrgMember, PlatformServices } from "@appstrate/core/module";
import { getEnv } from "@appstrate/env";

// ---- Platform service imports (for buildPlatformServices) -----------------
import { logger } from "../logger.ts";
import { rateLimit } from "../../middleware/rate-limit.ts";
import { requireDashboardSession } from "../../middleware/require-dashboard-session.ts";
import { getClientIp } from "../client-ip.ts";
import { listLlmUsage, getSettledFrontierId } from "../../services/state/runs.ts";
import { setOrgFileStorageLimit } from "../../services/files.ts";
import { recordAuditFromContext } from "../../services/audit.ts";
import { reachedSpaces } from "../reachable-spaces.ts";
import { chatMessageServices } from "../../services/chat-messages/chat-services.ts";
import type { AppEnv } from "../../types/index.ts";

// ---------------------------------------------------------------------------
// Init context builder
// ---------------------------------------------------------------------------

/**
 * Wire concrete platform services into the structural `PlatformServices`
 * contract declared in `@appstrate/core/module`, whose `PlatformServices` doc says what each member
 * is for. The surface is intentionally minimal: what no loaded module calls has no place in it.
 */
function buildPlatformServices(): PlatformServices {
  return {
    logger,
    http: {
      // Same authenticated limiter every core route uses — modules get
      // identical guard semantics (keying, headers, 429 shape).
      rateLimit: (maxPerMinute) => rateLimit(maxPerMinute) as MiddlewareHandler,
      requireDashboardSession: requireDashboardSession as MiddlewareHandler,
      // Same TRUST_PROXY-honoring resolver every core route uses — modules
      // that tag telemetry or key rate buckets by IP get identical semantics.
      clientIp: getClientIp,
    },
    usage: {
      list: listLlmUsage,
      settledFrontier: getSettledFrontierId,
    },
    // Per-org file storage limit — a metering/plan module (the billing module) writes
    // the org's technical byte ceiling here; the platform enforces it on every
    // write. Billing-neutral: the core stores a byte limit, never a plan/price.
    setFileStorageLimit: setOrgFileStorageLimit,
    reachableSpaces: (c, orgId) => reachedSpaces(c as Context<AppEnv>, orgId),
    chatMessages: chatMessageServices,
    // Module routes run behind the platform middleware chain, so the context
    // carries the same org / actor / request variables a core route audits from.
    audit: {
      record: (c, entry) => recordAuditFromContext(c as Context<AppEnv>, entry),
    },
  };
}

export function buildModuleInitContext(): ModuleInitContext {
  const env = getEnv();
  const ctx: ModuleInitContext = {
    redisUrl: env.REDIS_URL ?? null,
    appUrl: env.APP_URL,
    getSendMail: async () => {
      // Lazy import to break circular dep: email.ts -> app-config.ts -> modules
      const [{ sendMail }, { isSmtpConfigured }] = await Promise.all([
        import("../../services/email.ts"),
        import("../app-config.ts"),
      ]);
      // Modules get the same "is mail configured at all" gate the platform
      // applies to its own mail (`sendEmail`), rather than the raw transport:
      // on an install with no SMTP credentials every module send would
      // otherwise reach nodemailer and log a transport error per event. The
      // check is per call, not per `getSendMail()`, so a module that captures
      // the mailer once still sees the current configuration.
      return async (to: string, subject: string, html: string): Promise<void> => {
        if (!isSmtpConfigured()) {
          logger.debug("Module email skipped — SMTP is not configured", { to, subject });
          return;
        }
        await sendMail(to, subject, html);
      };
    },
    getOrgOwnerEmails,
    getOrgMembers,
    getOrgName,
    getAccountLocale: (email) => accountLocale(undefined, email),
    services: buildPlatformServices(),
  };
  return ctx;
}

// ---------------------------------------------------------------------------
// DI: org membership queries
// ---------------------------------------------------------------------------

/**
 * Emails of the org's owners.
 *
 * Owner only, not owner-or-admin: this is the fallback recipient for billing
 * mail, and an admin is an operational role. A module that wants a wider
 * audience names the users itself and resolves them through
 * {@link getOrgMembers}.
 */
async function getOrgOwnerEmails(orgId: string): Promise<string[]> {
  const owners = await db
    .select({ email: user.email })
    .from(organizationMembers)
    .innerJoin(user, eq(organizationMembers.userId, user.id))
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.role, "owner")))
    // Several owners are possible: `owners[0]` (the billing fallback contact) is
    // the one who joined the org first, not whichever row the scan returns.
    .orderBy(organizationMembers.joinedAt, organizationMembers.userId);

  return owners.map((row) => row.email);
}

/**
 * Resolve `userIds` to members of `orgId`. An id that is not a member is
 * absent from the result — the caller asked which of its stored ids still hold
 * membership, and "no longer a member" is an answer, not an error.
 */
async function getOrgMembers(
  orgId: string,
  userIds: readonly string[],
): Promise<ModuleOrgMember[]> {
  if (userIds.length === 0) return [];
  const rows = await db
    .select({
      userId: organizationMembers.userId,
      email: user.email,
      role: organizationMembers.role,
    })
    .from(organizationMembers)
    .innerJoin(user, eq(organizationMembers.userId, user.id))
    .where(and(eq(organizationMembers.orgId, orgId), inArray(user.id, [...userIds])));

  return rows.map((row) => ({
    userId: row.userId,
    email: row.email,
    role: row.role,
  }));
}

// ---------------------------------------------------------------------------
// DI: org display-name query
// ---------------------------------------------------------------------------

async function getOrgName(orgId: string): Promise<string | null> {
  const [row] = await db
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);

  return row?.name ?? null;
}
