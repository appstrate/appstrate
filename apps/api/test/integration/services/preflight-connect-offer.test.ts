// SPDX-License-Identifier: Apache-2.0

/**
 * `attachConnectOffers` against real rows (#1207) — the `block_user_connections`
 * gate and the connection scope of an in-place renewal.
 *
 * The pure decision matrix lives in `test/unit/services/preflight-connect-offer.test.ts`.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedSpace, seedSpacePackage } from "../../helpers/seed.ts";
import { seedIntegrationConnection } from "../../helpers/run-connection-fixtures.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { integrationConnections, spacePackages } from "@appstrate/db/schema";
import { and, eq } from "drizzle-orm";
import { attachConnectOffers } from "../../../src/services/connect/preflight-connect-offer.ts";
import {
  NO_BLOCK_LIFTS,
  userConnectionsBlockedBy,
} from "../../../src/services/package-settings.ts";
import { readConnectToken } from "../../../src/services/connect/connect-session.ts";
import type { IntegrationManifestCache } from "../../../src/services/integration-service.ts";
import type { ResolutionFieldError } from "../../../src/lib/errors.ts";
import type { Actor } from "../../../src/lib/actor.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";

const INTEGRATION = "@offers/blocked-svc";
const ACTOR: Actor = { type: "user", id: "user-1" };

function oauthManifest(): IntegrationManifest {
  return {
    type: "integration",
    schema_version: "0.1",
    source: { kind: "none" },
    auths: {
      primary: {
        type: "oauth2",
        delivery: { http: { in: "header", name: "Authorization", value: "Bearer x" } },
      },
    },
  } as unknown as IntegrationManifest;
}

/** Pre-seeded memo — `fetchIntegrationManifest` returns the hit without a SELECT. */
function manifestCache(): IntegrationManifestCache {
  const cache: IntegrationManifestCache = new Map();
  cache.set(INTEGRATION, Promise.resolve({ ok: true, manifest: oauthManifest() }));
  return cache;
}

function notConnected(): ResolutionFieldError {
  return {
    field: `integrations.${INTEGRATION}`,
    code: "not_connected",
    title: "Integration Not Connected",
    message: "not connected",
    auth_key: "primary",
  };
}

describe("attachConnectOffers — block_user_connections", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "offers" });
    await seedPackage({
      id: INTEGRATION,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: oauthManifest() as unknown as Record<string, unknown>,
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);
    await db
      .update(spacePackages)
      .set({ blockUserConnections: true })
      .where(
        and(
          eq(spacePackages.spaceId, ctx.defaultSpaceId),
          eq(spacePackages.packageId, INTEGRATION),
        ),
      );
  });

  it("refuses to mint for an actor who may only connect", async () => {
    const errors = [notConnected()];
    expect(
      await attachConnectOffers({
        errors,
        scope: { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        actor: ACTOR,
        policy: { canConnect: true, canConfigure: false, canConfigureOrg: false, delegated: false },
        manifestCache: manifestCache(),
      }),
    ).toEqual(errors);
  });

  it("a delegated renewal is offered only for a connection scoped to this space", async () => {
    const connectionId = await seedIntegrationConnection(ctx, INTEGRATION);
    const error = {
      ...notConnected(),
      code: "needs_reconnection",
      connection_id: connectionId,
      owned_by_actor: true,
    };
    const offer = async () =>
      (
        await attachConnectOffers({
          errors: [error],
          scope: { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
          actor: { type: "user", id: ctx.user.id },
          policy: {
            canConnect: true,
            canConfigure: false,
            canConfigureOrg: false,
            delegated: true,
          },
          manifestCache: manifestCache(),
        })
      )[0]!;

    const local = await offer();
    expect(local.connect_url).toStartWith("http");
    const token = new URL(local.connect_url!).searchParams.get("token");
    const claims = readConnectToken(token!);
    expect(claims).toMatchObject({ connection_id: connectionId, delegated: true });
    expect(claims!.scopes).toBeUndefined();

    await db
      .update(integrationConnections)
      .set({ spaceId: null })
      .where(eq(integrationConnections.id, connectionId));
    expect(await offer()).toEqual(error);
  });

  it("mints for an actor holding integrations:configure — the admin carve-out", async () => {
    // Same carve-out as `connectTarget`: an admin may create
    // the shared connection the block exists to force everyone onto.
    const [item] = await attachConnectOffers({
      errors: [notConnected()],
      scope: { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
      actor: ACTOR,
      policy: { canConnect: true, canConfigure: true, canConfigureOrg: false, delegated: false },
      manifestCache: manifestCache(),
    });
    expect(item!.connect_url).toStartWith("http");
    const token = new URL(item!.connect_url!).searchParams.get("token");
    expect(readConnectToken(token!)).toMatchObject({
      org_id: ctx.orgId,
      space_id: ctx.defaultSpaceId,
      package_id: INTEGRATION,
    });
  });
});

/**
 * The gate reads the flag off the space's own `space_packages` row — and it
 * must NOT require `enabled`: a lock recorded on an integration the space later
 * switched off is still the space's own decision.
 */
describe("userConnectionsBlockedBy — the space's own row decides", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "blocked" });
  });

  it("ignores another space's flag, and honours its own with the switch off", async () => {
    const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
    await seedPackage({
      id: INTEGRATION,
      homeSpaceId: elsewhere.id,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: oauthManifest() as unknown as Record<string, unknown>,
    });
    // The lock belongs to the home space: it says nothing here.
    await seedSpacePackage(elsewhere.id, INTEGRATION, { blockUserConnections: true });
    expect(
      await userConnectionsBlockedBy(ctx.defaultSpaceId, INTEGRATION, NO_BLOCK_LIFTS),
    ).toBeNull();

    // Placed here switched OFF, with its own lock: the lock holds.
    await seedSpacePackage(ctx.defaultSpaceId, INTEGRATION, {
      enabled: false,
      blockUserConnections: true,
    });
    expect(await userConnectionsBlockedBy(ctx.defaultSpaceId, INTEGRATION, NO_BLOCK_LIFTS)).toBe(
      "space",
    );
  });
});
