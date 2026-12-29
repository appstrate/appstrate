// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0080` against the test database: an organization that uses a retired integration keeps it
 * as its own package, with the same connections, in the same spaces, whatever its agents pinned; one
 * that does not sees it no more; what the script cannot hand over stops it with nothing changed; the
 * boot guard counts exactly what it deletes.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import type { SystemPackageEntry } from "@appstrate/core/system-packages";
import { unzipArtifact } from "@appstrate/core/zip";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { db, toRows } from "@appstrate/db/client";
import { integrationConnections, webhooks } from "@appstrate/db/schema";
import * as storage from "@appstrate/db/storage";
import { runRetireApiIntegrations } from "../migration/0080-retire-api-integrations.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { PACKAGE_ITEMS_BUCKET } from "../../apps/api/src/services/package-items/config.ts";
import {
  AGENT_PACKAGES_BUCKET,
  downloadVersionZip,
  versionZipKey,
} from "../../apps/api/src/services/package-storage.ts";
import { resolveSpaceDefaults } from "../../apps/api/src/services/oauth-client-defaults.ts";
import { setDefaultModel } from "../../apps/api/src/services/org-models.ts";
import { _setSystemPackagesForTesting } from "../../apps/api/src/services/system-packages.ts";
import { getTestApp } from "../../apps/api/test/helpers/app.ts";
import {
  authHeaders,
  createTestContext,
  type TestContext,
} from "../../apps/api/test/helpers/auth.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { ensurePersonalSpaceFor } from "../../apps/api/test/helpers/personal-space.ts";
import {
  created,
  postJson,
  runEnded,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
} from "../../apps/api/test/helpers/scripted-model.ts";
import {
  seedAgent,
  seedOAuthClient,
  seedOrgOffer,
  seedPackage,
  seedPublishedVersion,
  seedRun,
  seedSchedule,
  seedSpace,
  seedSpacePackage,
} from "../../apps/api/test/helpers/seed.ts";

const ENTRY = PENDING_DATA_SCRIPTS.find(
  (e) => e.script === "scripts/migration/0080-retire-api-integrations.ts",
)!;
const OLD = "@appstrate/firecrawl";
const COPY = "@orga/firecrawl";
const AGENT = "@orga/watcher";
const HOME_AGENT = "@orga/mine";
/** Its id starts with the retired one's, and stays. */
const NEIGHBOUR = "@appstrate/firecrawl-mcp";
const app = getTestApp();

const shipped = {
  name: OLD,
  version: "1.0.4",
  type: "integration",
  schema_version: "0.3",
  display_name: "Firecrawl (API)",
  source: { kind: "none" },
  default_tools: ["api_call"],
  auths: {
    primary: {
      type: "api_key",
      authorized_uris: ["https://api.firecrawl.dev/**"],
      credentials: {
        schema: { type: "object", properties: { api_key: { type: "string" } } },
      },
      delivery: {
        http: { in: "header", name: "Authorization", value: "{$credential.api_key}" },
      },
    },
  },
  _meta: { "dev.appstrate/api": { auths: { primary: {} } } },
};

const agentManifest = (name: string, range: string) => ({
  name,
  version: "1.0.0",
  type: "agent",
  schema_version: "0.3",
  display_name: name,
  dependencies: {
    integrations: { [OLD]: range, ...(name === HOME_AGENT ? { [NEIGHBOUR]: "^1.0.0" } : {}) },
  },
  integrations_configuration: { [OLD]: { tools: ["api_call"], required: true } },
});

const lines: string[] = [];
const run = (apply: boolean) => runRetireApiIntegrations({ apply, out: (l) => lines.push(l) });
const query = async <T>(q: ReturnType<typeof sql>) => toRows<T>(await db.execute(q));
const pending = () => ENTRY.pending(db);

let restore: () => void;
let a: TestContext;
let team: string;
let off: string;
let personal: string;
let connectionId: string;
let waitingRun: string;

const get = async (ctx: TestContext, path: string, spaceId: string) => {
  const res = await app.request(path, { headers: { ...authHeaders(ctx), "X-Space-Id": spaceId } });
  return { status: res.status, body: (await res.json()) as any };
};
/** What a launch of `agent` in `spaceId` would do: blocked or not, and with which connections. */
const readiness = async (agent: string, spaceId: string) => {
  const { status, body } = await get(a, `/api/agents/${agent}/connection-readiness`, spaceId);
  return {
    status,
    blocks: body.blocks_run,
    errors: body.errors,
    connections: body.integrations
      ?.filter((i: any) => !i.integration_package_id.endsWith("-mcp"))
      .map((i: any) => i.resolution.resolved_connection_ids),
  };
};
/** The packages whose id is `…/firecrawl…` that the library of `spaceId` shows, on or off. */
const library = async (ctx: TestContext, spaceId: string) => {
  const { body } = await get(ctx, "/api/library", spaceId);
  return [...new Set(JSON.stringify(body).match(/@[a-z]+\/firecrawl[a-z0-9-]*(?=")/g) ?? [])];
};
const stored = async () => ({
  packages: await query(
    sql`SELECT id, home_space_id, draft_manifest, lock_version FROM packages ORDER BY id`,
  ),
  versions: await query(
    sql`SELECT package_id, version, manifest FROM package_versions ORDER BY id`,
  ),
  placements: await query(sql`SELECT * FROM space_packages ORDER BY space_id, package_id`),
  connections: await query(sql`SELECT * FROM integration_connections`),
  runs: await query(sql`SELECT id, resolved_connections FROM runs`),
});

describe("0080 — retire the API integrations", () => {
  scriptedRuns(() => restore());

  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    restore = _setSystemPackagesForTesting(
      new Map([
        [
          OLD,
          {
            packageId: OLD,
            scope: "@appstrate",
            name: "firecrawl",
            type: "integration",
            version: shipped.version,
            manifest: shipped,
            zipBuffer: Buffer.alloc(0),
            content: "",
            files: {},
          } satisfies SystemPackageEntry,
        ],
      ]),
    );
    await seedPackage({
      id: OLD,
      orgId: null,
      homeSpaceId: null,
      type: "integration",
      source: "system",
      draftManifest: shipped,
    });
    await seedPublishedVersion(OLD, shipped.version, { manifest: shipped });

    a = await createTestContext({ orgSlug: "orga" });
    team = (await seedSpace({ orgId: a.orgId, name: "Team" })).id;
    off = (await seedSpace({ orgId: a.orgId, name: "Off" })).id;
    personal = (await ensurePersonalSpaceFor(a.orgId, a.user.id)).id;
    await seedSpacePackage(team, OLD);
    await seedSpacePackage(off, OLD, { enabled: false });
    // A row of a personal space on a package homed elsewhere only switches it.
    await seedSpacePackage(personal, OLD, { placedByOffer: true });

    // The version `1.0.2` exists nowhere: the shipped package ignored the pin.
    for (const [id, home, range] of [
      [AGENT, team, "1.0.2"],
      [HOME_AGENT, personal, "^1.0.0"],
    ] as const) {
      const manifest = agentManifest(id, range);
      await seedAgent({ id, orgId: a.orgId, homeSpaceId: home, draftManifest: manifest });
      const version = await seedPublishedVersion(id, "1.0.0", { manifest, content: "Do it." });
      await db.execute(sql`INSERT INTO package_version_dependencies
        (version_id, dep_scope, dep_name, dep_type, version_range)
        VALUES (${version.id}, '@appstrate', 'firecrawl', 'integration', ${range})`);
      await seedSpacePackage(home, id);
    }
    const [connection] = await db
      .insert(integrationConnections)
      .values({
        integrationId: OLD,
        authKey: "primary",
        accountId: "me",
        label: "Me",
        orgId: a.orgId,
        userId: a.user.id,
        credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "x" } }),
      })
      .returning();
    connectionId = connection!.id;
    await db.execute(sql`INSERT INTO space_integration_defaults
      (space_id, integration_package_id, connection_ids)
      VALUES (${team}, ${OLD}, ARRAY[${connectionId}]::uuid[])`);
    await db.execute(sql`INSERT INTO connection_calls (org_id, space_id, integration_id, actor_type,
        actor_id, auth_method, duration_ms, method, outcome)
      VALUES (${a.orgId}, ${team}, ${OLD}, 'user', ${a.user.id}, 'run', 1, 'GET', 'success')`);
    await seedSchedule({
      packageId: AGENT,
      orgId: a.orgId,
      spaceId: team,
      userId: a.user.id,
      connectionOverrides: { [OLD]: [connectionId] },
      dependencyOverrides: { [OLD]: "1.0.3" },
    });
    waitingRun = (
      await seedRun({
        packageId: AGENT,
        orgId: a.orgId,
        spaceId: team,
        userId: a.user.id,
        status: "input_required",
        connectionOverrides: { [OLD]: [connectionId] },
        // Ran the shipped version, as every other pin did: the copy's draft is not that.
        dependencyOverrides: { [OLD]: "draft" },
      })
    ).id;
  });

  it("a dry run says what it would do and writes nothing", async () => {
    expect(await pending()).toBe(1);
    const before = await stored();
    const handovers = await run(false);
    expect(handovers).toEqual([
      {
        integration: OLD,
        orgId: a.orgId,
        copy: COPY,
        homeSpaceId: team,
        // The agent's draft and version, the schedule and the waiting run.
        repinned: 4,
        quotedBy: [],
      },
    ]);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(await stored()).toEqual(before);
    expect(await downloadVersionZip(COPY, shipped.version)).toBeNull();
  });

  it("the organization's agents launch as before, in the same spaces", async () => {
    const before = [await readiness(AGENT, team), await readiness(HOME_AGENT, personal)];
    expect(before).toEqual(
      Array(2).fill({ status: 200, blocks: false, errors: [], connections: [[connectionId]] }),
    );
    await run(true);
    restore(); // the release ships it no more
    restore = _setSystemPackagesForTesting(new Map());
    expect([await readiness(AGENT, team), await readiness(HOME_AGENT, personal)]).toEqual(before);
    expect(await library(a, team)).toEqual([COPY]);
    await assertNoPendingDataScripts(null, [ENTRY]);

    const placements = await query(sql`SELECT space_id, enabled, placed_by_offer
      FROM space_packages WHERE package_id = ${COPY} ORDER BY space_id`);
    expect(placements).toEqual(
      [
        { space_id: team, enabled: true, placed_by_offer: false },
        { space_id: off, enabled: false, placed_by_offer: false },
        { space_id: personal, enabled: true, placed_by_offer: false },
      ].sort((x, y) => (x.space_id < y.space_id ? -1 : 1)),
    );
  });

  it("the published version runs with the copy, and calls it with the same connection", async () => {
    await run(true);
    restore();
    restore = _setSystemPackagesForTesting(new Map());
    await setDefaultModel(a.orgId, await seedScriptedModel(a.orgId));
    const asked: string[] = [];
    scriptModel(async (body) => {
      asked.push(body);
      return "Done.";
    });
    const launch = await postJson(
      a,
      `/api/agents/${AGENT}/run?version=1.0.0`,
      {},
      { ...authHeaders(a), "X-Space-Id": team },
    );
    const ended = await runEnded((await created(launch)).id);
    expect(ended.status, ended.error ?? "").toBe("success");
    expect(ended.resolvedConnections![COPY]!.map((c) => c.connectionId)).toEqual([connectionId]);
    expect(asked[0]).toContain('"orga_firecrawl__api_call"');
  });

  it("renames it wherever it is stored, and corrects the ranges the copy cannot satisfy", async () => {
    await run(true);
    const agents = await query<{ id: string; draft: any; version: any; lock: number }>(
      sql`SELECT p.id, p.draft_manifest AS draft, v.manifest AS version, p.lock_version AS lock
        FROM packages p JOIN package_versions v ON v.package_id = p.id
        WHERE p.type = 'agent' ORDER BY p.id`,
    );
    for (const [agent, range] of [
      [agents[0]!, "^1.0.0"],
      [agents[1]!, "^1.0.4"],
    ] as const) {
      for (const manifest of [agent.draft, agent.version]) {
        expect(manifest.dependencies.integrations).toEqual({
          [COPY]: range,
          ...(agent.id === HOME_AGENT ? { [NEIGHBOUR]: "^1.0.0" } : {}),
        });
        expect(manifest.integrations_configuration).toEqual({
          [COPY]: { tools: ["api_call"], required: true },
        });
      }
      expect(agent.lock).toBe(2);
    }
    expect(
      await query(sql`SELECT dep_scope, dep_name, version_range FROM package_version_dependencies
        ORDER BY version_range`),
    ).toEqual([
      { dep_scope: "@orga", dep_name: "firecrawl", version_range: "^1.0.0" },
      { dep_scope: "@orga", dep_name: "firecrawl", version_range: "^1.0.4" },
    ]);
    expect(
      await query(sql`SELECT connection_overrides AS c, dependency_overrides AS d
        FROM package_schedules`),
    ).toEqual([{ c: { [COPY]: [connectionId] }, d: { [COPY]: "^1.0.4" } }]);
    expect(
      await query(sql`SELECT connection_overrides AS c, dependency_overrides AS d
        FROM runs WHERE id = ${waitingRun}`),
    ).toEqual([{ c: { [COPY]: [connectionId] }, d: { [COPY]: "^1.0.4" } }]);
    expect(await query(sql`SELECT integration_id AS id FROM connection_calls`)).toEqual([
      { id: COPY },
    ]);
    expect(
      await query(sql`SELECT integration_package_id AS id FROM space_integration_defaults`),
    ).toEqual([{ id: COPY }]);
  });

  it("the copy is a published package of the organization, with archives of its own", async () => {
    await run(true);
    const [copy] = await query<{ integrity: string; manifest: any; tag: string }>(
      sql`SELECT v.integrity, v.manifest, t.tag FROM package_versions v
        JOIN package_dist_tags t ON t.version_id = v.id WHERE v.package_id = ${COPY}`,
    );
    expect(copy).toMatchObject({ tag: "latest", manifest: { ...shipped, name: COPY } });
    const zip = await downloadVersionZip(COPY, shipped.version, copy!.integrity);
    const draft = await storage.downloadFile(
      PACKAGE_ITEMS_BUCKET,
      `${a.orgId}/integrations/${COPY}.afps`,
    );
    for (const bytes of [zip!, draft!]) {
      const manifest = unzipArtifact(new Uint8Array(bytes))["manifest.json"]!;
      expect(JSON.parse(new TextDecoder().decode(manifest)).name).toBe(COPY);
    }
    const [row] = await query(
      sql`SELECT org_id, source, home_space_id, forked_from FROM packages WHERE id = ${COPY}`,
    );
    expect(row).toEqual({
      org_id: a.orgId,
      source: "local",
      home_space_id: team,
      forked_from: null,
    });
    const { body } = await get(a, `/api/packages/integrations/${COPY}`, team);
    expect(body.has_unarchived_changes).toBe(false);
  });

  it("each space keeps its default OAuth client, and the home can move", async () => {
    const client = (spaceId: string) =>
      seedOAuthClient({
        orgId: a.orgId,
        integrationId: OLD,
        authKey: "primary",
        access: { spaceIds: [spaceId] },
      });
    const [ofTeam, ofOff] = [await client(team), await client(off)];
    const defaults = async (integration: string) => {
      const defaultOf = await resolveSpaceDefaults(a.orgId, [integration], [team, off]);
      return [team, off].map((spaceId) => defaultOf(spaceId, integration, "primary")?.id);
    };
    expect(await defaults(OLD)).toEqual([ofTeam, ofOff]);
    await run(true);
    // `team` is the home, which both clients reach now.
    expect(await defaults(COPY)).toEqual([ofTeam, ofOff]);

    const moved = await app.request(`/api/packages/${COPY}/home`, {
      method: "PUT",
      headers: { ...authHeaders(a), "Content-Type": "application/json" },
      body: JSON.stringify({ home_space_id: off, keep_in_previous_home: true }),
    });
    expect(moved.status, await moved.text()).toBe(200);
    expect(
      await query(sql`SELECT client_id, space_id FROM integration_oauth_client_spaces
        ORDER BY client_id`),
    ).toEqual([ofTeam, ofOff].sort().map((id) => ({ client_id: id, space_id: team })));
  });

  it("a webhook filtered on it follows the copy; without one it is switched off", async () => {
    const c = await createTestContext({ orgSlug: "orgc" });
    await db.insert(webhooks).values(
      [a.orgId, c.orgId].map((orgId) => ({
        id: `wh_${orgId}`,
        orgId,
        level: "org" as const,
        url: "https://example.com/hook",
        events: ["credential.needs_reconnection"],
        packageId: OLD,
        secret: "whsec_test",
      })),
    );
    expect((await run(true)).map((h) => h.orgId)).toEqual([a.orgId]);
    const filters = await query<{ org_id: string; package_id: string; enabled: boolean }>(
      sql`SELECT org_id, package_id, enabled FROM webhooks`,
    );
    expect(filters.sort((x) => (x.org_id === a.orgId ? -1 : 1))).toEqual([
      { org_id: a.orgId, package_id: COPY, enabled: true },
      { org_id: c.orgId, package_id: OLD, enabled: false },
    ]);
  });

  it("an organization that never used it loses it; an offer and a taken name are respected", async () => {
    const b = await createTestContext({ orgSlug: "orgb" });
    const c = await createTestContext({ orgSlug: "orgc" });
    const other = (await seedSpace({ orgId: b.orgId, name: "Other" })).id;
    await seedOrgOffer(b.orgId, OLD);
    await seedSpacePackage(other, OLD, { enabled: false });
    await seedPackage({ id: "@orgb/firecrawl", orgId: b.orgId, homeSpaceId: b.defaultSpaceId });
    await seedSpacePackage(c.defaultSpaceId, OLD, { enabled: false });

    const handovers = await run(true);
    restore();
    restore = _setSystemPackagesForTesting(new Map());
    expect(handovers.map((h) => [h.orgId, h.copy]).sort()).toEqual(
      [
        [a.orgId, COPY],
        [b.orgId, "@orgb/firecrawl-api"],
      ].sort(),
    );
    expect(await library(c, c.defaultSpaceId)).toEqual([]);
    expect(await library(b, b.defaultSpaceId)).toContain("@orgb/firecrawl-api");
    // Placed by the offer, and still off where the space had switched it off.
    expect(
      await query(sql`SELECT space_id, enabled, placed_by_offer FROM space_packages
        WHERE package_id = '@orgb/firecrawl-api'`),
    ).toEqual([{ space_id: other, enabled: false, placed_by_offer: true }]);
    expect(await query(sql`SELECT package_id FROM org_package_offers`)).toEqual([
      { package_id: "@orgb/firecrawl-api" },
    ]);
    const res = await app.request(`/api/spaces/${c.defaultSpaceId}/packages`, {
      method: "POST",
      headers: { ...authHeaders(c), "Content-Type": "application/json" },
      body: JSON.stringify({ packageId: OLD }),
    });
    expect(res.status).toBe(404);
  });

  it("names the instructions that quote the former id or its tools", async () => {
    await db.execute(sql`UPDATE packages SET draft_content = 'Call appstrate_firecrawl__api_call.'
      WHERE id = ${AGENT}`);
    await db.execute(sql`UPDATE packages SET draft_content = 'Use @appstrate/firecrawl-mcp.'
      WHERE id = ${HOME_AGENT}`);
    const [handover] = await run(false);
    expect(handover!.quotedBy).toEqual([AGENT]);
  });

  it("refuses, changing nothing, while an organization uses the platform's OAuth client", async () => {
    await db.execute(sql`INSERT INTO integration_oauth_clients
      (org_id, integration_package_id, auth_key, all_team_spaces, system_client_ref, client_secret_encrypted)
      VALUES (${a.orgId}, ${OLD}, 'primary', true, 'platform-client', '')`);
    const before = await stored();
    await expect(run(true)).rejects.toThrow("the platform's OAuth client");
    expect(lines.join("\n")).toContain(a.orgId);
    expect(await stored()).toEqual(before);
  });

  it("refuses, changing nothing, when the storage is not the platform's", async () => {
    await storage.deleteFile(AGENT_PACKAGES_BUCKET, versionZipKey(OLD, shipped.version));
    const before = await stored();
    await expect(run(true)).rejects.toThrow("is not in the storage this process reads");
    expect(await stored()).toEqual(before);
  });

  it("a second run writes nothing", async () => {
    await run(true);
    const once = await stored();
    expect(await run(true)).toEqual([]);
    expect(await stored()).toEqual(once);
    expect(lines.at(-1)).toBe("0080: APPLIED — committed.");
  });
});
