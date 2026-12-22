// SPDX-License-Identifier: Apache-2.0

/**
 * A pinned skill injected by a real caller-context build — listed and read
 * over a real MCP connection without claim — is readable through the real
 * `resources/read` with the bearer minted from that build's claim, no
 * hand-built claim. A turn without discovery holds no `skills:*`, so only the
 * claim can open the read.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { getTestApp } from "../../../apps/api/test/helpers/app.ts";
import { truncateAll } from "../../../apps/api/test/helpers/db.ts";
import {
  addOrgMember,
  authHeaders,
  createTestContext,
  createTestUser,
  type TestContext,
} from "../../../apps/api/test/helpers/auth.ts";
import {
  seedPackage,
  seedSpacePackage,
  seedPublishedVersion,
  seedSpaceMember,
  seedSpaceRole,
} from "../../../apps/api/test/helpers/seed.ts";
import { mcpRpc } from "../../../apps/api/test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../apps/api/test/helpers/platform-app.ts";
import { buildPlatformMcpTools, connectPlatformMcp } from "../src/pi-chat/mcp-tools.ts";
import { openTurnLargeResults } from "../src/pi-chat/large-results.ts";
import type { ExtensionAPI } from "@appstrate/runner-pi";
import { MODERN_PROTOCOL_VERSION } from "@appstrate/mcp-transport/testing";
import { db } from "@appstrate/db/client";
import { chatSessionSpaces } from "@appstrate/db/schema";
import { readSpaceDetails, formatSpaceDetails } from "../src/space-details.ts";
import { withCallerClient } from "../src/platform-mcp.ts";
import { platformMcpUrl } from "../src/platform-mcp.ts";
import { readCallerContext } from "../src/prompt.ts";
import { turnCapabilities } from "../src/capabilities.ts";
import { turnPermissions } from "../src/turn-permissions.ts";
import { mintMcpLoopbackToken } from "@appstrate/runner-pi/loopback-token";
import { createHash } from "node:crypto";
import { unzipArtifact } from "@appstrate/core/zip";
import { reachableSpace } from "./reachable-space.ts";
import { inertTurnSpaces } from "./turn-spaces.ts";
import { TURN, requestOf } from "./turn-fixture.ts";

const app = getTestApp();
await registerTestPlatformApp();
const rpc = mcpRpc(app);

const SKILL_ID = "@injectedread/tone";
const skillMd = (body: string) => `---\nname: tone\ndescription: "Tone."\n---\n\n${body}`;

let owner: TestContext;

beforeEach(async () => {
  await truncateAll();
  owner = await createTestContext({ orgSlug: "injectedread" });
  const created = await app.request("/api/packages/skills", {
    method: "POST",
    headers: { ...authHeaders(owner), "Content-Type": "application/json" },
    body: JSON.stringify({
      manifest: { name: SKILL_ID, version: "0.1.0", type: "skill", schema_version: "0.1" },
      content: skillMd("Draft body."),
    }),
  });
  expect(created.status).toBe(201);
});

/** A turn without discovery by `user`: the real block, then its bearer. */
async function discoveryOffTurn(
  user: { id: string; email: string; name: string },
  granted: string[],
  orgRole: "owner" | "guest",
) {
  const permissions = turnPermissions(granted, { skillDiscovery: false });
  /** What each connect of the chat's client negotiated with the real endpoint. */
  const protocols: unknown[] = [];
  const render = await readCallerContext(
    { get: (key: string) => ({ orgRole })[key as "orgRole"] } as never,
    {
      restricted: false,
      conversation: { id: "chs_1", url: "https://app.example.com/chat/chs_1" },
      detailSpaces: [],
      spaces: [
        reachableSpace({
          id: owner.defaultSpaceId,
          name: "Default",
          role: orgRole,
          permissions: [...new Set([...granted, "chat:read"])],
        }),
      ],
      user,
      capabilities: turnCapabilities((p) => permissions.includes(p), []),
      permissions,
      skills: { skillDiscovery: false, pinnedSkills: [SKILL_ID] },
      cited: [],
      // The caller's own permissions, no claim: what `chat-stream.ts` opens.
      drafts: true,
      openCaller: async () => {
        const client = await connectPlatformMcp({
          url: platformMcpUrl("http://localhost", owner.orgId),
          headers: {
            Authorization: `Bearer ${mintMcpLoopbackToken({
              userId: user.id,
              email: user.email,
              name: user.name,
              orgId: owner.orgId,
              orgRole,
              permissions: granted,
            })}`,
            "x-org-id": owner.orgId,
          },
          fetch: ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
            app.request(requestOf(input, init))) as typeof fetch,
        });
        protocols.push(client.getProtocol());
        return client;
      },
    },
  );
  const block = render(200_000);
  const token = mintMcpLoopbackToken({
    userId: user.id,
    email: user.email,
    name: user.name,
    orgId: owner.orgId,
    orgRole,
    permissions,
    injectedSkills: block.injected,
  });
  // The chat reaches the platform on the organization's endpoint, never a space URL.
  const bearer: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "X-Org-Id": owner.orgId,
  };
  // Control: the same turn's bearer without the claim, which the read must refuse.
  const unclaimed = {
    ...bearer,
    Authorization: `Bearer ${mintMcpLoopbackToken({
      userId: user.id,
      email: user.email,
      name: user.name,
      orgId: owner.orgId,
      orgRole,
      permissions,
    })}`,
  };
  return { block, permissions, bearer, unclaimed, protocols };
}

/** The `skill://` URI of the injected `SKILL.md`, read off its `<skill>` tag. */
function injectedUri(text: string): string {
  const uri = /<skill id="[^"]+" uri="([^"]+)"/.exec(text)?.[1];
  if (!uri) throw new Error(`no injected skill: ${text}`);
  return uri;
}

async function readResource(headers: Record<string, string>, uri: string) {
  const { envelope } = await rpc(headers, {
    jsonrpc: "2.0",
    id: 1,
    method: "resources/read",
    params: { uri },
  });
  const contents = envelope.result?.contents as Array<{ text: string }> | undefined;
  return { text: contents?.[0]?.text, error: envelope.error };
}

describe("a pinned skill injected in a turn without discovery, read back through `resources/read`", () => {
  it("serves the author's injected draft, then 409s once the draft is edited", async () => {
    const { block, permissions, bearer, unclaimed, protocols } = await discoveryOffTurn(
      owner.user,
      ["chat:read", "chat:write", "mcp:read", "mcp:invoke", "skills:read", "skills:write"],
      "owner",
    );
    expect(protocols).toEqual([{ era: "modern", version: MODERN_PROTOCOL_VERSION }]);
    expect(permissions.some((p) => p.startsWith("skills:"))).toBe(false);
    const uri = `skill://${owner.defaultSpaceId}/injectedread/tone@draft/tone/SKILL.md`;
    expect(injectedUri(block.text)).toBe(uri);
    expect(block.text).toContain(`<skill id="${SKILL_ID}" uri="${uri}" definition="draft">`);
    const served = block.injected.skills[SKILL_ID];
    expect(served?.spaceId).toBe(owner.defaultSpaceId);
    expect(served?.definition).toBe("draft");

    expect((await readResource(unclaimed, uri)).error).toBeDefined();
    const read = await readResource(bearer, uri);
    expect(read.error).toBeUndefined();
    // The injected SKILL.md is the very text `resources/read` serves.
    expect(block.text).toContain(`definition="draft">\n${read.text!.trim()}\n</skill>`);

    const edited = await app.request(`/api/packages/skills/${SKILL_ID}`, {
      method: "PATCH",
      headers: {
        ...authHeaders(owner),
        "Content-Type": "application/json",
        "If-Match": `"${served?.definition === "draft" ? served.lockVersion : -1}"`,
      },
      body: JSON.stringify({ content: skillMd("Edited body.") }),
    });
    expect(edited.status).toBe(200);
    expect((await readResource(bearer, uri)).error).toMatchObject({
      code: -32600,
      data: { code: "injected_draft_changed" },
    });
  });

  it("serves a reader the published version injected", async () => {
    await seedPublishedVersion(SKILL_ID, "1.3.0", { content: skillMd("Published body.") });
    // A guest reading skills through a custom role: `getSkill` serves them the published version.
    const granted = ["chat:read", "chat:write", "mcp:read", "mcp:invoke", "skills:read"];
    const user = await createTestUser();
    await addOrgMember(owner.orgId, user.id, "guest");
    const role = await seedSpaceRole({ orgId: owner.orgId, permissions: granted });
    await seedSpaceMember({
      spaceId: owner.defaultSpaceId,
      userId: user.id,
      presetRole: null,
      customRoleId: role.id,
    });
    const reader = { id: user.id, email: user.email, name: user.name };
    const { block, bearer, unclaimed } = await discoveryOffTurn(reader, granted, "guest");
    const uri = `skill://${owner.defaultSpaceId}/injectedread/tone/tone/SKILL.md`;
    expect(block.text).toContain(`<skill id="${SKILL_ID}" uri="${uri}" version="1.3.0">`);
    expect(block.injected.skills[SKILL_ID]).toEqual({
      definition: "published",
      version: "1.3.0",
      spaceId: owner.defaultSpaceId,
    });

    // A turn that may not search skills is not sent to `search` for one.
    const refused = JSON.stringify((await readResource(unclaimed, uri)).error);
    expect(refused).toContain(`No skill file readable at ${uri}`);
    expect(refused).not.toContain("`search`");
    const read = await readResource(bearer, uri);
    expect(read.text).toContain("Published body.");
    expect(block.text).toContain(`version="1.3.0">\n${read.text!.trim()}\n</skill>`);
  });
});

describe("one skill, the same bytes for the chat, an MCP client and `code sync`", () => {
  it("injects, serves over `resources/read` and archives for `code sync` identical files", async () => {
    await seedPublishedVersion(SKILL_ID, "1.3.0", { content: skillMd("Published body.") });
    const granted = ["chat:read", "chat:write", "mcp:read", "mcp:invoke", "skills:read"];
    const user = await createTestUser();
    await addOrgMember(owner.orgId, user.id, "guest");
    const role = await seedSpaceRole({ orgId: owner.orgId, permissions: granted });
    await seedSpaceMember({
      spaceId: owner.defaultSpaceId,
      userId: user.id,
      presetRole: null,
      customRoleId: role.id,
    });
    const headers = authHeaders({ ...owner, cookie: user.cookie });
    const reader = { id: user.id, email: user.email, name: user.name };
    const { block, bearer } = await discoveryOffTurn(reader, granted, "guest");
    const uri = injectedUri(block.text);

    // An MCP client: the entry, then every file it lists.
    const { envelope } = await rpc(bearer, {
      jsonrpc: "2.0",
      id: 1,
      method: "skills/get",
      params: { uri },
    });
    const entry = envelope.result?.skill as {
      resources: Array<{ uri: string; digest: string; size: number }>;
    };
    const base = uri.slice(0, -"SKILL.md".length);
    const served: Record<string, string> = {};
    for (const resource of entry.resources) {
      const read = await readResource(bearer, resource.uri);
      expect(read.error).toBeUndefined();
      served[resource.uri.slice(base.length)] = read.text!;
    }

    // `code sync`: the archive it checks against the entry's digests and writes as is.
    const archive = await app.request(
      `/api/packages/skills/served/archive?uri=${encodeURIComponent(uri)}`,
      {
        headers: { ...headers, "X-Space-Id": owner.defaultSpaceId },
      },
    );
    expect(archive.status).toBe(200);
    const files = unzipArtifact(new Uint8Array(await archive.arrayBuffer()));
    const decoder = new TextDecoder();
    expect(Object.keys(files).sort()).toEqual(Object.keys(served).sort());
    for (const resource of entry.resources) {
      const bytes = files[resource.uri.slice(base.length)]!;
      expect(bytes.byteLength).toBe(resource.size);
      expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(resource.digest);
      expect(decoder.decode(bytes)).toBe(served[resource.uri.slice(base.length)]!);
    }

    // The chat: the injected SKILL.md is that same text.
    expect(served["SKILL.md"]).toContain("Published body.");
    expect(block.text).toContain(`version="1.3.0">\n${served["SKILL.md"]!.trim()}\n</skill>`);
  });
});

describe("`read_resource` in a discovery turn, over the turn's own bearer", () => {
  type Tool = {
    name: string;
    execute: (id: string, params: unknown) => Promise<{ content: Array<{ text: string }> }>;
  };

  /** The Pi tools of a discovery turn by the owner, its bearer minted from the turn's set. */
  async function discoveryTurn(writesSkills: boolean) {
    const permissions = turnPermissions(
      [
        "chat:read",
        "chat:write",
        "mcp:read",
        "mcp:invoke",
        "skills:read",
        ...(writesSkills ? ["skills:write"] : []),
      ],
      { skillDiscovery: true },
    );
    const turn = await buildPlatformMcpTools({
      largeResults: openTurnLargeResults({ orgId: "org_test", userId: "user_test" }),
      url: platformMcpUrl("http://localhost", owner.orgId),
      headers: {
        Authorization: `Bearer ${mintMcpLoopbackToken({
          userId: owner.user.id,
          email: owner.user.email,
          name: owner.user.name,
          orgId: owner.orgId,
          orgRole: "owner",
          permissions,
        })}`,
        "x-org-id": owner.orgId,
      },
      // The skills live in the default space: the turn's, which a `skill://` read names.
      organization: inertTurnSpaces([
        { id: owner.defaultSpaceId, name: "Default", role: "admin", permissions: [] },
      ]),
      fileDelivery: { image: false, pdf: false },
      signal: new AbortController().signal,
      turnBudget: { deadlineAt: Date.now() + 60_000, stepCount: () => 0, turn: TURN },
      fetch: ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        app.request(requestOf(input, init))) as typeof fetch,
    });
    const tools: Tool[] = [];
    const pi = { registerTool: (tool: Tool) => tools.push(tool) } as unknown as ExtensionAPI;
    for (const factory of turn.extensionFactories) factory(pi);
    const call = async (name: string, params: unknown) =>
      (await tools.find((t) => t.name === name)!.execute("call", params)).content[0]!.text;
    return { turn, tools, call };
  }

  it("reads the published skill at its URI", async () => {
    await seedPublishedVersion(SKILL_ID, "1.3.0", { content: skillMd("Published body.") });
    const { turn, tools, call } = await discoveryTurn(true);
    try {
      expect(tools.map((t) => t.name)).toContain("read_resource");
      const uri = `skill://${owner.defaultSpaceId}/injectedread/tone/tone/SKILL.md`;
      expect(await call("read_resource", { uri })).toContain("Published body.");
    } finally {
      await turn.close();
    }
  });

  it("reads a draft only for a turn that may read it", async () => {
    const draftUri = `skill://${owner.defaultSpaceId}/injectedread/tone@draft/tone/SKILL.md`;
    const writer = await discoveryTurn(true);
    try {
      expect(await writer.call("read_resource", { uri: draftUri })).toContain("Draft body.");
    } finally {
      await writer.turn.close();
    }
    // A reader: the turn holds no `skills:write`, so it cannot read the draft.
    const reading = await discoveryTurn(false);
    try {
      const refused = await reading.call("read_resource", { uri: draftUri }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(String(refused)).toContain(`No skill file readable at ${draftUri}`);
      expect(String(refused)).toContain('`search` with `kinds: ["skill"]`');
    } finally {
      await reading.turn.close();
    }
  });
});

describe("what a space holds, read with `get_me` over the caller's own connection", () => {
  it("parses a seeded agent into a rendered entry and records no space on any conversation", async () => {
    const agentId = "@injectedread/digest";
    await seedPackage({
      id: agentId,
      orgId: owner.orgId,
      createdBy: owner.user.id,
      draftManifest: {
        name: agentId,
        version: "1.0.0",
        type: "agent",
        display_name: "Digest",
        description: "Daily digest.",
      },
    });
    await seedPublishedVersion(agentId, "1.0.0");
    await seedSpacePackage(owner.defaultSpaceId, agentId, { enabled: true });
    const granted = ["chat:read", "chat:write", "mcp:read", "mcp:invoke", "agents:run"];
    const space = {
      id: owner.defaultSpaceId,
      name: "Default",
      integrations: false,
      agents: true,
    };
    const details = await withCallerClient(
      () =>
        connectPlatformMcp({
          url: platformMcpUrl("http://localhost", owner.orgId),
          headers: {
            Authorization: `Bearer ${mintMcpLoopbackToken({
              userId: owner.user.id,
              email: owner.user.email,
              name: owner.user.name,
              orgId: owner.orgId,
              orgRole: "owner",
              permissions: granted,
            })}`,
            "x-org-id": owner.orgId,
          },
          fetch: ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
            app.request(requestOf(input, init))) as typeof fetch,
        }),
      (client, signal) => readSpaceDetails(client, signal, [space]),
    );
    expect(details).toHaveLength(1);
    expect(details[0]!.agents?.map((agent) => agent.id)).toEqual([agentId]);
    const { text, shown } = formatSpaceDetails(details, 0);
    expect(shown).toEqual([owner.defaultSpaceId]);
    expect(text).toContain(`- \`${agentId}\``);
    // Reading over the caller's connection carries no session: it records nothing.
    expect(await db.select().from(chatSessionSpaces)).toEqual([]);
  });
});
