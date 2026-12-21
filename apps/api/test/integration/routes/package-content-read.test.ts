// SPDX-License-Identifier: Apache-2.0

/**
 * The content read of a package (#2638, #2689): `<type>:read` in a space where it is placed,
 * whatever space the request enters, on every content door and through every transport — a
 * session, the chat's loopback bearer and a real MCP instance token re-entering through
 * `invoke_operation` (apps/api/AGENTS.md, "One rule per resource, whatever the door").
 *
 * A team agent; V views the team (reads agents, does not run them), R runs in it (no read).
 * - V reads it from the team and from V's personal space, where it is not placed: the detail
 *   then answers `active: false`, `availability: null`.
 * - The chat's bearer reaches the space it entered only (D1): from the personal space, 404.
 * - R gets the detail's SUMMARY where it holds `agents:run` in a space placing the agent, and a
 *   404 on every other door; the prompt never shows.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { orgPackageSettings } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { flushRedis } from "../../helpers/redis.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedPublishedVersion,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
  seedUnreachableSpace,
} from "../../helpers/seed.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { invokeOperation, mintMcpInstanceToken } from "../../helpers/mcp.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { orgPermissions, presetPermissions } from "../../../src/lib/permissions.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";

const app = getTestApp();
await registerTestPlatformApp();

/** Another scope than the organization's: a fork refuses a source of its own. */
const SCOPE = "@vendor";
const NAME = "report";
const AGENT = `${SCOPE}/${NAME}`;
const MARKER = "PROMPT-MARKER-2689";

interface Door {
  label: string;
  method: "GET" | "POST";
  path: string;
  operation: string;
  pathParams?: Record<string, string>;
  query?: Record<string, string>;
  /** The door hands over the prompt itself (the control that a 200 carried the content). */
  showsPrompt?: boolean;
  /** An organization-level route: it enters no space. */
  orgLevel?: boolean;
}

const DOORS: Door[] = [
  {
    label: "detail",
    method: "GET",
    path: `/api/packages/agents/${AGENT}`,
    operation: "getAgentPackage",
    showsPrompt: true,
  },
  {
    label: "versions",
    method: "GET",
    path: `/api/packages/agents/${AGENT}/versions`,
    operation: "listAgentVersions",
  },
  {
    label: "versions info",
    method: "GET",
    path: `/api/packages/agents/${AGENT}/versions/info`,
    operation: "getAgentVersionInfo",
  },
  {
    label: "version detail",
    method: "GET",
    path: `/api/packages/agents/${AGENT}/versions/1.0.0`,
    operation: "getAgentVersionDetail",
    pathParams: { version: "1.0.0" },
    showsPrompt: true,
  },
  {
    label: "files",
    method: "GET",
    path: `/api/packages/${AGENT}/files`,
    operation: "listPackageFiles",
  },
  {
    label: "file content",
    method: "GET",
    path: `/api/packages/${AGENT}/files/content?path=prompt.md`,
    operation: "getPackageFileContent",
    query: { path: "prompt.md" },
    showsPrompt: true,
  },
  {
    label: "download",
    method: "GET",
    path: `/api/packages/${AGENT}/1.0.0/download`,
    operation: "downloadPackageVersion",
    pathParams: { version: "1.0.0" },
  },
  {
    label: "org settings",
    method: "GET",
    path: `/api/org-packages/${AGENT}/settings`,
    operation: "getOrgPackageSettings",
    orgLevel: true,
  },
];

type Transport = "session" | "mcp" | "chat";
interface Answer {
  status: number;
  text: string;
  body: Record<string, unknown>;
}

let owner: TestContext;
let team: string;
let viewer: TestContext;
let runner: TestContext;
/** One MCP instance token per member and test: each mint registers a client. */
let tokens: Map<string, Promise<string>>;

beforeEach(async () => {
  tokens = new Map();
  await truncateAll();
  await flushRedis();
  owner = await createTestContext({ orgSlug: "contentorg" });
  // Closed: a member holds a role there only through an explicit membership.
  team = (await seedSpace({ orgId: owner.orgId, name: "Team", visibility: "closed" })).id;
  viewer = await memberContext(owner, "member");
  runner = await memberContext(owner, "member");
  await seedSpaceMember({ spaceId: team, userId: viewer.user.id, presetRole: "viewer" });
  await seedSpaceMember({ spaceId: team, userId: runner.user.id, presetRole: "runner" });
  await seedAgent({
    id: AGENT,
    orgId: owner.orgId,
    homeSpaceId: team,
    createdBy: owner.user.id,
    draftManifest: { name: AGENT, version: "1.0.0", type: "agent", description: "Weekly" },
    draftContent: `Write the report. ${MARKER}`,
  });
  await seedPublishedVersion(AGENT, "1.0.0");
  await seedSpacePackage(team, AGENT);
});

function tokenOf(member: TestContext): Promise<string> {
  if (!tokens.has(member.user.id)) tokens.set(member.user.id, mintMcpInstanceToken(app, member));
  return tokens.get(member.user.id)!;
}

const personalOf = async (member: TestContext) =>
  (await ensurePersonalSpaceFor(owner.orgId, member.user.id)).id;

/** `member`'s call of `door` through `transport`, entering `spaceId`. */
async function call(
  member: TestContext,
  transport: Transport,
  spaceId: string,
  door: Pick<Door, "method" | "path" | "operation" | "pathParams" | "query" | "orgLevel">,
  body?: Record<string, unknown>,
): Promise<Answer> {
  if (transport === "mcp") {
    const answer = await invokeOperation(app, `/api/mcp/o/${owner.orgId}`, await tokenOf(member), {
      operation_id: door.operation,
      ...(door.orgLevel ? {} : { space_id: spaceId }),
      path_params: { scope: SCOPE, name: NAME, ...door.pathParams },
      ...(door.query ? { query: door.query } : {}),
      ...(body ? { body } : {}),
    });
    if (answer.status === undefined) throw new Error(`MCP refusal: ${JSON.stringify(answer)}`);
    return {
      status: answer.status,
      text: JSON.stringify(answer),
      body: (answer.body ?? {}) as Record<string, unknown>,
    };
  }
  const headers =
    transport === "session"
      ? authHeaders(member, { "X-Space-Id": spaceId })
      : {
          // The chat's bearer for a conversation over both of the member's spaces.
          ...loopbackHeaders(member, owner.orgId, {
            orgRole: "member",
            permissions: [...new Set([...orgPermissions("member"), ...presetPermissions("admin")])],
            spaceIds: [await personalOf(member), team],
            restricted: false,
          }),
          "X-Space-Id": spaceId,
        };
  const res = await app.request(door.path, {
    method: door.method,
    headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // A file's bytes or an archive.
  }
  return { status: res.status, text, body: parsed };
}

/**
 * Every (transport, entered space) a member calls from. The MCP token invokes from the personal
 * space only: neither preset holds `mcp:invoke` in the team, so `invoke_operation` is not granted
 * there, whatever the operation.
 */
async function entries(member: TestContext) {
  const personal = await personalOf(member);
  return [
    { transport: "session", where: "team", spaceId: team },
    { transport: "session", where: "personal", spaceId: personal },
    { transport: "mcp", where: "personal", spaceId: personal },
    { transport: "chat", where: "team", spaceId: team },
    { transport: "chat", where: "personal", spaceId: personal },
  ] as const;
}

describe("a team agent's content, read by a viewer of the team", () => {
  it("is served from the team and from the personal space, the chat bearer reaching only the space it entered", async () => {
    for (const { transport, where, spaceId } of await entries(viewer)) {
      // D1: the chat's bearer reads in the space it entered alone. The personal space places
      // nothing, and an organization-level route enters no space at all.
      const reaches = transport !== "chat" || where === "team";
      for (const door of DOORS) {
        const expected = reaches && !(transport === "chat" && door.orgLevel) ? 200 : 404;
        const answer = await call(viewer, transport, spaceId, door);
        expect([transport, where, door.label, answer.status]).toEqual([
          transport,
          where,
          door.label,
          expected,
        ]);
        // `invoke_operation` summarises a file's bytes (`application/octet-stream`) without them.
        const bytesOmitted = transport === "mcp" && door.label === "file content";
        if (expected === 200 && door.showsPrompt && !bytesOmitted) {
          expect(answer.text).toContain(MARKER);
        }
        if (expected === 404) expect(answer.text).not.toContain(MARKER);
        if (door.label === "detail" && reaches) {
          // The per-space part answers for the space entered.
          if (where === "team") {
            expect(answer.body.active).toBe(true);
            expect(answer.body.availability).toEqual(expect.objectContaining({ via: "home" }));
          } else {
            expect(answer.body).toMatchObject({ active: false, availability: null });
          }
        }
      }
    }
  });

  it("forks it into the personal space, the chat bearer excepted (D1)", async () => {
    const personal = await personalOf(viewer);
    const fork = { method: "POST", path: `/api/packages/${AGENT}/fork`, operation: "forkPackage" };
    const forked = (transport: Transport) =>
      call(viewer, transport, personal, fork as Door, { name: `fork-${transport}` });
    expect((await forked("session")).status).toBe(201);
    expect((await forked("mcp")).status).toBe(201);
    expect((await forked("chat")).status).toBe(404);
  });
});

describe("a team agent's content, asked by a runner of the team", () => {
  it("is the detail's summary where the runner reaches a placing space, and a 404 everywhere else", async () => {
    for (const { transport, where, spaceId } of await entries(runner)) {
      const reachesTeam = transport !== "chat" || where === "team";
      for (const door of DOORS) {
        const summary = door.label === "detail" && reachesTeam;
        const answer = await call(runner, transport, spaceId, door);
        expect([transport, where, door.label, answer.status]).toEqual([
          transport,
          where,
          door.label,
          summary ? 200 : 404,
        ]);
        expect(answer.text).not.toContain(MARKER);
        if (summary) {
          expect(answer.body).not.toHaveProperty("prompt");
          expect(answer.body).not.toHaveProperty("manifest");
          expect(answer.body).toHaveProperty("input");
          // Placed in the team only: the summary says so from the personal space, and no more.
          if (where === "team") expect(answer.body).not.toHaveProperty("availability");
          else expect(answer.body).toMatchObject({ active: false, availability: null });
        }
      }
    }
  });

  it("forks nothing, even into a space where it may write", async () => {
    const personal = await personalOf(runner);
    const fork = { method: "POST", path: `/api/packages/${AGENT}/fork`, operation: "forkPackage" };
    for (const transport of ["session", "mcp", "chat"] as const) {
      const answer = await call(runner, transport, personal, fork as Door, { name: "copy" });
      expect([transport, answer.status]).toEqual([transport, 404]);
    }
  });
});

describe("a package homed in a stranger's personal space", () => {
  it("stays a 404 to an organization owner on every content door", async () => {
    const STRANGER = `${SCOPE}/hidden`;
    const home = await seedUnreachableSpace(owner.orgId);
    await seedAgent({
      id: STRANGER,
      orgId: owner.orgId,
      homeSpaceId: home,
      draftManifest: { name: STRANGER, version: "1.0.0", type: "agent", description: "Mine" },
      draftContent: `Private. ${MARKER}`,
    });
    await seedPublishedVersion(STRANGER, "1.0.0");
    const hidden = (door: Door): Door => ({
      ...door,
      path: door.path.replace(AGENT, STRANGER),
      pathParams: { ...door.pathParams, name: "hidden" },
    });
    for (const transport of ["session", "mcp"] as const) {
      for (const door of DOORS.map(hidden)) {
        const answer = await call(owner, transport, owner.defaultSpaceId, door);
        expect([transport, door.label, answer.status]).toEqual([transport, door.label, 404]);
        expect(answer.text).not.toContain(MARKER);
      }
    }
  });
});

describe("a caller whose roles differ between the spaces placing the agent", () => {
  const SECRET = "LOCKED-SECRET-2689";
  /** Runs it in the team, views it in Y: reads its content through Y. */
  let mixed: TestContext;
  let other: string;

  beforeEach(async () => {
    other = (await seedSpace({ orgId: owner.orgId, name: "Y", visibility: "closed" })).id;
    mixed = await memberContext(owner, "member");
    await seedSpaceMember({ spaceId: team, userId: mixed.user.id, presetRole: "runner" });
    await seedSpaceMember({ spaceId: other, userId: mixed.user.id, presetRole: "viewer" });
    await seedSpacePackage(other, AGENT);
    await seedSpacePackage(team, AGENT, {
      inputSettings: { values: { api_key: SECRET, topic: "weekly" }, locked: ["api_key"] },
    });
  });

  const detail = async (member: TestContext, spaceId: string) => {
    const res = await app.request(`/api/packages/agents/${AGENT}`, {
      headers: authHeaders(member, { "X-Space-Id": spaceId }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    return { text, body: JSON.parse(text) as Record<string, unknown> };
  };

  it("reads the content but not the locked values of a space where it only runs the agent", async () => {
    const { text, body } = await detail(mixed, team);
    expect(text).toContain(MARKER);
    expect(text).not.toContain(SECRET);
    expect(body.input).toMatchObject({
      values: { topic: "weekly" },
      locked_fields: ["api_key"],
      in_force: { values: { topic: "weekly" } },
    });
    // A reader of the team sees them.
    expect((await detail(viewer, team)).text).toContain(SECRET);
  });

  it("answers availability per space: omitted without the read there, null where not placed", async () => {
    const inTeam = (await detail(mixed, team)).body;
    expect(inTeam.active).toBe(true);
    expect(inTeam).not.toHaveProperty("availability");
    expect((await detail(mixed, other)).body.availability).toEqual(
      expect.objectContaining({ state: "active" }),
    );
    const personal = (await detail(mixed, await personalOf(mixed))).body;
    expect(personal).toMatchObject({ active: false, availability: null });
  });

  it("serves no input values from a space where the agent is not placed", async () => {
    const ORG_SECRET = "ORG-LOCKED-SECRET-2689";
    await db.insert(orgPackageSettings).values({
      orgId: owner.orgId,
      packageId: AGENT,
      inputValues: { api_key: ORG_SECRET, topic: "org" },
    });
    const empty = {
      values: {},
      locked_fields: [],
      organization: { values: {} },
      in_force: { values: {}, sources: {} },
    };
    // The runner launches only in the team, which locks `api_key`: the organization's value of it
    // must not surface through a space that places nothing.
    for (const member of [runner, viewer]) {
      const { text, body } = await detail(member, await personalOf(member));
      expect(body.availability).toBeNull();
      expect(body.input).toMatchObject(empty);
      expect(text).not.toContain(ORG_SECRET);
    }
  });
});
