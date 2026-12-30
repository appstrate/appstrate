// SPDX-License-Identifier: Apache-2.0

/** What every read of an agent says of the message its manifest declares: `message`, beside `input`. */

import { beforeEach, describe, expect, it } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import { mcpAuthHeaders, mcpRpc } from "../../helpers/mcp.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import {
  seedAgent,
  seedPackage,
  seedPublishedVersion,
  seedSpacePackage,
} from "../../helpers/seed.ts";

const app = getTestApp();
await registerTestPlatformApp();
const ID = "@msgorg/writer";
const SKILL = "@msgorg/tone";

const manifest = (message?: unknown) => ({
  name: ID,
  version: "1.0.0",
  type: "agent",
  schema_version: "0.3",
  display_name: "Writer",
  description: "Writes.",
  author: "tester",
  ...(message !== undefined && { _meta: { "dev.appstrate/interaction": { message } } }),
});

interface Row {
  id?: string;
  packageId?: string;
  message?: unknown;
}

describe("the message an agent takes, on its reads", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "msgorg" });
  });

  async function seedWriter(draft: unknown, published: unknown) {
    await seedAgent({
      id: ID,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest: manifest(draft),
      draftContent: "Write.",
    });
    await seedSpacePackage(ctx.defaultSpaceId, ID);
    await seedPublishedVersion(ID, "1.0.0", { manifest: manifest(published) });
  }

  async function get<T>(path: string): Promise<T> {
    const res = await app.request(path, { headers: authHeaders(ctx) });
    expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
    return (await res.json()) as T;
  }
  async function tool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const { envelope } = await mcpRpc(app)(mcpAuthHeaders(ctx), {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const [content] = envelope.result!.content as { text: string }[];
    expect(envelope.result!.isError, content!.text).toBeFalsy();
    return JSON.parse(content!.text) as T;
  }
  const library = async (path: string) =>
    (await get<{ packages: Record<string, Row[]> }>(path)).packages;
  const said = (rows: Row[] | undefined) => {
    const row = rows?.find(({ id, packageId }) => (id ?? packageId) === ID);
    expect(row).toHaveProperty("message");
    return row!.message;
  };

  /** What each read says, of the definition its author saved or of the one a launch runs. */
  const readAll = async () => ({
    saved: [
      said((await get<{ data: Row[] }>("/api/agents")).data),
      said((await get<{ data: Row[] }>(`/api/orgs/${ctx.orgId}/agents`)).data),
      said((await library("/api/library")).agent),
      said((await library(`/api/spaces/${ctx.defaultSpaceId}/library`)).agent),
      said((await tool<{ agents: { items: Row[] } }>("search", { kinds: ["agent"] })).agents.items),
      said([await get<Row>(`/api/packages/agents/${ID}`)]),
    ],
    launched: [
      said([await get<Row>(`/api/packages/agents/${ID}?version=latest`)]),
      said([await tool<Row>("describe", { kind: "agent", id: ID })]),
      said((await get<{ agents: { data: Row[] } }>("/api/me/context")).agents.data),
    ],
  });

  it.each([
    [{ required: true }, { required: true, attachments: false }, { attachments: true }],
    [undefined, null, { attachments: true }],
  ])("saved as %j it reads %j, and what a launch runs apart", async (saved, read, published) => {
    await seedWriter(saved, published);
    expect(await readAll()).toEqual({
      saved: Array(6).fill(read),
      launched: Array(3).fill({ required: false, attachments: true }),
    });
  });

  it("is null for a package that is no agent", async () => {
    await seedPackage({
      id: SKILL,
      type: "skill",
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      draftManifest: { ...manifest({ required: true }), name: SKILL, type: "skill" },
    });
    await seedSpacePackage(ctx.defaultSpaceId, SKILL);
    const { skill } = await library("/api/library");
    expect(skill).toMatchObject([{ id: SKILL, message: null }]);
  });
});
