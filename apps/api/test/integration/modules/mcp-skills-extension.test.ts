// SPDX-License-Identifier: Apache-2.0

/**
 * The MCP Skills extension (SEP-2640) through the real `/api/mcp/o/:org`
 * endpoint: `skills/list`, `skills/get` and `resources/read` on `skill://`,
 * read with the caller's permissions in each skill's space, and a skill the
 * chat turn injected read from the turn bearer's claim alone.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { packageDistTags, packages } from "@appstrate/db/schema";
import { unzipArtifact, zipArtifact } from "@appstrate/core/zip";
import {
  SKILL_ARCHIVE_MAX_SKILLS,
  SKILL_DEFINITION_META_KEY,
  SKILL_LOCK_VERSION_META_KEY,
} from "@appstrate/core/skill-uri";
import { parseSkillUri } from "@appstrate/core/skill-address";
import { computeIntegrity } from "@appstrate/core/integrity";
import * as storage from "@appstrate/db/storage";
import { getTestApp } from "../../helpers/app.ts";
import { countTestSelects, db, truncateAll } from "../../helpers/db.ts";
import {
  addOrgMember,
  createTestContext,
  createTestUser,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedPackage,
  seedPackageVersion,
  seedPublishedVersion,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
  seedSpaceRole,
  seedSystemSkill,
} from "../../helpers/seed.ts";
import { mcpRpc, type JsonRpcEnvelope, inSpace } from "../../helpers/mcp.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import {
  AGENT_PACKAGES_BUCKET,
  versionZipKey,
} from "../../../src/services/package-storage-keys.ts";
import {
  PACKAGE_ITEMS_BUCKET,
  SYSTEM_STORAGE_NAMESPACE,
  packageItemKey,
} from "../../../src/services/package-items/config.ts";
// By path, as `mcp-read-skill.test.ts` does: the minting secret is process-local
// to the module instance whose auth strategy the app registered.
import { mintMcpLoopbackToken } from "@appstrate/runner-pi/loopback-token";
import type { InjectedSkills } from "@appstrate/core/chat-contract";
import { orgPermissions, presetPermissions } from "../../../src/lib/permissions.ts";

const app = getTestApp();
await registerTestPlatformApp();
const rpc = mcpRpc(app);

const TONE = "@skillsext/tone";
const TEAM = "@skillsext/team";
const encode = (text: string) => new TextEncoder().encode(text);
const sha256 = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const skillMd = (name: string) => `---\nname: ${name}\ndescription: Sets the ${name}.\n---\nBody\n`;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface Entry {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: Array<{ uri: string; digest: string; size: number }>;
  _meta?: Record<string, unknown>;
}

let owner: TestContext;
let teamB: { id: string };

/** A skill homed and active in `spaceId`, its draft distinct from its published 1.0.0. */
async function seedPublishedSkill(
  id: string,
  name: string,
  spaceId: string,
  orgId = owner.orgId,
): Promise<void> {
  await seedPackage({
    id,
    orgId,
    type: "skill",
    homeSpaceId: spaceId,
    draftManifest: { name: id, version: "0.0.0", type: "skill" },
    draftContent: skillMd(name).replace("Body", "Draft body"),
  });
  await seedSpacePackage(spaceId, id);
  const manifest = { name: id, version: "1.0.0", type: "skill" };
  const zip = zipArtifact({
    "manifest.json": encode(JSON.stringify(manifest)),
    "SKILL.md": encode(skillMd(name)),
    "references/guide.md": encode("guide"),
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

/** A skill homed and active in the owner's default space that has a draft and no published version. */
async function seedUnpublishedSkill(id: string, name: string): Promise<void> {
  await seedPackage({
    id,
    orgId: owner.orgId,
    type: "skill",
    homeSpaceId: owner.defaultSpaceId,
    draftManifest: { name: id, version: "0.0.0", type: "skill" },
    draftContent: skillMd(name),
  });
  await seedSpacePackage(owner.defaultSpaceId, id);
}

/** A guest holding exactly the given permissions in each space named, through custom roles. */
async function guest(rolesBySpace: Record<string, string[]>): Promise<Record<string, string>> {
  const user = await createTestUser();
  await addOrgMember(owner.orgId, user.id, "guest");
  for (const [spaceId, permissions] of Object.entries(rolesBySpace)) {
    const role = await seedSpaceRole({ orgId: owner.orgId, permissions });
    await seedSpaceMember({ spaceId, userId: user.id, presetRole: null, customRoleId: role.id });
  }
  return { Cookie: user.cookie, "X-Org-Id": owner.orgId };
}

async function call(
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown>,
): Promise<JsonRpcEnvelope> {
  return (await rpc(headers, { jsonrpc: "2.0", id: 1, method, params })).envelope;
}

async function listUris(headers: Record<string, string>): Promise<string[]> {
  const envelope = await call(headers, "skills/list", {});
  return ((envelope.result?.skills as Entry[] | undefined) ?? [])
    .map((entry) => entry.uri)
    .filter((uri) => uri.includes("/skillsext/"));
}

const ownerHeaders = () => ({ Cookie: owner.cookie, "X-Org-Id": owner.orgId });
const toneUri = () => `skill://${owner.defaultSpaceId}/skillsext/tone/tone/SKILL.md`;
const teamUri = () => `skill://${teamB.id}/skillsext/team/team/SKILL.md`;

beforeEach(async () => {
  await truncateAll();
  owner = await createTestContext({ orgSlug: "skillsext" });
  teamB = await seedSpace({ orgId: owner.orgId, name: "Team B" });
  await seedPublishedSkill(TONE, "tone", owner.defaultSpaceId);
  await seedPublishedSkill(TEAM, "team", teamB.id);
});

describe("skills/list and resources/read", () => {
  it("serves every listed file whole, its digest and size verifiable", async () => {
    const envelope = await call(inSpace(ownerHeaders(), owner.defaultSpaceId), "skills/list", {});
    const entry = (envelope.result?.skills as Entry[]).find((e) => e.uri === toneUri());
    expect(entry?.frontmatter).toEqual({
      name: "tone",
      description: "Sets the tone.",
      metadata: { version: "1.0.0" },
    });
    expect(entry?.resources.map((r) => r.uri.split("/tone/tone/")[1]).sort()).toEqual([
      "SKILL.md",
      "references/guide.md",
    ]);
    for (const resource of entry!.resources) {
      const read = await call(inSpace(ownerHeaders(), owner.defaultSpaceId), "resources/read", {
        uri: resource.uri,
      });
      const [content] = read.result?.contents as Array<{ text: string }>;
      expect(sha256(encode(content!.text))).toBe(resource.digest);
      expect(encode(content!.text).byteLength).toBe(resource.size);
    }
  });

  it("covers the space of a space URL only, and every space of an organization URL", async () => {
    expect(await listUris(inSpace(ownerHeaders(), owner.defaultSpaceId))).toEqual([toneUri()]);
    expect((await listUris(ownerHeaders())).sort()).toEqual([toneUri(), teamUri()].sort());
    const read = await call(ownerHeaders(), "resources/read", { uri: teamUri() });
    expect((read.result?.contents as Array<{ text: string }>)[0]!.text).toBe(
      skillMd("team").replace("\n---\nBody", "\nmetadata:\n  version: 1.0.0\n---\nBody"),
    );
    const pinned = await call(inSpace(ownerHeaders(), owner.defaultSpaceId), "resources/read", {
      uri: teamUri(),
    });
    expect(pinned.error?.code).toBe(-32602);
  });

  it("reads each space of an org-wide connection with the permissions held there", async () => {
    const headers = await guest({
      [owner.defaultSpaceId]: ["mcp:read", "skills:read"],
      [teamB.id]: ["mcp:read"],
    });
    expect(await listUris(headers)).toEqual([toneUri()]);
    expect((await call(headers, "resources/read", { uri: teamUri() })).error?.code).toBe(-32602);
    expect((await call(headers, "skills/get", { uri: teamUri() })).error?.code).toBe(-32602);
  });

  it("lists a skill active in several spaces once, at the first space where it is readable", async () => {
    await seedSpacePackage(teamB.id, TONE);
    const toneInB = toneUri().replace(owner.defaultSpaceId, teamB.id);
    expect((await listUris(ownerHeaders())).sort()).toEqual([toneUri(), teamUri()].sort());
    const readsB = await guest({
      [owner.defaultSpaceId]: ["mcp:read"],
      [teamB.id]: ["mcp:read", "skills:read"],
    });
    // Its `skills:read` in B, where the skill is placed, reads it whatever space the URI names
    // (#2689): the first space listing it is the home, and that URI reads.
    expect((await listUris(readsB)).sort()).toEqual([toneUri(), teamUri()].sort());
    const readFromHome = await call(readsB, "resources/read", { uri: toneUri() });
    expect((readFromHome.result?.contents as Array<{ uri: string }>)[0]!.uri).toBe(toneUri());
    // The URI of a space whose copy is not listed still reads it there.
    const read = await call(ownerHeaders(), "resources/read", { uri: toneInB });
    expect((read.result?.contents as Array<{ uri: string }>)[0]!.uri).toBe(toneInB);
    expect(
      (await call(ownerHeaders(), "skills/get", { uri: toneInB })).result?.skill,
    ).toMatchObject({ uri: toneInB });
  });

  it("reads a skill only at the URI of a space where it is placed", async () => {
    const teamAtDefault = teamUri().replace(teamB.id, owner.defaultSpaceId);
    expect((await call(ownerHeaders(), "resources/read", { uri: teamAtDefault })).error?.code).toBe(
      -32602,
    );
    expect((await call(ownerHeaders(), "skills/get", { uri: teamAtDefault })).error?.code).toBe(
      -32602,
    );
  });

  it.skipIf(process.env.TEST_TIER !== "0")(
    "keeps the skills/list query count constant, whether a listed space grants the read or not",
    async () => {
      const none = await guest({ [owner.defaultSpaceId]: ["mcp:read"] });
      // Reads the skills active in the default space through B, where they are placed switched off.
      const viaB = await guest({
        [owner.defaultSpaceId]: ["mcp:read"],
        [teamB.id]: ["mcp:read", "skills:read"],
      });
      const seed = async (i: number) => {
        await seedPublishedSkill(`@skillsext/test-${i}`, `test-${i}`, owner.defaultSpaceId);
        await seedSpacePackage(teamB.id, `@skillsext/test-${i}`, { enabled: false });
      };
      const measure = async (headers: Record<string, string>, size: number) => {
        const list = async () => expect(await listUris(headers)).toHaveLength(size);
        await list();
        return countTestSelects(list);
      };
      await seed(0);
      // TEAM, active in B, and the skill read through its placement in B.
      const one = [await measure(none, 0), await measure(viaB, 2)];
      for (let i = 1; i < 10; i++) await seed(i);
      expect([await measure(none, 0), await measure(viaB, 11)]).toEqual(one);
    },
  );

  it("lists and reads nothing without skills:read", async () => {
    const headers = await guest({ [owner.defaultSpaceId]: ["mcp:read"] });
    expect(await listUris(headers)).toEqual([]);
    expect((await call(headers, "resources/read", { uri: toneUri() })).error?.code).toBe(-32602);
  });
});

describe("the read tool on skill://", () => {
  type ToolResult = {
    isError: boolean;
    content: Array<{ type: string; text?: string; resource?: Record<string, unknown> }>;
  };
  const read = async (headers: Record<string, string>, args: Record<string, unknown>) =>
    (await call(headers, "tools/call", { name: "read", arguments: args })).result as ToolResult;
  const refusalCode = (result: ToolResult) =>
    (JSON.parse(result.content[0]!.text!) as { code: string }).code;

  it("returns the resource resources/read serves, for a client without the Skills extension", async () => {
    const tool = await read(ownerHeaders(), { uri: teamUri(), space_id: teamB.id });
    const served = await call(ownerHeaders(), "resources/read", { uri: teamUri() });
    expect(tool.isError).toBe(false);
    expect(tool.content).toEqual([
      { type: "resource", resource: (served.result?.contents as unknown[])[0] as never },
    ]);
  });

  it("refuses a skill of another space than the one the call enters", async () => {
    const pinned = inSpace(ownerHeaders(), owner.defaultSpaceId);
    expect(refusalCode(await read(pinned, { uri: teamUri() }))).toBe("space_mismatch");
    const named = await read(ownerHeaders(), { uri: teamUri(), space_id: owner.defaultSpaceId });
    expect(named.isError).toBe(true);
    expect(refusalCode(named)).toBe("space_mismatch");
  });

  it("refuses as not_found what resources/read cannot serve", async () => {
    const pinned = inSpace(ownerHeaders(), owner.defaultSpaceId);
    const headers = await guest({ [owner.defaultSpaceId]: ["mcp:read"] });
    const unreadable = await read(headers, { uri: toneUri(), space_id: owner.defaultSpaceId });
    expect(unreadable.isError).toBe(true);
    expect(refusalCode(unreadable)).toBe("not_found");
    const malformed = await read(pinned, { uri: "skill://nope" });
    expect(refusalCode(malformed)).toBe("not_found");
    const gone = await read(pinned, { uri: toneUri().replaceAll("tone", "gone") });
    expect(refusalCode(gone)).toBe("not_found");
    // A refusal says where to take a URI from to a caller who may search skills; a malformed one
    // names the form as well.
    const form = "`skill://<space id>/<scope>/<package>/<name>/SKILL.md`";
    const from = '`search` with `kinds: [\\"skill\\"]`';
    expect(JSON.stringify(unreadable.content)).not.toContain(form);
    expect(JSON.stringify(malformed.content)).toContain(form);
    for (const refused of [gone, malformed]) expect(refused.content[0]!.text).toContain(from);
    expect(unreadable.content[0]!.text).not.toContain("`search`");
    for (const method of ["resources/read", "skills/get"]) {
      const { error } = await call(ownerHeaders(), method, { uri: "skill://nope" });
      expect(error?.message).toContain(form);
    }
  });
});

describe("search and describe on skills", () => {
  const tool = async (
    headers: Record<string, string>,
    name: string,
    args: Record<string, unknown>,
  ) =>
    (
      (await call(headers, "tools/call", { name, arguments: args })).result as {
        structuredContent: Record<string, unknown>;
      }
    ).structuredContent;

  it("lists the skills of the space the call names, and describes one as skills/get does", async () => {
    const searched = (await tool(ownerHeaders(), "search", {
      kinds: ["skill"],
      space_id: teamB.id,
    })) as { skills: { items: Array<Record<string, string | string[]>> } };
    expect(searched.skills.items).toEqual([
      {
        id: teamUri(),
        packageId: TEAM,
        name: "team",
        description: "Sets the team.",
        granted_in: [teamB.id],
      },
    ]);
    const described = await tool(ownerHeaders(), "describe", {
      kind: "skill",
      id: teamUri(),
      space_id: teamB.id,
    });
    const listed = (await call(ownerHeaders(), "skills/list", {})).result?.skills as Entry[];
    const entry = listed.find((e) => e.uri === teamUri())!;
    expect(described).toMatchObject({
      kind: "skill",
      id: teamUri(),
      frontmatter: entry.frontmatter,
      resources: entry.resources,
    });
  });

  it("refuses a space where the caller cannot read skills when the kind is named, and leaves the kind out when it is defaulted", async () => {
    const headers = await guest({
      [owner.defaultSpaceId]: ["mcp:read", "skills:read"],
      [teamB.id]: ["mcp:read"],
    });
    const named = (
      await call(headers, "tools/call", {
        name: "search",
        arguments: { kinds: ["skill"], space_id: teamB.id },
      })
    ).result as { isError: boolean; content: Array<{ text: string }> };
    expect(named.isError).toBe(true);
    expect(JSON.parse(named.content[0]!.text)).toMatchObject({
      status: 403,
      body: { code: "not_granted" },
    });
    const defaulted = await tool(headers, "search", { space_id: teamB.id });
    expect(defaulted.skills).toBeUndefined();
  });

  it("lists the skills of the other spaces and names the refused one under unsearched, across spaces", async () => {
    const headers = await guest({
      [owner.defaultSpaceId]: ["mcp:read", "skills:read"],
      [teamB.id]: ["mcp:read"],
    });
    const searched = (await tool(headers, "search", { kinds: ["skill"] })) as {
      skills: { items: Array<{ id: string }>; unsearched: Array<{ space_id: string }> };
    };
    expect(searched.skills.items.map((i) => i.id)).toEqual([toneUri()]);
    expect(searched.skills.unsearched.map((u) => u.space_id)).toEqual([teamB.id]);
  });

  it("lists the drafts the caller may read in place of their published versions, for a request that names them", async () => {
    await seedUnpublishedSkill("@skillsext/unpublished", "unpublished");
    const uri = (path: string) => `skill://${owner.defaultSpaceId}/skillsext/${path}/SKILL.md`;
    const search = async (headers: Record<string, string>, _meta?: Record<string, unknown>) => {
      const { result } = await call(headers, "tools/call", {
        name: "search",
        arguments: { kinds: ["skill"], space_id: owner.defaultSpaceId },
        ...(_meta ? { _meta } : {}),
      });
      const { skills } = (
        result as { structuredContent: { skills: { total: number; items: { id: string }[] } } }
      ).structuredContent;
      expect(skills.total).toBe(skills.items.length);
      return skills.items.map((item) => item.id).sort();
    };
    const draft = { [SKILL_DEFINITION_META_KEY]: "draft" };
    expect(await search(ownerHeaders())).toEqual([uri("tone/tone")]);
    expect(await search(ownerHeaders(), draft)).toEqual([
      uri("tone@draft/tone"),
      uri("unpublished@draft/unpublished"),
    ]);
    // A reader is served what they may read, whatever the request names.
    const reader = await guest({ [owner.defaultSpaceId]: ["mcp:read", "skills:read"] });
    expect(await search(reader, draft)).toEqual([uri("tone/tone")]);
    const refused = await call(ownerHeaders(), "tools/call", {
      name: "search",
      arguments: { kinds: ["skill"] },
      _meta: { [SKILL_DEFINITION_META_KEY]: "latest" },
    });
    expect((refused.result as { structuredContent: unknown }).structuredContent).toMatchObject({
      code: "invalid_argument",
      error: expect.stringContaining(SKILL_DEFINITION_META_KEY),
    });
  });

  it("searches the skills of one space without reading the archives of the others", async () => {
    // A skill never served before: a cached archive would not be read again.
    const broken = "@skillsext/broken";
    await seedPublishedSkill(broken, "broken", teamB.id);
    await storage.deleteFile(AGENT_PACKAGES_BUCKET, versionZipKey(broken, "1.0.0"));
    const searched = (await tool(ownerHeaders(), "search", {
      kinds: ["skill"],
      space_id: owner.defaultSpaceId,
    })) as { skills: { total: number; items: Array<{ id: string }> } };
    expect(searched.skills.items.map((i) => i.id)).toEqual([toneUri()]);
  });
});

describe("skills/get on a draft", () => {
  const draftUri = () => `skill://${owner.defaultSpaceId}/skillsext/tone@draft/tone/SKILL.md`;

  it("serves an author the unlisted draft by its @draft URI", async () => {
    const get = await call(ownerHeaders(), "skills/get", { uri: draftUri() });
    expect((get.result?.skill as Entry).uri).toBe(draftUri());
    const read = await call(ownerHeaders(), "resources/read", { uri: draftUri() });
    expect((read.result?.contents as Array<{ text: string }>)[0]!.text).toContain("Draft body");
    expect(await listUris(ownerHeaders())).not.toContain(draftUri());
  });

  it("lists the drafts on skills/list under dev.appstrate/definition, as REST does, with their lock_version", async () => {
    const meta = { _meta: { [SKILL_DEFINITION_META_KEY]: "draft" } };
    const listed = (await call(ownerHeaders(), "skills/list", meta)).result?.skills as Entry[];
    const rest = (await (
      await app.request("/api/packages/skills/served?definition=draft", {
        headers: { ...ownerHeaders(), "X-Space-Id": owner.defaultSpaceId },
      })
    ).json()) as { data: Entry[] };
    const draft = listed.find((e) => e.uri === draftUri());
    expect(draft).toEqual(rest.data.find((e) => e.uri === draftUri()));
    const [row] = await db
      .select({ lockVersion: packages.lockVersion })
      .from(packages)
      .where(eq(packages.id, TONE));
    expect(draft?._meta).toEqual({ [SKILL_LOCK_VERSION_META_KEY]: row!.lockVersion });
    expect((await call(ownerHeaders(), "skills/list", {})).result?.skills).not.toContainEqual(
      draft,
    );
    const reader = await guest({ [owner.defaultSpaceId]: ["mcp:read", "skills:read"] });
    const readerList = (await call(reader, "skills/list", meta)).result?.skills as Entry[];
    expect(readerList.filter((e) => e.uri.includes("/skillsext/"))).toEqual([]);
  });

  it("serves an author the drafts of each space a credential bound to a set reaches", async () => {
    const token = mintMcpLoopbackToken({
      userId: owner.user.id,
      email: owner.user.email,
      name: owner.user.name,
      orgId: owner.orgId,
      orgRole: "owner",
      permissions: [...new Set([...orgPermissions("owner"), ...presetPermissions("admin")])],
      spaceIds: [owner.defaultSpaceId, teamB.id],
    });
    const bound = { Authorization: `Bearer ${token}`, "X-Org-Id": owner.orgId };
    // The write authority deciding the draft is judged in the space the URI names, as the read.
    for (const uri of [draftUri(), `skill://${teamB.id}/skillsext/team@draft/team/SKILL.md`]) {
      const read = await call(bound, "resources/read", { uri });
      expect([uri, read.error]).toEqual([uri, undefined]);
      expect((read.result?.contents as Array<{ text: string }>)[0]!.text).toContain("Draft body");
    }
  });

  it("refuses the draft to a reader who cannot write the package", async () => {
    const headers = await guest({ [owner.defaultSpaceId]: ["mcp:read", "skills:read"] });
    expect((await call(headers, "skills/get", { uri: draftUri() })).error?.code).toBe(-32602);
    expect((await call(headers, "resources/read", { uri: draftUri() })).error?.code).toBe(-32602);
  });
});

describe("served skills of the package API (`appstrate code sync`)", () => {
  const rest = (headers: Record<string, string>, path: string) =>
    app.request(path, { headers: { ...headers, "X-Space-Id": owner.defaultSpaceId } });
  const archivePath = (uri: string) =>
    `/api/packages/skills/served/archive?uri=${encodeURIComponent(uri)}`;

  it.skipIf(process.env.TEST_TIER !== "0")(
    "keeps the warm catalogue query count constant as skills are published",
    async () => {
      const measure = async (size: number) => {
        const list = async () => {
          const response = await rest(ownerHeaders(), "/api/packages/skills/served");
          expect(response.status).toBe(200);
          expect(
            ((await response.json()) as { data: Entry[] }).data.filter((entry) =>
              entry.uri.includes("/skillsext/"),
            ),
          ).toHaveLength(size);
        };
        await list();
        return countTestSelects(list);
      };
      const one = await measure(1);
      expect(one).toBeGreaterThan(0);
      for (let i = 1; i < 10; i++)
        await seedPublishedSkill(`@skillsext/test-${i}`, `test-${i}`, owner.defaultSpaceId);
      expect(await measure(10)).toBe(one);
    },
  );

  it("omits a latest tag pointing at another package's version", async () => {
    const [team] = await db
      .select()
      .from(packageDistTags)
      .where(eq(packageDistTags.packageId, TEAM));
    await db
      .update(packageDistTags)
      .set({ versionId: team!.versionId })
      .where(eq(packageDistTags.packageId, TONE));
    const response = await rest(ownerHeaders(), "/api/packages/skills/served");
    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { data: Entry[] }).data.map((entry) => entry.uri),
    ).not.toContain(toneUri());
    expect((await rest(ownerHeaders(), archivePath(toneUri()))).status).toBe(404);
  });

  it("serves the entries and bytes the MCP endpoint serves to the same caller", async () => {
    const mcp = await call(inSpace(ownerHeaders(), owner.defaultSpaceId), "skills/list", {});
    const listed = await rest(ownerHeaders(), "/api/packages/skills/served");
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { object: string; data: Entry[] };
    expect(body.object).toBe("list");
    expect(body.data).toEqual(mcp.result?.skills as Entry[]);
    const entry = body.data.find((e) => e.uri === toneUri())!;
    const res = await rest(ownerHeaders(), archivePath(entry.uri));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    const files = unzipArtifact(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(files).sort()).toEqual(
      entry.resources.map((resource) => parseSkillUri(resource.uri)!.path).sort(),
    );
    for (const resource of entry.resources) {
      const bytes = files[parseSkillUri(resource.uri)!.path]!;
      expect(sha256(bytes)).toBe(resource.digest);
      const read = await call(inSpace(ownerHeaders(), owner.defaultSpaceId), "resources/read", {
        uri: resource.uri,
      });
      expect(bytes).toEqual(encode((read.result?.contents as Array<{ text: string }>)[0]!.text));
    }
  });

  it("covers the space X-Space-Id names only", async () => {
    const body = (await (await rest(ownerHeaders(), "/api/packages/skills/served")).json()) as {
      data: Entry[];
    };
    expect(body.data.map((e) => e.uri)).toContain(toneUri());
    expect(body.data.map((e) => e.uri)).not.toContain(teamUri());
    expect((await rest(ownerHeaders(), archivePath(teamUri()))).status).toBe(404);
    // The skill read in Team B, at the URI of a space that does not place it.
    const teamHere = teamUri().replace(teamB.id, owner.defaultSpaceId);
    expect((await rest(ownerHeaders(), archivePath(teamHere))).status).toBe(404);
  });

  it("serves an archive only for the canonical SKILL.md URI of a skill in the space", async () => {
    const dir = `skill://${owner.defaultSpaceId}/skillsext/tone/tone`;
    for (const uri of [
      `${dir}/../tone/SKILL.md`,
      `${dir}/%2E%2E/tone/SKILL.md`,
      `skill://${owner.defaultSpaceId}/skillsext/tone/tone%2FSKILL.md`,
      `${dir}/refs%2FSKILL.md`,
      toneUri().replace(owner.defaultSpaceId, "spc_other"),
    ]) {
      expect((await rest(ownerHeaders(), archivePath(uri))).status).toBe(404);
    }
    expect((await rest(ownerHeaders(), archivePath(toneUri()))).status).toBe(200);
  });

  it("fails the whole catalogue when an active published archive is unavailable, then recovers", async () => {
    const id = "@skillsext/restore";
    await seedPublishedSkill(id, "restore", owner.defaultSpaceId);
    const key = versionZipKey(id, "1.0.0");
    const bytes = await storage.downloadFile(AGENT_PACKAGES_BUCKET, key);
    await storage.deleteFile(AGENT_PACKAGES_BUCKET, key);
    const endpoint = "/api/packages/skills/served";
    const incomplete = await rest(ownerHeaders(), endpoint);
    expect(incomplete.status).toBe(422);
    expect(await incomplete.json()).toMatchObject({ code: "version_artifact_unavailable" });
    expect((await call(ownerHeaders(), "skills/list", {})).error).toBeDefined();
    await storage.uploadFile(AGENT_PACKAGES_BUCKET, key, new Uint8Array(bytes!));
    const recovered = await rest(ownerHeaders(), endpoint);
    expect(recovered.status).toBe(200);
    expect(await recovered.text()).toContain("/restore/");
  });

  it("refuses a missing system archive and serves all its original resources after restoration", async () => {
    const id = "@appstrate/restore-system";
    await seedSystemSkill(id, skillMd("restore-system"), {
      "references/guide.md": encode("guide"),
    });
    const key = packageItemKey("skills", SYSTEM_STORAGE_NAMESPACE, id);
    const bytes = await storage.downloadFile(PACKAGE_ITEMS_BUCKET, key);
    const endpoint = "/api/packages/skills/served";
    const uri = `skill://${owner.defaultSpaceId}/appstrate/restore-system/restore-system/SKILL.md`;
    const original = (await (await rest(ownerHeaders(), endpoint)).json()) as { data: Entry[] };
    const entry = original.data.find((skill) => skill.uri === uri);
    expect(entry?.resources.some((file) => file.uri.endsWith("/references/guide.md"))).toBe(true);

    await storage.deleteFile(PACKAGE_ITEMS_BUCKET, key);
    for (const path of [endpoint, archivePath(uri)]) {
      const res = await rest(ownerHeaders(), path);
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ code: "version_artifact_unavailable" });
    }
    expect((await call(ownerHeaders(), "skills/list", {})).error).toBeDefined();
    await storage.uploadFile(PACKAGE_ITEMS_BUCKET, key, new Uint8Array(bytes!));
    const restored = (await (await rest(ownerHeaders(), endpoint)).json()) as { data: Entry[] };
    expect(restored.data.find((skill) => skill.uri === uri)).toEqual(entry);
  });

  it("lists the drafts an author may read with definition=draft, and none to a reader", async () => {
    const draftUri = `skill://${owner.defaultSpaceId}/skillsext/tone@draft/tone/SKILL.md`;
    const mcp = await call(ownerHeaders(), "skills/get", { uri: draftUri });
    const res = await rest(ownerHeaders(), "/api/packages/skills/served?definition=draft");
    expect(res.status).toBe(200);
    const drafts = ((await res.json()) as { data: Entry[] }).data;
    const draft = drafts.find((e) => e.uri === draftUri)!;
    expect(draft).toEqual(mcp.result?.skill as Entry);
    expect(draft.frontmatter.metadata).toBeUndefined();
    const reader = await guest({ [owner.defaultSpaceId]: ["skills:read"] });
    const readerDrafts = await rest(reader, "/api/packages/skills/served?definition=draft");
    expect(((await readerDrafts.json()) as { data: Entry[] }).data).toEqual([]);
    expect((await rest(reader, archivePath(draftUri))).status).toBe(404);
  });

  it("lists the draft of a skill never published with definition=draft, and serves it", async () => {
    await seedUnpublishedSkill("@skillsext/fresh", "fresh");
    const draftUri = `skill://${owner.defaultSpaceId}/skillsext/fresh@draft/fresh/SKILL.md`;
    const drafts = (await (
      await rest(ownerHeaders(), "/api/packages/skills/served?definition=draft")
    ).json()) as {
      data: Entry[];
    };
    expect(drafts.data.map((e) => e.uri)).toContain(draftUri);
    const published = (await (
      await rest(ownerHeaders(), "/api/packages/skills/served")
    ).json()) as {
      data: Entry[];
    };
    expect(published.data.map((e) => e.uri).some((uri) => uri.includes("/fresh"))).toBe(false);
    expect((await rest(ownerHeaders(), archivePath(draftUri))).status).toBe(200);
  });

  it("reads nothing in a space of another organization", async () => {
    const other = await createTestContext({ orgSlug: "skillsother" });
    await seedPublishedSkill("@skillsother/secret", "secret", other.defaultSpaceId, other.orgId);
    const secretUri = `skill://${other.defaultSpaceId}/skillsother/secret/secret/SKILL.md`;
    expect((await call(ownerHeaders(), "skills/get", { uri: secretUri })).error?.code).toBe(-32602);
    expect((await call(ownerHeaders(), "resources/read", { uri: secretUri })).error?.code).toBe(
      -32602,
    );
    const listed = (await call(ownerHeaders(), "skills/list", {})).result?.skills as Entry[];
    expect(listed.map((e) => e.uri)).not.toContain(secretUri);
    const res = await app.request(archivePath(secretUri), {
      headers: { ...ownerHeaders(), "X-Space-Id": other.defaultSpaceId },
    });
    expect([403, 404]).toContain(res.status);
    expect((await rest(ownerHeaders(), archivePath(secretUri))).status).toBe(404);
  });

  it("serves the published version in metadata.version", async () => {
    const body = (await (await rest(ownerHeaders(), "/api/packages/skills/served")).json()) as {
      data: Entry[];
    };
    const tone = body.data.find((e) => e.uri === toneUri())!;
    expect(tone.frontmatter.metadata).toEqual({ version: "1.0.0" });
  });

  const archive = (headers: Record<string, string>, body: unknown) =>
    app.request("/api/packages/skills/served/archive", {
      method: "POST",
      headers: {
        ...headers,
        "X-Space-Id": owner.defaultSpaceId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  it("downloads several skills in one archive, each file as its own archive serves it", async () => {
    await seedPublishedSkill("@skillsext/second", "second", owner.defaultSpaceId);
    const { data } = (await (await rest(ownerHeaders(), "/api/packages/skills/served")).json()) as {
      data: Entry[];
    };
    const uris = data.map((entry) => entry.uri).filter((uri) => uri.includes("/skillsext/"));
    const draftUri = `skill://${owner.defaultSpaceId}/skillsext/tone@draft/tone/SKILL.md`;
    uris.push(draftUri);
    expect(uris.length).toBeGreaterThanOrEqual(3);

    const expected: Record<string, Uint8Array> = {};
    for (const uri of uris) {
      const one = await rest(ownerHeaders(), archivePath(uri));
      const directory = uri.slice(`skill://${owner.defaultSpaceId}/`.length, -"SKILL.md".length);
      const files = unzipArtifact(new Uint8Array(await one.arrayBuffer()));
      for (const [path, bytes] of Object.entries(files)) expected[`${directory}${path}`] = bytes;
    }
    // A URI named twice is served once; one that names nothing has no file.
    const missing = uris[0]!.replaceAll("/tone/", "/absent/").replaceAll("/second/", "/absent/");
    const res = await archive(ownerHeaders(), { uris: [...uris, uris[0], missing] });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    const served = unzipArtifact(new Uint8Array(await res.arrayBuffer()));
    expect({ ...served }).toEqual(expected);
  });

  it("gives no file of a draft to a reader, nor of a space the request did not enter", async () => {
    const reader = await guest({ [owner.defaultSpaceId]: ["skills:read"] });
    const other = await createTestContext({ orgSlug: "skillsbatch" });
    await seedPublishedSkill("@skillsbatch/secret", "secret", other.defaultSpaceId, other.orgId);
    const res = await archive(reader, {
      uris: [
        toneUri(),
        `skill://${owner.defaultSpaceId}/skillsext/tone@draft/tone/SKILL.md`,
        `skill://${other.defaultSpaceId}/skillsbatch/secret/secret/SKILL.md`,
      ],
    });
    expect(res.status).toBe(200);
    const paths = Object.keys(unzipArtifact(new Uint8Array(await res.arrayBuffer())));
    expect(paths).toContain("skillsext/tone/tone/SKILL.md");
    expect(paths.filter((path) => !path.startsWith("skillsext/tone/tone/"))).toEqual([]);
  });

  it("refuses an archive request without skills:read, with no uri, or with too many", async () => {
    const headers = await guest({ [owner.defaultSpaceId]: ["mcp:read"] });
    expect((await archive(headers, { uris: [toneUri()] })).status).toBe(403);
    expect((await archive(ownerHeaders(), { uris: [] })).status).toBe(400);
    expect((await archive(ownerHeaders(), { uris: [toneUri()], uri: "x" })).status).toBe(400);
    const uris = Array.from({ length: SKILL_ARCHIVE_MAX_SKILLS + 1 }, () => toneUri());
    expect((await archive(ownerHeaders(), { uris })).status).toBe(400);
  });

  it("refuses a caller without skills:read, a request without uri, and an unknown definition", async () => {
    const headers = await guest({ [owner.defaultSpaceId]: ["mcp:read"] });
    expect((await rest(headers, "/api/packages/skills/served")).status).toBe(403);
    expect((await rest(headers, archivePath(toneUri()))).status).toBe(403);
    expect((await rest(ownerHeaders(), "/api/packages/skills/served/archive")).status).toBe(400);
    expect(
      (await rest(ownerHeaders(), "/api/packages/skills/served?definition=latest")).status,
    ).toBe(400);
  });
});

describe("skills/get and resources/read in a chat turn", () => {
  const draftUri = () => `skill://${owner.defaultSpaceId}/skillsext/tone@draft/tone/SKILL.md`;

  /**
   * The chat turn's MCP bearer, minted by the real loopback strategy: no
   * `skills:*` unless `permissions` grants them.
   */
  function turnHeaders(
    skills: Record<string, DistributiveOmit<InjectedSkills["skills"][string], "spaceId">>,
    permissions = ["mcp:read", "chat:write"],
  ): Record<string, string> {
    const token = mintMcpLoopbackToken({
      userId: owner.user.id,
      email: owner.user.email,
      name: owner.user.name,
      orgId: owner.orgId,
      orgRole: "owner",
      permissions,
      injectedSkills: {
        skills: Object.fromEntries(
          Object.entries(skills).map(([id, served]) => [
            id,
            { ...served, spaceId: owner.defaultSpaceId },
          ]),
        ) as InjectedSkills["skills"],
      },
    });
    // The chat reaches the platform on the organization's endpoint, never a space URL.
    return { Authorization: `Bearer ${token}`, "X-Org-Id": owner.orgId };
  }

  async function readText(headers: Record<string, string>, uri: string): Promise<string> {
    const read = await call(headers, "resources/read", { uri });
    return (read.result?.contents as Array<{ text: string }>)[0]!.text;
  }

  /** The same turn holding `skills:read` too, so a refusal does not come from lacking it. */
  const withSkillsRead = (skills: Parameters<typeof turnHeaders>[0]) =>
    turnHeaders(skills, ["mcp:read", "chat:write", "skills:read"]);

  async function expectRefused(headers: Record<string, string>, uri: string): Promise<void> {
    expect((await call(headers, "skills/get", { uri })).error?.code).toBe(-32602);
    expect((await call(headers, "resources/read", { uri })).error?.code).toBe(-32602);
  }

  it("serves the injected published version without skills:read, and refuses its draft", async () => {
    const headers = turnHeaders({ [TONE]: { definition: "published", version: "1.0.0" } });
    const get = await call(headers, "skills/get", { uri: toneUri() });
    expect((get.result?.skill as Entry).frontmatter.metadata).toEqual({ version: "1.0.0" });
    expect(await readText(headers, toneUri())).toContain("\nBody\n");
    await expectRefused(
      withSkillsRead({ [TONE]: { definition: "published", version: "1.0.0" } }),
      draftUri(),
    );
  });

  it("serves the injected draft without skills:read, and refuses the published version", async () => {
    const headers = turnHeaders({ [TONE]: { definition: "draft", lockVersion: 1 } });
    const get = await call(headers, "skills/get", { uri: draftUri() });
    expect((get.result?.skill as Entry).uri).toBe(draftUri());
    expect(await readText(headers, draftUri())).toContain("Draft body");
    await expectRefused(
      withSkillsRead({ [TONE]: { definition: "draft", lockVersion: 1 } }),
      toneUri(),
    );
  });

  it("refuses a skill the turn did not inject", async () => {
    await seedPublishedSkill("@skillsext/other", "other", owner.defaultSpaceId);
    const headers = turnHeaders({ [TONE]: { definition: "published", version: "1.0.0" } });
    await expectRefused(headers, `skill://${owner.defaultSpaceId}/skillsext/other/other/SKILL.md`);
  });

  it("serves an injected system skill as the platform ships it, and refuses its @draft", async () => {
    const system = "@appstrate/system-tone";
    await seedSystemSkill(system, skillMd("system-tone"));
    const headers = turnHeaders({ [system]: { definition: "published", version: null } });
    const dir = `skill://${owner.defaultSpaceId}/appstrate/system-tone`;
    expect(await readText(headers, `${dir}/system-tone/SKILL.md`)).toContain("version: 1.0.0");
    await expectRefused(
      withSkillsRead({ [system]: { definition: "published", version: null } }),
      `${dir}@draft/system-tone/SKILL.md`,
    );
  });
});

describe("search across spaces", () => {
  const AGENT_A = "@skillsext/agent-a";
  const AGENT_B = "@skillsext/agent-b";
  let third: { id: string };

  async function seedAgent(id: string, spaceId: string): Promise<void> {
    await seedPackage({ id, orgId: owner.orgId, homeSpaceId: spaceId });
    await seedSpacePackage(spaceId, id);
  }

  beforeEach(async () => {
    third = await seedSpace({ orgId: owner.orgId, name: "Third" });
    await seedPublishedSkill("@skillsext/third", "third", third.id);
    await seedAgent(AGENT_A, owner.defaultSpaceId);
    await seedAgent(AGENT_B, teamB.id);
    await seedAgent("@skillsext/agent-c", third.id);
  });

  const search = async (headers: Record<string, string>, args: Record<string, unknown>) =>
    parseSearch(await call(headers, "tools/call", { name: "search", arguments: args }));
  const parseSearch = (envelope: JsonRpcEnvelope) => {
    const result = envelope.result as { isError: boolean; content: Array<{ text: string }> };
    return {
      isError: Boolean(result.isError),
      data: JSON.parse(result.content[0]!.text) as Record<string, unknown>,
    };
  };
  const section = (data: Record<string, unknown>, name: string) =>
    data[name] as { items: Array<{ id: string; granted_in: string[] }> };
  const grantedIn = (data: Record<string, unknown>, name: string) =>
    Object.fromEntries(section(data, name).items.map((item) => [item.id, item.granted_in]));

  it("lists every space reached, each item naming where it is usable; space_id narrows to one", async () => {
    const all = await search(ownerHeaders(), { kinds: ["agent", "skill"] });
    expect(grantedIn(all.data, "agents")).toMatchObject({
      [AGENT_A]: [owner.defaultSpaceId],
      [AGENT_B]: [teamB.id],
    });
    expect(Object.values(grantedIn(all.data, "skills")).flat().sort()).toEqual(
      [owner.defaultSpaceId, teamB.id, third.id].sort(),
    );

    const one = await search(ownerHeaders(), {
      kinds: ["agent", "skill"],
      space_id: teamB.id,
    });
    expect(grantedIn(one.data, "agents")).toEqual({ [AGENT_B]: [teamB.id] });
    expect(Object.values(grantedIn(one.data, "skills"))).toEqual([[teamB.id]]);
  });

  it("answers a search across spaces whose skill archive is unavailable in one: that space is unsearched", async () => {
    // A skill never served before: a cached archive would not be read again.
    const broken = "@skillsext/broken";
    await seedPublishedSkill(broken, "broken", teamB.id);
    await storage.deleteFile(AGENT_PACKAGES_BUCKET, versionZipKey(broken, "1.0.0"));
    const all = await search(ownerHeaders(), {});
    expect(all.isError).toBe(false);
    expect(section(all.data, "operations")).toBeDefined();
    expect(Object.keys(grantedIn(all.data, "agents"))).toContain(AGENT_A);
    expect(Object.keys(grantedIn(all.data, "skills"))).toContain(toneUri());
    expect(
      (all.data.skills as { unsearched: Array<{ space_id: string; code?: string }> }).unsearched,
    ).toEqual([
      expect.objectContaining({ space_id: teamB.id, code: "version_artifact_unavailable" }),
    ]);

    // Named, the failure answers the call when the kind is named, and drops the kind otherwise.
    const named = await search(ownerHeaders(), { kinds: ["skill"], space_id: teamB.id });
    expect(named.isError).toBe(true);
    expect((await search(ownerHeaders(), { space_id: teamB.id })).data.skills).toBeUndefined();
  });

  it("reports the spaces a search without space_id read, and nothing otherwise", async () => {
    const all = await search(ownerHeaders(), { kinds: ["agent", "skill"] });
    expect((all.data.searched_spaces as string[]).sort()).toEqual(
      [owner.defaultSpaceId, teamB.id, third.id].sort(),
    );
    // Operations read no space data.
    expect((await search(ownerHeaders(), { kinds: ["operation"] })).data.searched_spaces).toBe(
      undefined,
    );
    // A named space, or a pinned connection, adds no field.
    const named = await search(ownerHeaders(), { kinds: ["agent"], space_id: teamB.id });
    expect(named.data.searched_spaces).toBeUndefined();
    const pinned = await search(inSpace(ownerHeaders(), owner.defaultSpaceId), {
      kinds: ["agent"],
    });
    expect(pinned.data.searched_spaces).toBeUndefined();
  });

  it("reports only the spaces an entry shown names: not one that answered nothing shown", async () => {
    const one = await search(ownerHeaders(), { kinds: ["agent", "skill"], query: "third" });
    expect(Object.keys(grantedIn(one.data, "skills"))).toEqual([
      `skill://${third.id}/skillsext/third/third/SKILL.md`,
    ]);
    expect(one.data.searched_spaces).toEqual([third.id]);

    const none = await search(ownerHeaders(), { kinds: ["agent", "skill"], query: "zzzunmatched" });
    expect(none.data.searched_spaces).toBeUndefined();

    // An agent cut by `limit` is not shown: its space is not reported.
    const cut = await search(ownerHeaders(), { kinds: ["agent"], limit: 1 });
    const agents = cut.data.agents as { total: number; items: Array<{ granted_in: string[] }> };
    expect(agents.total).toBeGreaterThan(1);
    expect(cut.data.searched_spaces).toEqual(agents.items[0]!.granted_in);
  });

  it("describes an agent and a skill in the space it names, the agent's run_with naming it", async () => {
    const describe = async (args: Record<string, unknown>) =>
      parseSearch(await call(ownerHeaders(), "tools/call", { name: "describe", arguments: args }));
    const agent = { kind: "agent", id: AGENT_B, space_id: teamB.id };
    // Unpublished: its detail answers 404.
    expect((await describe(agent)).data).toMatchObject({ status: 404 });

    await seedPublishedVersion(AGENT_B, "1.0.0");
    expect((await describe(agent)).data).toMatchObject({
      kind: "agent",
      id: AGENT_B,
      space: { id: teamB.id },
      run_with: {
        arguments: { kind: "agent", scope: "@skillsext", name: "agent-b", space_id: teamB.id },
      },
    });
    expect(
      (await describe({ kind: "skill", id: teamUri(), space_id: teamB.id })).data,
    ).toMatchObject({ kind: "skill", id: teamUri() });
  });

  it("leaves out the agents of a space where the role cannot read them", async () => {
    const headers = await guest({
      [owner.defaultSpaceId]: ["mcp:read", "agents:read", "skills:read"],
      [teamB.id]: ["mcp:read", "skills:read"],
    });
    const all = await search(headers, { kinds: ["agent", "skill"] });
    expect(Object.keys(grantedIn(all.data, "agents"))).toContain(AGENT_A);
    expect(Object.keys(grantedIn(all.data, "agents"))).not.toContain(AGENT_B);
    expect(Object.keys(grantedIn(all.data, "skills"))).toContain(teamUri());
  });

  it("describes skills given as `ids` in the space their URIs name, as one by one", async () => {
    const describe = async (args: Record<string, unknown>) =>
      parseSearch(await call(ownerHeaders(), "tools/call", { name: "describe", arguments: args }));
    // No space_id: the space the URIs name is entered, as for a lone describe of each.
    expect((await describe({ kind: "skill", ids: [teamUri()] })).data).toMatchObject({
      kind: "skill",
      items: [{ id: teamUri(), kind: "skill" }],
    });
    // Skills of two spaces: one call is one space, so the call asks which...
    const ids = [toneUri(), teamUri()];
    expect((await describe({ kind: "skill", ids })).data).toMatchObject({
      code: "missing_argument",
      arguments: ["space_id"],
    });
    // ...and in the one named, a skill of the other is refused on its own.
    const mixed = await describe({ kind: "skill", ids, space_id: owner.defaultSpaceId });
    expect(mixed.isError).toBe(false);
    expect(mixed.data.items).toEqual([
      expect.objectContaining({ id: toneUri(), kind: "skill" }),
      expect.objectContaining({ id: teamUri(), kind: "tool_refusal", code: "space_mismatch" }),
    ]);
  });

  it("still refuses a skill of another space than space_id, whatever the search found", async () => {
    const refused = parseSearch(
      await call(ownerHeaders(), "tools/call", {
        name: "describe",
        arguments: { kind: "skill", id: teamUri(), space_id: owner.defaultSpaceId },
      }),
    );
    expect(refused.data).toMatchObject({ code: "space_mismatch" });
  });

  it("covers only the spaces a credential bound to a set reaches", async () => {
    const token = mintMcpLoopbackToken({
      userId: owner.user.id,
      email: owner.user.email,
      name: owner.user.name,
      orgId: owner.orgId,
      orgRole: "owner",
      permissions: [...new Set([...orgPermissions("owner"), ...presetPermissions("admin")])],
      spaceIds: [owner.defaultSpaceId, teamB.id],
    });
    const bound = { Authorization: `Bearer ${token}`, "X-Org-Id": owner.orgId };
    const all = await search(bound, { kinds: ["agent", "skill"] });
    expect(Object.keys(grantedIn(all.data, "agents")).sort()).toEqual([AGENT_A, AGENT_B]);
    expect(Object.values(grantedIn(all.data, "skills")).flat().sort()).toEqual(
      [owner.defaultSpaceId, teamB.id].sort(),
    );
    // A space outside the set is refused when named, never read.
    const outside = await search(bound, { kinds: ["agent"], space_id: third.id });
    expect(outside.isError).toBe(true);
    expect(outside.data.code).toBe("unknown_space");

    // A `skill://` read enters the space its URI names when the set holds it: each space of the
    // set serves its skill, whichever one the call entered.
    for (const uri of [toneUri(), teamUri()]) {
      const read = await call(bound, "resources/read", { uri });
      expect((read.result?.contents as Array<{ uri: string }> | undefined)?.[0]?.uri).toBe(uri);
    }
    // A URI naming a space outside the set widens nothing: neither the skill placed there alone,
    // nor one of the set's skills placed there too, which the owner reads in that space.
    await seedSpacePackage(third.id, TEAM);
    for (const uri of [
      `skill://${third.id}/skillsext/third/third/SKILL.md`,
      teamUri().replace(teamB.id, third.id),
    ]) {
      expect((await call(bound, "resources/read", { uri })).error?.code).toBe(-32602);
      expect((await call(ownerHeaders(), "resources/read", { uri })).error).toBeUndefined();
    }
  });
});
