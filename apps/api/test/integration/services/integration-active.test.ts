// SPDX-License-Identifier: Apache-2.0

/**
 * Integration activation precedence — the single source of truth consulted by
 * the spawn resolver, agent readiness, the sidecar credential/bundle guards,
 * and the UI list. One rule:
 *
 *   1. An `space_packages` row EXISTS → its `enabled` flag wins (the
 *      explicit, sticky operator decision; a disabled row stays inactive).
 *   2. NO row → active iff an org offer reaching the space exists or the integration
 *      is runtime-bound. Naming an integration in `SYSTEM_INTEGRATIONS` activates
 *      NOTHING: it only offers OAuth clients an administrator may adopt.
 *
 * Covers `isIntegrationActive` (single) + `listActiveIntegrationIds` (batched),
 * including the sticky-disable path (an integration explicitly turned off
 * never silently re-activates).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedOrgOffer, seedPackage, seedSpace } from "../../helpers/seed.ts";
import { spacePackages } from "@appstrate/db/schema";
import {
  isIntegrationActive,
  listActiveIntegrationIds,
  resolveIntegrationActivations,
} from "../../../src/services/integration-connections.ts";
import {
  initSystemIntegrations,
  __resetSystemIntegrationsForTest,
} from "../../../src/services/integration-client-registry.ts";
import { isUserConnectionCreationBlocked } from "../../../src/services/integration-connection-resolver.ts";

const SYSTEM_INTEGRATION = "@myorg/gmail";
const DCR_INTEGRATION = "@myorg/remote-mcp";
const PLAIN_INTEGRATION = "@myorg/clickup";

describe("integration activation precedence", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    // gmail and remote-mcp each ship a platform client. Naming them changes
    // nothing about activation; clickup is not listed.
    initSystemIntegrations([
      {
        id: SYSTEM_INTEGRATION,
        clients: [
          {
            id: "gmail-system",
            auth_key: "google",
            client_id: "sys-client.apps.googleusercontent.com",
            client_secret: "sys-secret",
          },
        ],
      },
      {
        id: DCR_INTEGRATION,
        clients: [
          {
            id: "remote-system",
            auth_key: "oauth",
            client_id: "remote-client",
            token_endpoint_auth_method: "none",
          },
        ],
      },
    ]);
    // Homed in the space under test: a `space_packages` row only speaks for a
    // space the package is PLACED in, and what these cases separate is the
    // activation precedence, not the placement.
    const home = {
      orgId: ctx.orgId,
      type: "integration" as const,
      homeSpaceId: ctx.defaultSpaceId,
    };
    await seedPackage({ id: SYSTEM_INTEGRATION, ...home });
    await seedPackage({ id: DCR_INTEGRATION, ...home });
    await seedPackage({ id: PLAIN_INTEGRATION, ...home });
  });

  afterEach(() => {
    __resetSystemIntegrationsForTest();
  });

  async function installRow(packageId: string, enabled: boolean) {
    await db.insert(spacePackages).values({ spaceId: ctx.defaultSpaceId, packageId, enabled });
  }

  it("does NOT activate an integration named in SYSTEM_INTEGRATIONS with no row", async () => {
    expect(await isIntegrationActive(SYSTEM_INTEGRATION, ctx.defaultSpaceId)).toBe(false);
    expect(await isIntegrationActive(DCR_INTEGRATION, ctx.defaultSpaceId)).toBe(false);
  });

  it("activates it through an org offer reaching the space, with no row", async () => {
    await seedOrgOffer(ctx.orgId, SYSTEM_INTEGRATION, {
      personalSpaces: "all",
      allTeamSpaces: true,
    });
    expect(await isIntegrationActive(SYSTEM_INTEGRATION, ctx.defaultSpaceId)).toBe(true);
    // Not offered → still off.
    expect(await isIntegrationActive(DCR_INTEGRATION, ctx.defaultSpaceId)).toBe(false);
  });

  it("an offer to the admins' personal spaces only does not reach a team space", async () => {
    await seedOrgOffer(ctx.orgId, SYSTEM_INTEGRATION, {
      personalSpaces: "admins",
      allTeamSpaces: false,
    });
    expect(await isIntegrationActive(SYSTEM_INTEGRATION, ctx.defaultSpaceId)).toBe(false);
  });

  it("activates after an explicit enabled row, and the row wins over an offer when disabled", async () => {
    await installRow(SYSTEM_INTEGRATION, true);
    expect(await isIntegrationActive(SYSTEM_INTEGRATION, ctx.defaultSpaceId)).toBe(true);

    await seedOrgOffer(ctx.orgId, DCR_INTEGRATION, { personalSpaces: "all", allTeamSpaces: true });
    await installRow(DCR_INTEGRATION, false);
    expect(await isIntegrationActive(DCR_INTEGRATION, ctx.defaultSpaceId)).toBe(false);
  });

  it("leaves a non-system integration inactive with no install row", async () => {
    expect(await isIntegrationActive(PLAIN_INTEGRATION, ctx.defaultSpaceId)).toBe(false);
  });

  it("lists an explicitly enabled system-named integration as active (batched)", async () => {
    await installRow(SYSTEM_INTEGRATION, true);
    const ids = await listActiveIntegrationIds([SYSTEM_INTEGRATION], ctx.defaultSpaceId);
    expect(ids.has(SYSTEM_INTEGRATION)).toBe(true);
  });

  it("honors an enabled install row for a non-system integration", async () => {
    await installRow(PLAIN_INTEGRATION, true);
    expect(await isIntegrationActive(PLAIN_INTEGRATION, ctx.defaultSpaceId)).toBe(true);
  });

  it("honors a disabled install row for a non-system integration", async () => {
    await installRow(PLAIN_INTEGRATION, false);
    expect(await isIntegrationActive(PLAIN_INTEGRATION, ctx.defaultSpaceId)).toBe(false);
  });

  it("batched listActiveIntegrationIds applies the same precedence", async () => {
    // named in env + no row → inactive; plain + no row → inactive; offered to every space → active.
    await seedOrgOffer(ctx.orgId, DCR_INTEGRATION, { personalSpaces: "all", allTeamSpaces: true });
    const first = await listActiveIntegrationIds(
      [SYSTEM_INTEGRATION, PLAIN_INTEGRATION, DCR_INTEGRATION],
      ctx.defaultSpaceId,
    );
    expect(first.has(SYSTEM_INTEGRATION)).toBe(false);
    expect(first.has(PLAIN_INTEGRATION)).toBe(false);
    expect(first.has(DCR_INTEGRATION)).toBe(true);

    // Enable the system-named one, disable the offered one → flips both.
    await installRow(SYSTEM_INTEGRATION, true);
    await installRow(DCR_INTEGRATION, false);
    const flipped = await listActiveIntegrationIds(
      [SYSTEM_INTEGRATION, PLAIN_INTEGRATION, DCR_INTEGRATION],
      ctx.defaultSpaceId,
    );
    expect(flipped.has(SYSTEM_INTEGRATION)).toBe(true);
    expect(flipped.has(DCR_INTEGRATION)).toBe(false);
  });

  it("resolveIntegrationActivations applies the same precedence + carries block flag", async () => {
    // The shared resolver feeding BOTH the settings list endpoint and the
    // agent-editor detail endpoint. No row: env-named → inactive, offered → active.
    await seedOrgOffer(ctx.orgId, DCR_INTEGRATION, { personalSpaces: "all", allTeamSpaces: true });
    const map = await resolveIntegrationActivations(
      [SYSTEM_INTEGRATION, DCR_INTEGRATION, PLAIN_INTEGRATION],
      ctx.defaultSpaceId,
    );
    expect(map.get(SYSTEM_INTEGRATION)).toMatchObject({
      active: false,
      blockUserConnections: false,
    });
    expect(map.get(DCR_INTEGRATION)).toMatchObject({ active: true, blockUserConnections: false });
    expect(map.get(PLAIN_INTEGRATION)).toMatchObject({
      active: false,
      blockUserConnections: false,
    });

    // Every requested id is present even with no row.
    expect(map.size).toBe(3);

    // An explicit row wins either way.
    await installRow(SYSTEM_INTEGRATION, true);
    const after = await resolveIntegrationActivations([SYSTEM_INTEGRATION], ctx.defaultSpaceId);
    expect(after.get(SYSTEM_INTEGRATION)?.active).toBe(true);

    // Empty input → empty map (no query).
    expect((await resolveIntegrationActivations([], ctx.defaultSpaceId)).size).toBe(0);
  });

  /**
   * `block_user_connections` has two readers — this resolver, which feeds the
   * Integrations LIST and the detail page, and its ENFORCER,
   * `isUserConnectionCreationBlocked` (`services/integration-connection-resolver.ts`).
   * They must agree, or the padlock renders while `POST …/connect` admits every
   * member. Asked on an integration placed here from another home.
   */
  it("reports the lock its enforcer reads, on a row placed from another home", async () => {
    const PLACED = "@myorg/placed-lock";
    const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
    await seedPackage({
      id: PLACED,
      orgId: ctx.orgId,
      type: "integration",
      homeSpaceId: elsewhere.id,
    });
    await db.insert(spacePackages).values({
      spaceId: ctx.defaultSpaceId,
      packageId: PLACED,
      enabled: true,
      blockUserConnections: true,
    });

    const activations = await resolveIntegrationActivations([PLACED], ctx.defaultSpaceId);
    expect(activations.get(PLACED)).toMatchObject({
      active: true,
      via: "shared",
      blockUserConnections: true,
    });
    expect(await isUserConnectionCreationBlocked(ctx.defaultSpaceId, PLACED)).toBe(true);
  });
});
