// SPDX-License-Identifier: Apache-2.0

/**
 * The `0070` entry of `PENDING_DATA_SCRIPTS` counts the rows only the upgrade leaves behind; the
 * release must never write one, or the next boot refuses to start. Every placement writer runs
 * once in a personal and once in a team space, with and without an offer reaching it; every
 * connection share writer the same, with the connection's team axis on and off.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import {
  integrationConnectionShares,
  integrationConnections,
  packages,
} from "@appstrate/db/schema";
import { ApiError } from "@appstrate/core/api-errors";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { personalOf } from "../../helpers/personal-space.ts";
import {
  WHOLE_ORG_ACCESS,
  seedOAuthClient,
  seedOrgOffer,
  seedPackage,
  seedPublishedVersion,
  seedSpace,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { PENDING_DATA_SCRIPTS } from "../../../src/lib/boot-guards/pending-data-scripts.ts";
import {
  activatePackage,
  deactivatePackage,
  updateSpacePackage,
  type PlacementAuthority,
} from "../../../src/services/space-packages.ts";
import { sharePackage } from "../../../src/services/package-shares.ts";
import { setPackageAccess } from "../../../src/services/package-org-offers.ts";
import { withdrawPlacement } from "../../../src/services/package-placement.ts";
import { setSpaceDefaultIntegrationClient } from "../../../src/services/oauth-clients.ts";

const app = getTestApp();

const AGENT = "@reach/worker";
/** A system integration the deployment ships without switching it on. */
const SYSTEM = "@system/probe";

const guard = PENDING_DATA_SCRIPTS.find((entry) =>
  entry.script.endsWith("0070-settle-space-reach.ts"),
)!;

let ctx: TestContext;
let personalId: string;
let teamId: string;
let clientId: string;

/** A caller holding `<type>:share` wherever a package has a home, as `callerPlacementAuthority` judges an owner. */
const placeAs = (): PlacementAuthority => ({
  sharedBy: ctx.user.id,
  authorizeHome: (homeSpaceId) => homeSpaceId !== null,
});

const scopeOf = (spaceId: string) => ({ orgId: ctx.orgId, spaceId });

/** Moves the agent's home to `spaceId` (with its own row there), then out of it through the route. */
async function moveHomeOutOf(spaceId: string, keep: boolean) {
  await db.update(packages).set({ homeSpaceId: spaceId }).where(eq(packages.id, AGENT));
  await seedSpacePackage(spaceId, AGENT);
  const res = await app.request(`/api/packages/${AGENT}/home`, {
    method: "PUT",
    headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
    body: JSON.stringify({ home_space_id: ctx.defaultSpaceId, keep_in_previous_home: keep }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

const writers: Record<string, (spaceId: string, packageId: string) => Promise<unknown>> = {
  "the default-client door": (spaceId, packageId) =>
    packageId === SYSTEM
      ? setSpaceDefaultIntegrationClient(scopeOf(spaceId), SYSTEM, "primary", clientId)
      : Promise.resolve(),
  "the settings door of a placement": (spaceId, packageId) =>
    updateSpacePackage(scopeOf(spaceId), packageId, { modelId: null }, { requirePlacement: true }),
  "the settings door of an agent": (spaceId, packageId) =>
    updateSpacePackage(scopeOf(spaceId), packageId, { proxyId: null }),
  "the activation door": (spaceId, packageId) => activatePackage(scopeOf(spaceId), packageId),
  "the activation door of a sharer": (spaceId, packageId) =>
    activatePackage(scopeOf(spaceId), packageId, { placeAs: placeAs() }),
  "the deactivation door": (spaceId, packageId) => deactivatePackage(scopeOf(spaceId), packageId),
  "a share": (spaceId, packageId) =>
    sharePackage({ packageId, spaceId, orgId: ctx.orgId, placeAs: placeAs(), enabled: true }),
  ...Object.fromEntries(
    [true, false].map((allTeamSpaces) => [
      `the whole access, team axis ${allTeamSpaces ? "on" : "off"}`,
      (spaceId: string, packageId: string) =>
        setPackageAccess({
          orgId: ctx.orgId,
          packageId,
          actor: ctx.user.id,
          next: {
            allPersonalSpaces: true,
            allTeamSpaces,
            spaceIds: allTeamSpaces || packageId === SYSTEM ? [] : [spaceId],
          },
          mayOffer: true,
          placeAs: placeAs(),
          destinations: new Map(
            [personalId, teamId, ctx.defaultSpaceId].map((id) => [id, { enabled: true }]),
          ),
        }),
    ]),
  ),
  "a withdrawal": async (spaceId, packageId) => {
    await activatePackage(scopeOf(spaceId), packageId).catch(refusalOnly);
    await db.transaction((tx) => withdrawPlacement(tx, ctx.orgId, packageId, [spaceId]));
  },
  "a home move keeping the old home": (spaceId, packageId) =>
    packageId === AGENT ? moveHomeOutOf(spaceId, true) : Promise.resolve(),
  "a home move leaving the old home": (spaceId, packageId) =>
    packageId === AGENT ? moveHomeOutOf(spaceId, false) : Promise.resolve(),
};

/** An org-scoped connection of the system integration, the owner's, shared into the team space unless its axis is on. */
async function seedConnection(allTeamSpaces: boolean): Promise<string> {
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: SYSTEM,
      authKey: "primary",
      accountId: "acct-probe",
      orgId: ctx.orgId,
      originSpaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      credentialsEncrypted: "x",
      label: "Probe",
      clientRef: clientId,
      allTeamSpaces,
    })
    .returning({ id: integrationConnections.id });
  if (!allTeamSpaces) {
    await db
      .insert(integrationConnectionShares)
      .values({ connectionId: row!.id, spaceId: teamId, orgId: ctx.orgId });
  }
  return row!.id;
}

const put = async (path: string, body?: unknown) =>
  app.request(path, {
    method: "PUT",
    headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const connectionWriters: Record<
  string,
  (connectionId: string, spaceId: string) => Promise<Response>
> = {
  "the share door of a connection": (id, spaceId) =>
    put(`/api/integrations/${SYSTEM}/connections/${id}/shares/${spaceId}`),
  "the share door of an own connection": (id, spaceId) =>
    put(`/api/me/connections/${id}/shares/${spaceId}`),
  ...Object.fromEntries(
    [true, false].map((allTeamSpaces) => [
      `the whole access of a connection, team axis ${allTeamSpaces ? "on" : "off"}`,
      (id: string, spaceId: string) =>
        put(`/api/me/connections/${id}/access`, {
          all_team_spaces: allTeamSpaces,
          space_ids: allTeamSpaces ? [] : [spaceId],
        }),
    ]),
  ),
};

/** A door's refusal is an answer; anything else fails the test. */
function refusalOnly(err: unknown) {
  if (!(err instanceof ApiError)) throw err;
}

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "reach" });
  personalId = (await personalOf(ctx)).id;
  teamId = (await seedSpace({ orgId: ctx.orgId, name: "Team" })).id;
  await seedPackage({
    id: AGENT,
    orgId: ctx.orgId,
    type: "agent",
    homeSpaceId: ctx.defaultSpaceId,
    createdBy: ctx.user.id,
    draftManifest: { name: AGENT, version: "0.1.0", type: "agent", description: "Worker" },
  });
  await seedPublishedVersion(AGENT, "0.1.0");
  await seedPackage({
    id: SYSTEM,
    orgId: null,
    type: "integration",
    source: "system",
    draftManifest: {
      type: "integration",
      schema_version: "0.1",
      name: SYSTEM,
      version: "1.0.0",
      display_name: "Probe",
      source: { kind: "none" },
      auths: {
        primary: {
          type: "oauth2",
          authorization_endpoint: "https://idp.example.com/authorize",
          token_endpoint: "https://idp.example.com/token",
          token_endpoint_auth_method: "client_secret_post",
          required_scopes: ["read"],
          authorized_uris: ["https://api.example.com/**"],
          delivery: { http: { in: "header", name: "Authorization", value: "{$credential.token}" } },
        },
      },
    },
  });
  clientId = await seedOAuthClient({
    orgId: ctx.orgId,
    access: WHOLE_ORG_ACCESS,
    integrationId: SYSTEM,
    authKey: "primary",
    isDefault: true,
  });
});

describe("no reach writer leaves a row the 0070 guard counts", () => {
  for (const [writer, run] of Object.entries(writers)) {
    for (const kind of ["personal", "team"] as const) {
      for (const offered of [false, true]) {
        for (const packageId of [AGENT, SYSTEM]) {
          it(`${writer}, ${packageId} in a ${kind} space, ${offered ? "offered" : "no offer"}`, async () => {
            if (offered) await seedOrgOffer(ctx.orgId, packageId);
            expect(await guard.pending(db)).toBe(0);
            await run(kind === "personal" ? personalId : teamId, packageId).catch(refusalOnly);
            expect(await guard.pending(db)).toBe(0);
          });
        }
      }
    }
  }

  for (const [writer, run] of Object.entries(connectionWriters)) {
    for (const kind of ["personal", "team"] as const) {
      for (const axis of [false, true]) {
        it(`${writer}, into a ${kind} space, connection axis ${axis ? "on" : "off"}`, async () => {
          const connectionId = await seedConnection(axis);
          expect(await guard.pending(db)).toBe(0);
          const res = await run(connectionId, kind === "personal" ? personalId : teamId);
          expect(res.status, await res.clone().text()).toBeLessThan(500);
          expect(await guard.pending(db)).toBe(0);
        });
      }
    }
  }

  it("refuses a client choice for a system integration in a personal space no offer reaches", async () => {
    let refusal: unknown;
    await setSpaceDefaultIntegrationClient(scopeOf(personalId), SYSTEM, "primary", clientId).catch(
      (err: unknown) => (refusal = err),
    );
    expect(refusal).toBeInstanceOf(ApiError);
    expect(refusal).toMatchObject({ status: 409, code: "personal_space_takes_offers_only" });
  });
});
