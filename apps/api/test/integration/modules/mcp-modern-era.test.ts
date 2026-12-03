// SPDX-License-Identifier: Apache-2.0

/**
 * The platform MCP endpoint speaks MCP 2026-07-28 (#2176): a client such as
 * Claude Code asks for skills only on a modern connection whose capabilities
 * declare the Skills extension, and falls back to `initialize` — never asking
 * for them — when `server/discover` is refused. The same endpoint keeps
 * answering 2025 clients.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { packageDistTags } from "@appstrate/db/schema";
import { zipArtifact } from "@appstrate/core/zip";
import { computeIntegrity } from "@appstrate/core/integrity";
import * as storage from "@appstrate/db/storage";
import { createMcpHttpClient } from "@appstrate/mcp-transport";
import {
  forgetProtocolEras,
  handlerFetch,
  MODERN_PROTOCOL_VERSION,
} from "@appstrate/mcp-transport/testing";
import { SKILL_DEFINITION_META_KEY } from "@appstrate/core/skill-uri";
import { getEnv } from "@appstrate/env";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  addOrgMember,
  createTestContext,
  createTestUser,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedPackage,
  seedPackageVersion,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { inSpace, mcpModernRpc, mcpPath, mcpRpc } from "../../helpers/mcp.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import {
  AGENT_PACKAGES_BUCKET,
  versionZipKey,
} from "../../../src/services/package-storage-keys.ts";

const app = getTestApp();
await registerTestPlatformApp();
const modern = mcpModernRpc(app);
const legacy = mcpRpc(app);

const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
const SKILL = "@modernera/tone";
const encode = (text: string) => new TextEncoder().encode(text);
const SKILL_MD = "---\nname: tone\ndescription: Sets the tone.\n---\nBody\n";

interface Entry {
  uri: string;
  resources: Array<{ uri: string }>;
}

let owner: TestContext;
let team: { id: string };

/** A published skill homed and active in `spaceId`. */
async function seedPublishedSkill(id: string, spaceId: string): Promise<void> {
  await seedPackage({
    id,
    orgId: owner.orgId,
    type: "skill",
    homeSpaceId: spaceId,
    draftManifest: { name: id, version: "0.0.0", type: "skill" },
    draftContent: SKILL_MD,
  });
  await seedSpacePackage(spaceId, id);
  const manifest = { name: id, version: "1.0.0", type: "skill" };
  const zip = zipArtifact({
    "manifest.json": encode(JSON.stringify(manifest)),
    "SKILL.md": encode(SKILL_MD),
  });
  await storage.uploadFile(AGENT_PACKAGES_BUCKET, versionZipKey(id, "1.0.0"), zip);
  const row = await seedPackageVersion({
    packageId: id,
    version: "1.0.0",
    manifest,
    integrity: computeIntegrity(zip),
    artifactSize: zip.byteLength,
  });
  await db.insert(packageDistTags).values({ packageId: id, tag: "latest", versionId: row.id });
}

const ownerHeaders = () => ({ Cookie: owner.cookie, "X-Org-Id": owner.orgId });
const skillUri = () => `skill://${owner.defaultSpaceId}/modernera/tone/tone/SKILL.md`;
const toolNames = (result: Record<string, unknown> | undefined) =>
  (result?.tools as Array<{ name: string }>).map((tool) => tool.name);

/** A member of the organization holding the `viewer` preset in the default space. */
async function viewerHeaders(): Promise<Record<string, string>> {
  const member = await createTestUser();
  await addOrgMember(owner.orgId, member.id, "member");
  await seedSpaceMember({ spaceId: owner.defaultSpaceId, userId: member.id, presetRole: "viewer" });
  return { Cookie: member.cookie, "X-Org-Id": owner.orgId };
}

beforeEach(async () => {
  await truncateAll();
  forgetProtocolEras();
  owner = await createTestContext({ orgSlug: "modernera" });
  team = await seedSpace({ orgId: owner.orgId, name: "Team" });
  await seedPublishedSkill(SKILL, owner.defaultSpaceId);
});

describe("MCP 2026-07-28 on /api/mcp/o/:org", () => {
  it("serves Claude Code's sequence: discover, skills, the skill file, tools", async () => {
    const discover = await modern(ownerHeaders(), "server/discover");
    expect(discover.status).toBe(200);
    const discovered = discover.envelope.result as Record<string, any>;
    expect(discovered.supportedVersions).toContain(MODERN_PROTOCOL_VERSION);
    expect(discovered.capabilities.extensions[SKILLS_EXTENSION]).toEqual({});
    expect(discovered.instructions).toEqual(expect.any(String));
    expect(discovered.instructions.length).toBeGreaterThan(0);
    expect(discovered._meta["io.modelcontextprotocol/serverInfo"].name).toBe("appstrate");

    const list = (await modern(ownerHeaders(), "skills/list")).envelope.result!;
    expect(list).toMatchObject({ ttlMs: 0, cacheScope: "private", resultType: "complete" });
    const entry = (list.skills as Entry[]).find((e) => e.uri === skillUri());
    expect(entry).toBeDefined();

    const get = (await modern(ownerHeaders(), "skills/get", { uri: skillUri() })).envelope.result!;
    expect(get).toMatchObject({ skill: { uri: skillUri() }, cacheScope: "private" });

    const read = (await modern(ownerHeaders(), "resources/read", { uri: skillUri() })).envelope;
    expect((read.result?.contents as Array<{ text: string }>)[0]!.text).toContain(
      "description: Sets the tone.",
    );

    const tools = (await modern(ownerHeaders(), "tools/list")).envelope.result!;
    expect(tools.cacheScope).toBe("private");
    expect(toolNames(tools)).toEqual(expect.arrayContaining(["get_me", "invoke_operation"]));

    const me = (await modern(ownerHeaders(), "tools/call", { name: "get_me", arguments: {} }))
      .envelope.result as { isError?: boolean; structuredContent: Record<string, unknown> };
    expect(me.isError).toBeFalsy();
    expect(JSON.stringify(me.structuredContent)).toContain(owner.orgId);
  });

  it("negotiates the modern era with Appstrate's own client and lists the skill", async () => {
    const client = await createMcpHttpClient(`http://localhost${mcpPath(ownerHeaders())}`, {
      extraHeaders: ownerHeaders(),
      fetch: handlerFetch(async (request) => app.request(request)),
    });
    try {
      expect(client.getProtocol()).toEqual({ era: "modern", version: MODERN_PROTOCOL_VERSION });
      const { skills } = await client.listSkills();
      expect(skills.map((s) => s.uri)).toContain(skillUri());
    } finally {
      await client.close();
    }
  });

  it("still answers a 2025 client: initialize, then skills/list", async () => {
    const init = await legacy(ownerHeaders(), {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "legacy", version: "1" },
      },
    });
    const result = init.envelope.result as Record<string, any>;
    expect(result.protocolVersion).toBe("2025-11-25");
    expect(result.capabilities.extensions[SKILLS_EXTENSION]).toEqual({});
    const list = await legacy(ownerHeaders(), {
      jsonrpc: "2.0",
      id: 2,
      method: "skills/list",
      params: {},
    });
    expect((list.envelope.result?.skills as Entry[]).map((e) => e.uri)).toContain(skillUri());
    expect(list.envelope.result?.cacheScope).toBeUndefined();
  });

  it("lists an author's draft at its @draft URI under dev.appstrate/definition", async () => {
    const draftUri = `skill://${owner.defaultSpaceId}/modernera/tone@draft/tone/SKILL.md`;
    const listed = await modern(ownerHeaders(), "skills/list", {
      _meta: { [SKILL_DEFINITION_META_KEY]: "draft" },
    });
    expect(listed.envelope.result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
    expect((listed.envelope.result!.skills as Entry[]).map((e) => e.uri)).toContain(draftUri);
    const published = (await modern(ownerHeaders(), "skills/list")).envelope.result!;
    expect((published.skills as Entry[]).map((e) => e.uri)).not.toContain(draftUri);
  });

  it("accepts a request over the SDK's 4 MB default, up to API_BODY_LIMIT_BYTES", async () => {
    const size = 4 * 1024 * 1024 + 1024;
    expect(getEnv().API_BODY_LIMIT_BYTES).toBeGreaterThan(size);
    const res = await modern(ownerHeaders(), "tools/list", { pad: "x".repeat(size) });
    expect(res.status).toBe(200);
    expect(toolNames(res.envelope.result)).toContain("get_me");
  });

  it("serves a space-pinned URL", async () => {
    const pinned = inSpace(ownerHeaders(), owner.defaultSpaceId);
    const discover = await modern(pinned, "server/discover");
    expect(discover.status).toBe(200);
    expect(discover.envelope.result?.supportedVersions).toContain(MODERN_PROTOCOL_VERSION);
    const list = (await modern(pinned, "skills/list")).envelope.result!;
    expect((list.skills as Entry[]).map((e) => e.uri)).toEqual([skillUri()]);
  });

  it("declares to a viewer of the pinned space only the tools its role grants", async () => {
    const headers = inSpace(await viewerHeaders(), owner.defaultSpaceId);
    const tools = toolNames((await modern(headers, "tools/list")).envelope.result);
    expect(tools).toContain("search");
    expect(tools).not.toContain("invoke_operation");
    expect(tools).not.toContain("run_and_wait");
  });

  it("reaches the space a tool call names on the organization's endpoint", async () => {
    const teamSkill = "@modernera/team";
    await seedPublishedSkill(teamSkill, team.id);
    const teamUri = `skill://${team.id}/modernera/team/tone/SKILL.md`;
    const read = async (spaceId: string) =>
      (
        await modern(ownerHeaders(), "tools/call", {
          name: "read",
          arguments: { uri: teamUri, space_id: spaceId },
        })
      ).envelope.result as { isError: boolean; content: Array<{ text?: string }> };
    expect((await read(team.id)).isError).toBe(false);
    const elsewhere = await read(owner.defaultSpaceId);
    expect(elsewhere.isError).toBe(true);
    expect(JSON.parse(elsewhere.content[0]!.text!).code).toBe("space_mismatch");
  });

  it("answers a modern request without a credential with 401 and a challenge", async () => {
    const orgId = "00000000-0000-0000-0000-0000000000ad";
    const res = await modern({ "X-Org-Id": orgId }, "server/discover");
    expect(res.status).toBe(401);
    expect(res.response.headers.get("WWW-Authenticate")).toContain(
      `oauth-protected-resource/api/mcp/o/${orgId}`,
    );
  });
});
