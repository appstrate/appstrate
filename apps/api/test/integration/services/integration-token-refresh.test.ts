// SPDX-License-Identifier: Apache-2.0

/** `refreshConnectionCredential`: write-back, freshness window, upstream pinning, failure escalation (token endpoint: local Bun.serve). */

import {
  GMAIL_PACKAGE_ID,
  gmailManifest,
  readCredentialRevision,
  readRefreshTarget,
  refreshOf,
  seedPinnedClient,
  seedRefreshConnection,
} from "../../helpers/refresh-fixtures.ts";
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedSpace, seedSpacePackage } from "../../helpers/seed.ts";
import { bindAllConnections } from "../../helpers/bound-connections.ts";
import { agentSelectingTools } from "../../helpers/integration-manifests.ts";
import { resolveIntegrationSpawns } from "../../helpers/spawn-resolver.ts";
import { fieldsForDelivery } from "../../../src/services/integration-spawn-resolver.ts";
import type { AfpsManifestAuth } from "../../../src/services/integration-manifest-helpers.ts";
import { auditEvents, integrationConnections, integrationOauthClients } from "@appstrate/db/schema";
import { eq } from "drizzle-orm";
import {
  decryptCredentialsToStringMap,
  encryptCredentialEnvelope,
  encryptCredentials,
} from "@appstrate/connect";
import { getEnv } from "@appstrate/env";
import {
  refreshConnectionCredential,
  type RefreshTrigger,
} from "../../../src/services/integration-token-refresh.ts";
import {
  recordIntegrationRefreshFailure,
  saveIntegrationConnection,
} from "../../../src/services/integration-connections.ts";
import { drainAudits } from "../../../src/services/audit.ts";

/** An upstream 401 on the credential the connection holds. */
function rejected(
  ctx: TestContext,
  spaceId: string = ctx.defaultSpaceId,
  revision: string | null = null,
): RefreshTrigger {
  return {
    kind: "rejected",
    revision,
    reach: { spaceId, actor: { type: "user", id: ctx.user.id } },
  };
}
const EXPIRING: RefreshTrigger = { kind: "expiring" };

interface TokenServer {
  url: string;
  setResponse: (body: Record<string, unknown>, status?: number) => void;
  /** Hold each request open, so overlapping exchanges are observable. */
  setDelayMs: (ms: number) => void;
  /** Highest number of exchanges this server ever served at the same time. */
  maxConcurrent: () => number;
  /** Forget that peak, so an assertion measures only what follows. */
  resetPeak: () => void;
  /** Run before each response, while the exchange is in flight. */
  setDuringExchange: (fn: (() => Promise<void>) | null) => void;
  /** Exchanges served so far. */
  requests: () => number;
  stop: () => void;
}

function startTokenServer(): TokenServer {
  let nextBody: Record<string, unknown> = {};
  let nextStatus = 200;
  let delayMs = 0;
  let inFlight = 0;
  let peak = 0;
  let served = 0;
  let duringExchange: (() => Promise<void>) | null = null;
  const server = (
    globalThis as unknown as {
      Bun: {
        serve: (opts: {
          port: number;
          hostname: string;
          fetch: (req: Request) => Promise<Response> | Response;
        }) => { port: number; hostname: string; stop: () => void };
      };
    }
  ).Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (duringExchange) await duringExchange();
      inFlight -= 1;
      served += 1;
      return new Response(JSON.stringify(nextBody), {
        status: nextStatus,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  return {
    url: `http://${server.hostname}:${server.port}/token`,
    setResponse: (body, status = 200) => {
      nextBody = body;
      nextStatus = status;
    },
    setDelayMs: (ms) => {
      delayMs = ms;
    },
    maxConcurrent: () => peak,
    resetPeak: () => {
      peak = 0;
    },
    setDuringExchange: (fn) => {
      duringExchange = fn;
    },
    requests: () => served,
    stop: () => server.stop(),
  };
}

/** The fields of a `refreshed` outcome. */
function refreshedFields(
  outcome: Awaited<ReturnType<typeof refreshConnectionCredential>>,
): Record<string, string> {
  if (outcome.status !== "refreshed") {
    throw new Error(`expected a refreshed outcome, got ${JSON.stringify(outcome)}`);
  }
  return outcome.fields;
}

async function fetchEncrypted(connId: string): Promise<string | null> {
  const [row] = await db
    .select({ credentialsEncrypted: integrationConnections.credentialsEncrypted })
    .from(integrationConnections)
    .where(eq(integrationConnections.id, connId));
  return row?.credentialsEncrypted ?? null;
}

async function storedScopes(connId: string): Promise<string[]> {
  const [row] = await db
    .select({ scopesGranted: integrationConnections.scopesGranted })
    .from(integrationConnections)
    .where(eq(integrationConnections.id, connId));
  return [...row!.scopesGranted].sort();
}

describe("refreshConnectionCredential — the refresh and its write-back", () => {
  let ctx: TestContext;
  let token: TokenServer;
  let clientId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "refresh" });
    token = startTokenServer();
    clientId = await seedPinnedClient(ctx, token.url);
  });

  afterEach(() => {
    token.stop();
  });

  const seedConnection = (
    scopesGranted: string[],
    expiresAt?: Date,
    outputs: Record<string, string> = {},
  ) => seedRefreshConnection(ctx, clientId, { scopesGranted, expiresAt, outputs });

  const refresh = async (connId: string, trigger: RefreshTrigger = rejected(ctx)) =>
    refreshOf(await readRefreshTarget(connId), token.url, trigger);

  it("preserves scopesGranted when the refresh response omits `scope`", async () => {
    const connId = await seedConnection(["read", "send"]);
    token.setResponse({ access_token: "new-access", expires_in: 3600 });

    expect(refreshedFields(await refresh(connId)).access_token).toBe("new-access");
    // Untouched — `scope` was absent on the wire so the stored grant stays.
    expect(await storedScopes(connId)).toEqual(["read", "send"]);
  });

  it("refreshes an org-scoped connection from a space other than the one it was made in", async () => {
    const [orgClient] = await db
      .insert(integrationOauthClients)
      .values({
        orgId: ctx.orgId,
        allTeamSpaces: true,
        integrationId: GMAIL_PACKAGE_ID,
        authKey: "primary",
        clientId: "org-cid",
        clientSecretEncrypted: encryptCredentials({ client_secret: "org-csec" }),
      })
      .returning({ id: integrationOauthClients.id });
    const connId = await seedConnection(["read"]);
    await db
      .update(integrationConnections)
      .set({ spaceId: null, originSpaceId: ctx.defaultSpaceId, clientRef: orgClient!.id })
      .where(eq(integrationConnections.id, connId));
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    token.setResponse({ access_token: "org-access", expires_in: 3600 });

    const outcome = await refreshOf(
      await readRefreshTarget(connId),
      token.url,
      rejected(ctx, other.id),
    );

    expect(refreshedFields(outcome).access_token).toBe("org-access");
    expect(token.requests()).toBe(1);
    const stored = decryptCredentialsToStringMap((await fetchEncrypted(connId))!);
    expect(stored.access_token).toBe("org-access");
  });

  // A client is read by its organization alone (where a connection it minted is served is bounded
  // by its reach, not by this lookup): only another organization's client is refused.
  it("never refreshes through a client of another org", async () => {
    const otherOrg = await createTestContext({ orgSlug: "refresh-foreign" });
    const [foreign] = await db
      .insert(integrationOauthClients)
      .values({
        orgId: otherOrg.orgId,
        allTeamSpaces: false,
        integrationId: GMAIL_PACKAGE_ID,
        authKey: "primary",
        clientId: "foreign-cid",
        clientSecretEncrypted: encryptCredentials({ client_secret: "foreign-csec" }),
      })
      .returning({ id: integrationOauthClients.id });
    const connId = await seedRefreshConnection(ctx, foreign!.id, { scopesGranted: ["read"] });

    expect((await refresh(connId)).status).not.toBe("refreshed");
    expect(token.requests()).toBe(0);
  });

  it("keeps the outputs a refresh response does not send again, and takes those it does", async () => {
    const connId = await seedConnection(["read", "send"]);
    await db
      .update(integrationConnections)
      .set({
        credentialsEncrypted: encryptCredentialEnvelope({
          outputs: {
            access_token: "old-access",
            refresh_token: "rt-1",
            token_type: "Bearer",
            id_token: "idt-1",
            scope: "read send",
          },
        }),
      })
      .where(eq(integrationConnections.id, connId));

    token.setResponse({ access_token: "access-2", expires_in: 3600 });
    const kept = {
      access_token: "access-2",
      refresh_token: "rt-1",
      token_type: "Bearer",
      id_token: "idt-1",
      scope: "read send",
    };
    expect(refreshedFields(await refresh(connId))).toEqual(kept);
    expect(decryptCredentialsToStringMap((await fetchEncrypted(connId))!)).toEqual(kept);

    token.setResponse({
      access_token: "access-3",
      refresh_token: "rt-2",
      token_type: "bearer",
      id_token: "idt-2",
      scope: "read",
      expires_in: 3600,
    });
    expect(refreshedFields(await refresh(connId))).toEqual({
      access_token: "access-3",
      refresh_token: "rt-2",
      token_type: "bearer",
      id_token: "idt-2",
      scope: "read",
    });

    token.setResponse({ access_token: "unsupported", token_type: "DPoP", expires_in: 3600 });
    expect((await refresh(connId)).status).not.toBe("refreshed");
    expect(decryptCredentialsToStringMap((await fetchEncrypted(connId))!).access_token).toBe(
      "access-3",
    );
  });

  it("writes back scopesGranted unchanged when the IdP echoes the same set", async () => {
    const connId = await seedConnection(["read", "send"]);
    token.setResponse({ access_token: "new-access", expires_in: 3600, scope: "read send" });

    refreshedFields(await refresh(connId));
    expect(await storedScopes(connId)).toEqual(["read", "send"]);
  });

  it("persists a narrowed grant and leaves the connection unflagged", async () => {
    const connId = await seedConnection(["read", "send", "delete"]);
    // User went to their Google account and revoked `delete`.
    token.setResponse({ access_token: "new-access", expires_in: 3600, scope: "read send" });

    refreshedFields(await refresh(connId));
    expect(await storedScopes(connId)).toEqual(["read", "send"]);
    const [row] = await db
      .select({ needsReconnection: integrationConnections.needsReconnection })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, connId));
    expect(row!.needsReconnection).toBe(false);
  });

  it("keeps a held offline_access the refresh response's `scope` leaves out", async () => {
    const connId = await seedConnection(["Mail.Read", "offline_access"]);
    token.setResponse({ access_token: "new-access", expires_in: 3600, scope: "Mail.Read" });

    refreshedFields(await refresh(connId));
    expect(await storedScopes(connId)).toEqual(["Mail.Read", "offline_access"]);
  });

  it("keeps a held openid when the refresh sends no new id_token, the stored one proving it", async () => {
    const connId = await seedConnection(["Mail.Read", "openid"], undefined, { id_token: "a.b.c" });
    token.setResponse({ access_token: "new-access", expires_in: 3600, scope: "Mail.Read" });

    refreshedFields(await refresh(connId));
    expect(await storedScopes(connId)).toEqual(["Mail.Read", "openid"]);
  });

  it("persists a widened grant (scope creep)", async () => {
    const connId = await seedConnection(["read"]);
    token.setResponse({ access_token: "new-access", expires_in: 3600, scope: "read send" });

    refreshedFields(await refresh(connId));
    expect(await storedScopes(connId)).toEqual(["read", "send"]);
  });

  const scopeChanges = async () => {
    await drainAudits(5_000);
    return db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "integration.connection.scopes_changed"))
      .orderBy(auditEvents.id);
  };

  it("audits a grant the provider changed, before and after", async () => {
    const connId = await seedConnection(["send", "read"]);
    token.setResponse({ access_token: "new-access", expires_in: 3600, scope: "read delete" });

    refreshedFields(await refresh(connId));

    expect(await scopeChanges()).toMatchObject([
      {
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        actorType: "system",
        resourceType: "integration_connection",
        resourceId: connId,
        before: { scopesGranted: ["read", "send"] },
        after: { scopesGranted: ["delete", "read"] },
      },
    ]);
  });

  it("audits no change for the same set reordered, or a response omitting `scope`", async () => {
    const connId = await seedConnection(["read", "send"]);
    token.setResponse({ access_token: "access-2", expires_in: 3600, scope: "send read" });
    refreshedFields(await refresh(connId));
    token.setResponse({ access_token: "access-3", expires_in: 3600 });
    refreshedFields(await refresh(connId));

    expect(await scopeChanges()).toEqual([]);
  });

  it("an echoed `scope` holding no token keeps the stored grant and flags nothing", async () => {
    const connId = await seedConnection(["read", "send"]);
    token.setResponse({ access_token: "new-access", expires_in: 3600, scope: " " });

    expect(refreshedFields(await refresh(connId)).access_token).toBe("new-access");
    expect(await storedScopes(connId)).toEqual(["read", "send"]);
    const [row] = await db
      .select({ needsReconnection: integrationConnections.needsReconnection })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, connId));
    expect(row!.needsReconnection).toBe(false);
  });

  // ── The lead window and the freshness short-circuit, both sides of them ──
  //
  // A rejection is evidence against the stored token whatever its remaining lifetime; an
  // `expiring` trigger is not, so it neither exchanges ahead of the lead window nor spends a
  // refresh_token a peer has just rotated.

  it("a rejection refreshes a token that is nowhere near expiry", async () => {
    const connId = await seedConnection(["read"], new Date(Date.now() + 50 * 60_000));
    token.setResponse({ access_token: "rotated", expires_in: 3600 });

    expect(refreshedFields(await refresh(connId)).access_token).toBe("rotated");
  });

  it("an expiring trigger keeps a token that is nowhere near expiry, without an exchange", async () => {
    const connId = await seedConnection(["read"], new Date(Date.now() + 50 * 60_000));
    token.setResponse({ access_token: "must-not-be-fetched", expires_in: 3600 });

    expect(await refresh(connId, EXPIRING)).toMatchObject({ status: "kept" });
    expect(token.requests()).toBe(0);
  });

  it("a rejection of a credential the connection no longer holds is a read", async () => {
    const connId = await seedConnection(["read"], new Date(Date.now() + 50 * 60_000));
    const held = (await readRefreshTarget(connId)).credentialRevision;
    await db
      .update(integrationConnections)
      .set({
        credentialsEncrypted: encryptCredentialEnvelope({
          outputs: { access_token: "peer-access", refresh_token: "rt-2" },
        }),
      })
      .where(eq(integrationConnections.id, connId));
    token.setResponse({ access_token: "must-not-be-fetched", expires_in: 3600 });

    expect(await refresh(connId, rejected(ctx, ctx.defaultSpaceId, held))).toMatchObject({
      status: "kept",
    });
    expect(token.requests()).toBe(0);
  });

  it("never exchanges concurrently for a rejection and an expiring trigger on one connection", async () => {
    // Expiry INSIDE the 5-minute lead window, so the expiring trigger has no short-circuit either
    // when it starts: both want the endpoint, and only the per-key serialization in
    // `dedupedRefresh` keeps them apart.
    const connId = await seedConnection(["read"], new Date(Date.now() + 2 * 60_000));
    token.setResponse({ access_token: "rotated", expires_in: 3600 });
    token.setDelayMs(50);
    // The assertion below must measure these two flights and nothing else.
    token.resetPeak();

    const target = await readRefreshTarget(connId);
    const [forced, proactive] = await Promise.all([
      refreshOf(target, token.url, rejected(ctx)),
      refreshOf(target, token.url, EXPIRING),
    ]);

    expect(refreshedFields(forced).access_token).toBe("rotated");
    // The proactive flight answers from the row the forced one wrote (or adopts its exchange)
    // instead of spending the refresh_token a second time.
    expect(refreshedFields(proactive).access_token).toBe("rotated");
    expect(token.maxConcurrent()).toBe(1);
    expect(token.requests()).toBe(1);
  });

  // A reconnect through another client (another authorization server) while a refresh waited:
  // the refresh must neither spend the new credential at the old server nor hand back its token.
  it("answers retry once the connection was reconnected elsewhere, without an exchange", async () => {
    const connId = await seedConnection(["read"]);
    const target = await readRefreshTarget(connId);
    const reconnected = encryptCredentialEnvelope({
      outputs: { access_token: "other-access", refresh_token: "other-rt" },
    });
    await db
      .update(integrationConnections)
      .set({ credentialsEncrypted: reconnected, clientRef: "other-client" })
      .where(eq(integrationConnections.id, connId));
    token.setResponse({ access_token: "must-not-be-fetched", expires_in: 3600 });

    expect(await refreshOf(target, token.url, rejected(ctx))).toMatchObject({
      status: "retry",
      cause: "connection_changed",
    });
    expect(token.requests()).toBe(0);
    expect(await fetchEncrypted(connId)).toBe(reconnected);
  });

  it("discards a token refreshed while the connection was reconnected, and answers retry", async () => {
    const connId = await seedConnection(["read"]);
    const reconnected = encryptCredentialEnvelope({
      outputs: { access_token: "other-access", refresh_token: "other-rt" },
    });
    token.setResponse({ access_token: "stale-server-access", expires_in: 3600 });
    token.setDuringExchange(async () => {
      await db
        .update(integrationConnections)
        .set({ credentialsEncrypted: reconnected, clientRef: "other-client" })
        .where(eq(integrationConnections.id, connId));
    });

    expect(await refresh(connId)).toMatchObject({ status: "retry", cause: "connection_changed" });
    expect(token.requests()).toBe(1);
    expect(await fetchEncrypted(connId)).toBe(reconnected);
  });

  it("throws the 503 for a stored blob under a missing kid (not transient)", async () => {
    const connId = await seedConnection(["read"]);
    await db
      .update(integrationConnections)
      .set({ credentialsEncrypted: `v1:k0gone:${Buffer.alloc(40).toString("base64")}` })
      .where(eq(integrationConnections.id, connId));

    await expect(refresh(connId)).rejects.toMatchObject({
      status: 503,
      code: "encryption_key_unavailable",
    });
    expect(token.requests()).toBe(0);
  });

  it("rethrows a fault that is no verdict on the connection, never answering retry", async () => {
    const connId = await seedConnection(["read"]);
    await db
      .update(integrationConnections)
      .set({ credentialsEncrypted: "not-a-ciphertext" })
      .where(eq(integrationConnections.id, connId));

    await expect(refresh(connId)).rejects.toMatchObject({ name: "CredentialDecryptError" });
    expect(token.requests()).toBe(0);
  });
});

/**
 * Transient-refresh-failure escalation.
 *
 * `recordIntegrationRefreshFailure` increments a per-connection counter on every transient
 * (non-`invalid_grant`) refresh failure and flips `needsReconnection` ONLY when the streak
 * crosses the threshold AND the token is already expired past the grace window. A successful
 * credential write resets the counter (via `persistCredentialBundle`).
 */
describe("integration refresh-failure escalation", () => {
  let ctx: TestContext;
  let token: TokenServer;
  let clientId: string;
  const HOUR_MS = 3_600_000;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "refresh-esc" });
    token = startTokenServer();
    clientId = await seedPinnedClient(ctx, token.url);
  });

  afterEach(() => {
    token.stop();
  });

  const seedConn = (opts: Parameters<typeof seedRefreshConnection>[2]) =>
    seedRefreshConnection(ctx, clientId, opts);

  function readRow(connId: string) {
    return db
      .select({
        refreshFailureCount: integrationConnections.refreshFailureCount,
        needsReconnection: integrationConnections.needsReconnection,
        credentialsEncrypted: integrationConnections.credentialsEncrypted,
        expiresAt: integrationConnections.expiresAt,
      })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, connId))
      .then((r) => r[0]!);
  }

  it("increments the counter but does NOT escalate while the token is still valid", async () => {
    // Token valid for another hour — a transient upstream blip must not brick it.
    const connId = await seedConn({ expiresAt: new Date(Date.now() + HOUR_MS) });

    // Drive the streak to (and past) the threshold.
    for (let i = 0; i < 4; i++)
      await recordIntegrationRefreshFailure(connId, 3, { graceSeconds: 3600 });

    const row = await readRow(connId);
    expect(row.refreshFailureCount).toBe(4);
    expect(row.needsReconnection).toBe(false); // expiry gate blocks escalation
  });

  it("does NOT escalate while the token is expired but within the grace window", async () => {
    // Expired 10 min ago; grace is 1h → not yet escalatable.
    const connId = await seedConn({ expiresAt: new Date(Date.now() - 10 * 60_000) });

    for (let i = 0; i < 5; i++)
      await recordIntegrationRefreshFailure(connId, 3, { graceSeconds: 3600 });

    const row = await readRow(connId);
    expect(row.refreshFailureCount).toBe(5);
    expect(row.needsReconnection).toBe(false);
  });

  it("escalates to needsReconnection once expired past grace AND streak hits threshold", async () => {
    // Expired 2h ago, grace 1h → past grace.
    const connId = await seedConn({ expiresAt: new Date(Date.now() - 2 * HOUR_MS) });

    await recordIntegrationRefreshFailure(connId, 3, { graceSeconds: 3600 }); // 1 — below threshold
    expect((await readRow(connId)).needsReconnection).toBe(false);
    await recordIntegrationRefreshFailure(connId, 3, { graceSeconds: 3600 }); // 2 — below threshold
    expect((await readRow(connId)).needsReconnection).toBe(false);
    await recordIntegrationRefreshFailure(connId, 3, { graceSeconds: 3600 }); // 3 — hits threshold

    const row = await readRow(connId);
    expect(row.refreshFailureCount).toBe(3);
    expect(row.needsReconnection).toBe(true);
  });

  it("never clears a pre-existing needsReconnection (OR semantics)", async () => {
    const connId = await seedConn({
      expiresAt: new Date(Date.now() + HOUR_MS), // valid token — gate would say false
      needsReconnection: true, // but already flagged (e.g. revoke)
    });

    await recordIntegrationRefreshFailure(connId, 3, { graceSeconds: 3600 });

    expect((await readRow(connId)).needsReconnection).toBe(true);
  });

  const refresh = async (connId: string, trigger: RefreshTrigger = rejected(ctx)) =>
    refreshOf(await readRefreshTarget(connId), token.url, trigger);

  it("a successful refresh resets the failure streak", async () => {
    // Seed an expired token with an accumulated streak (not yet escalated).
    const connId = await seedConn({
      expiresAt: new Date(Date.now() - 30 * 60_000),
      refreshFailureCount: 2,
    });
    token.setResponse({ access_token: "fresh-access", expires_in: 3600 });

    refreshedFields(await refresh(connId));

    const row = await readRow(connId);
    expect(row.refreshFailureCount).toBe(0);
    expect(row.needsReconnection).toBe(false);
  });

  // A 2xx body with no `access_token` is a failed refresh, never a success with
  // the current token spliced in — that would re-persist the dead token, reset
  // `needsReconnection` and the streak, and (with no `expires_in`) drop the
  // row's `expires_at`, after which neither the lead window nor this escalation
  // could fire again. With no `error` either, it is transient: counted.
  it("treats a 2xx without access_token as a failure and increments the counter", async () => {
    const connId = await seedConn({
      expiresAt: new Date(Date.now() - HOUR_MS),
      refreshFailureCount: 1,
    });
    token.setResponse({}, 200);

    expect(await refresh(connId)).toMatchObject({
      status: "retry",
      cause: "upstream_transient",
      detail: expect.stringMatching(/HTTP 200 without access_token/),
    });

    const row = await readRow(connId);
    expect(row.refreshFailureCount).toBe(2);
    expect(row.needsReconnection).toBe(false);
  });

  // Some IdPs answer a failed grant with a 2xx RFC 6749 §5.2 error object: the
  // same verdict as a 400 `invalid_grant` — revoked, flagged, not counted.
  it("treats a 2xx `invalid_grant` error object as revoked and flags the connection", async () => {
    const connId = await seedConn({
      expiresAt: new Date(Date.now() - HOUR_MS),
      refreshFailureCount: 1,
    });
    token.setResponse({ error: "invalid_grant" }, 200);

    expect(await refresh(connId)).toMatchObject({ status: "dead", cause: "refresh_token_revoked" });

    const row = await readRow(connId);
    expect(row.needsReconnection).toBe(true);
    expect(row.refreshFailureCount).toBe(1);
  });

  it("a transient upstream failure during refresh increments the counter and answers retry", async () => {
    const connId = await seedConn({ expiresAt: new Date(Date.now() - HOUR_MS) });
    token.setResponse({ error: "temporarily_unavailable" }, 503); // 5xx → transient

    expect(await refresh(connId)).toMatchObject({ status: "retry", cause: "upstream_transient" });
    expect((await readRow(connId)).refreshFailureCount).toBe(1);
  });

  // Providers also answer `invalid_request` for a dead refresh token: ambiguous, so counted.
  it("counts an invalid_request refusal toward the streak", async () => {
    const connId = await seedConn({ expiresAt: new Date(Date.now() - HOUR_MS) });
    token.setResponse({ error: "invalid_request" }, 400);

    expect(await refresh(connId)).toMatchObject({ status: "retry", cause: "upstream_transient" });
    expect((await readRow(connId)).refreshFailureCount).toBe(1);
  });

  // A reconnect cannot repair a client the token endpoint refuses: never counted, never flagged,
  // even on a token expired past the grace window with a streak one short of the threshold.
  it.each([
    ["invalid_client", 401, "oauth_client_rejected"],
    ["unauthorized_client", 401, "oauth_client_rejected"],
    ["invalid_scope", 400, "oauth_request_misconfigured"],
    ["invalid_target", 400, "oauth_request_misconfigured"],
    ["unsupported_grant_type", 400, "oauth_request_misconfigured"],
  ] as const)(
    "a refused client or request (%s) answers retry without counting toward the streak",
    async (error, status, cause) => {
      const { INTEGRATION_REFRESH_MAX_FAILURES: max, INTEGRATION_REFRESH_GRACE_SECONDS: grace } =
        getEnv();
      const connId = await seedConn({
        expiresAt: new Date(Date.now() - (grace + 3600) * 1000),
        refreshFailureCount: max - 1,
      });
      token.setResponse({ error }, status);

      expect(await refresh(connId)).toMatchObject({ status: "retry", cause });
      const row = await readRow(connId);
      expect(row.refreshFailureCount).toBe(max - 1);
      expect(row.needsReconnection).toBe(false);
      // The refusal stays on the client row for administrators, until a refresh succeeds.
      const clientRow = async () =>
        (
          await db
            .select({
              error: integrationOauthClients.lastRefreshError,
              at: integrationOauthClients.lastRefreshErrorAt,
            })
            .from(integrationOauthClients)
            .where(eq(integrationOauthClients.id, clientId))
        )[0];
      expect(await clientRow()).toEqual({ error, at: expect.any(Date) });

      token.setResponse({ access_token: "ok", expires_in: 3600 });
      expect((await refresh(connId)).status).toBe("refreshed");
      expect(await clientRow()).toEqual({ error: null, at: null });
    },
  );

  it("the transient failure that escalates the streak answers dead", async () => {
    const { INTEGRATION_REFRESH_MAX_FAILURES: max, INTEGRATION_REFRESH_GRACE_SECONDS: grace } =
      getEnv();
    const connId = await seedConn({
      expiresAt: new Date(Date.now() - (grace + 3600) * 1000),
      refreshFailureCount: max - 1,
    });
    token.setResponse({ error: "temporarily_unavailable" }, 503);

    expect(await refresh(connId)).toMatchObject({
      status: "dead",
      cause: "refresh_failures_exhausted",
      detail: expect.stringContaining("HTTP 503"),
    });
    const row = await readRow(connId);
    expect(row.refreshFailureCount).toBe(max);
    expect(row.needsReconnection).toBe(true);
  });

  // ── A connection flagged needsReconnection never spends its refresh token ──
  //
  // A write that clears the flag only matches an unflagged row (`persistCredentialBundle`,
  // "Monotonic clear"), so an exchange on a flagged row could only burn the refresh token a
  // rotating IdP just replaced. The flag is read under the refresh lock: a rejection then finds
  // the credential dead, an expiring trigger keeps serving the stored token.
  describe("on a connection already flagged needsReconnection", () => {
    let connId: string;
    let seeded: Awaited<ReturnType<typeof readRow>>;

    beforeEach(async () => {
      // Expired, so the freshness re-read could not answer even an expiring trigger.
      connId = await seedConn({
        expiresAt: new Date(Date.now() - HOUR_MS),
        needsReconnection: true,
      });
      seeded = await readRow(connId);
      token.setResponse({ access_token: "fresh-access", expires_in: 3600 });
    });

    async function expectUntouched(): Promise<void> {
      expect(token.requests()).toBe(0);
      const row = await readRow(connId);
      expect(row.needsReconnection).toBe(true);
      expect(row.refreshFailureCount).toBe(seeded.refreshFailureCount);
      expect(row.credentialsEncrypted).toBe(seeded.credentialsEncrypted);
      expect(row.expiresAt).toEqual(seeded.expiresAt);
    }

    it("a rejection answers dead without an exchange", async () => {
      expect(await refresh(connId)).toMatchObject({ status: "dead", cause: "connection_flagged" });
      await expectUntouched();
    });

    it("an expiring trigger keeps the stored credential without an exchange", async () => {
      expect(await refresh(connId, EXPIRING)).toMatchObject({
        status: "kept",
        cause: "connection_flagged",
      });
      await expectUntouched();
    });
  });

  it("a connection flagged while its token was refreshed answers dead, keeping the flag", async () => {
    const connId = await seedConn({ expiresAt: new Date(Date.now() - HOUR_MS) });
    const seeded = await readRow(connId);
    token.setResponse({ access_token: "fresh-access", expires_in: 3600 });
    token.setDuringExchange(async () => {
      await db
        .update(integrationConnections)
        .set({ needsReconnection: true })
        .where(eq(integrationConnections.id, connId));
    });

    expect(await refresh(connId)).toMatchObject({ status: "dead", cause: "connection_flagged" });
    expect(token.requests()).toBe(1);
    const row = await readRow(connId);
    expect(row.needsReconnection).toBe(true);
    expect(row.credentialsEncrypted).toBe(seeded.credentialsEncrypted);
  });
});

describe("every credential write stamps refresh_checked_at and returns what it wrote", () => {
  let ctx: TestContext;
  let token: TokenServer;
  let clientId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "stamp" });
    token = startTokenServer();
    clientId = await seedPinnedClient(ctx, token.url);
  });

  afterEach(() => token.stop());

  const visitOf = async (connId: string) =>
    (
      await db
        .select({ at: integrationConnections.refreshCheckedAt })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, connId))
    )[0]!.at;

  const clearVisit = (connId: string) =>
    db
      .update(integrationConnections)
      .set({ refreshCheckedAt: null, refreshFailureCount: 2 })
      .where(eq(integrationConnections.id, connId));

  it("insert, reconnect and refresh write-back each stamp the visit; the refresh names its revision", async () => {
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const save = (connectionId?: string) =>
      saveIntegrationConnection(scope, {
        packageId: GMAIL_PACKAGE_ID,
        authKey: "primary",
        accountId: "acct-1",
        credentials: { access_token: "tok", refresh_token: "rt-1" },
        clientRef: clientId,
        expiresAt: new Date(Date.now() - 60_000),
        actor: { type: "user", id: ctx.user.id },
        ...(connectionId ? { connectionId } : {}),
      });

    const created = await save();
    expect(await visitOf(created.id)).not.toBeNull();

    await clearVisit(created.id);
    await save(created.id);
    expect(await visitOf(created.id)).not.toBeNull();

    await clearVisit(created.id);
    token.setResponse({ access_token: "access-2", expires_in: 3600 });
    const outcome = await refreshOf(await readRefreshTarget(created.id), token.url, {
      kind: "expiring",
    });
    expect(outcome).toMatchObject({ status: "refreshed" });
    expect(await visitOf(created.id)).not.toBeNull();
    expect((outcome as { credentialRevision: string }).credentialRevision).toBe(
      (await readCredentialRevision(created.id))!,
    );
    const [row] = await db
      .select({ failures: integrationConnections.refreshFailureCount })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, created.id));
    expect(row!.failures).toBe(0);
  });

  it("records reconnected_at on the reconnect alone: not on the insert, not on the refresh write-back", async () => {
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const save = (connectionId?: string) =>
      saveIntegrationConnection(scope, {
        packageId: GMAIL_PACKAGE_ID,
        authKey: "primary",
        accountId: "acct-1",
        credentials: { access_token: "tok", refresh_token: "rt-1" },
        clientRef: clientId,
        expiresAt: new Date(Date.now() - 60_000),
        actor: { type: "user", id: ctx.user.id },
        ...(connectionId ? { connectionId } : {}),
      });
    const reconnectedAtOf = async (connId: string) =>
      (
        await db
          .select({ at: integrationConnections.reconnectedAt })
          .from(integrationConnections)
          .where(eq(integrationConnections.id, connId))
      )[0]!.at;

    const created = await save();
    expect(created.reconnected_at).toBeNull();
    expect(await reconnectedAtOf(created.id)).toBeNull();

    const before = Date.now();
    const reconnected = await save(created.id);
    const at = await reconnectedAtOf(created.id);
    expect(at!.getTime()).toBeGreaterThanOrEqual(before);
    expect(reconnected.reconnected_at).toBe(at!.toISOString());

    // A past value the refresh would overwrite if it wrote the column.
    const earlier = new Date("2026-01-02T03:04:05.000Z");
    await db
      .update(integrationConnections)
      .set({ reconnectedAt: earlier })
      .where(eq(integrationConnections.id, created.id));
    token.setResponse({ access_token: "access-2", expires_in: 3600 });
    const outcome = await refreshOf(await readRefreshTarget(created.id), token.url, {
      kind: "expiring",
    });
    expect(outcome).toMatchObject({ status: "refreshed" });
    expect(await reconnectedAtOf(created.id)).toEqual(earlier);
  });
});

describe("run launch — a token delivered by env or file", () => {
  const TOKEN_FILE = "/run/secrets/token";
  const ENV_AND_FILE = {
    env: { GMAIL_TOKEN: { value: "{$credential.access_token}" } },
    files: { [TOKEN_FILE]: { value: "{$credential.access_token}" } },
  };
  const inOneMinute = () => new Date(Date.now() + 60_000);

  let ctx: TestContext;
  let token: TokenServer;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "launch" });
    token = startTokenServer();
    token.setResponse({ access_token: "new-access", expires_in: 3600 });
  });

  afterEach(() => {
    token.stop();
  });

  /** One connection of an integration delivering by `delivery`, and what a launch makes of it. */
  async function launch(expiresAt: Date | null, delivery: Record<string, unknown> = ENV_AND_FILE) {
    const clientId = await seedPinnedClient(ctx, token.url, delivery);
    await seedSpacePackage(ctx.defaultSpaceId, GMAIL_PACKAGE_ID);
    const connId = await seedRefreshConnection(ctx, clientId, { expiresAt, label: "Work" });
    const { specs, dropped } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentSelectingTools(GMAIL_PACKAGE_ID, ["send"]),
      resolvedConnections: await bindAllConnections(GMAIL_PACKAGE_ID),
    });
    return { connId, spec: specs[0], dropped };
  }

  const delivered = (spec: Awaited<ReturnType<typeof launch>>["spec"]) => ({
    env: spec!.spawnEnv.GMAIL_TOKEN,
    file: Buffer.from(spec!.fileMounts![TOKEN_FILE]!.content_b64, "base64").toString("utf8"),
  });

  it("refreshes a token about to expire, stores it, and delivers the new one", async () => {
    const { connId, spec } = await launch(inOneMinute());

    expect(delivered(spec)).toEqual({ env: "new-access", file: "new-access" });
    expect(token.requests()).toBe(1);
    const stored = decryptCredentialsToStringMap((await fetchEncrypted(connId))!);
    expect(stored.access_token).toBe("new-access");
  });

  it("delivers a token still valid as stored", async () => {
    const { spec } = await launch(new Date(Date.now() + 3_600_000));
    expect(delivered(spec)).toEqual({ env: "old-access", file: "old-access" });
    expect(token.requests()).toBe(0);
  });

  it("leaves a token delivered over http to the on-demand refresh", async () => {
    const { spec } = await launch(inOneMinute(), {
      http: { in: "header", name: "Authorization", value: "{$credential.access_token}" },
    });
    expect(spec!.httpDelivery).toBe(true);
    expect(token.requests()).toBe(0);
  });

  it("drops the connection, saying why, when the provider revoked it", async () => {
    token.setResponse({ error: "invalid_grant" }, 400);

    const { connId, spec, dropped } = await launch(inOneMinute());

    expect(spec).toBeUndefined();
    expect(dropped).toEqual([
      {
        integrationId: GMAIL_PACKAGE_ID,
        reason: "no_delivery",
        connectionLabel: "Work",
        detail: "the refresh token was revoked upstream (invalid_grant)",
      },
    ]);
    const [row] = await db
      .select({ needsReconnection: integrationConnections.needsReconnection })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, connId));
    expect(row!.needsReconnection).toBe(true);
  });

  it("starts with the stored token when the provider fails", async () => {
    token.setResponse({ error: "server_error" }, 503);
    const { spec, dropped } = await launch(inOneMinute());
    expect(dropped).toEqual([]);
    expect(delivered(spec)).toEqual({ env: "old-access", file: "old-access" });
  });

  it("stops waiting for a slow provider, whose token is still stored once it answers", async () => {
    const clientId = await seedPinnedClient(ctx, token.url, ENV_AND_FILE);
    const connId = await seedRefreshConnection(ctx, clientId, { expiresAt: inOneMinute() });
    const manifest = gmailManifest(token.url, ENV_AND_FILE);
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    token.setDuringExchange(() => answered);

    const stored = { access_token: "old-access" };
    const result = await fieldsForDelivery(
      {
        connection: { ...(await readRefreshTarget(connId)), authKey: "primary" },
        integrationId: GMAIL_PACKAGE_ID,
        manifest,
        authDef: manifest.auths!.primary as AfpsManifestAuth,
      },
      stored,
      50,
    );
    expect(result).toEqual({ fields: stored });

    answer();
    const deadline = Date.now() + 5_000;
    let access: string | undefined;
    while (access !== "new-access" && Date.now() < deadline) {
      await Bun.sleep(20);
      access = decryptCredentialsToStringMap((await fetchEncrypted(connId))!).access_token;
    }
    expect(access).toBe("new-access");
  });
});
