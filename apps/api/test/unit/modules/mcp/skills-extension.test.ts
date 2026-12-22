// SPDX-License-Identifier: Apache-2.0

/**
 * The MCP Skills extension (SEP-2640) with the read injected: the served Agent Skills directory (normalized `SKILL.md`, digests, limits),
 * and `skills/list` / `skills/get` / `resources/read` over a real MCP client.
 * Access itself is `services/skill-read.ts`, covered by the integration suite.
 */

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ResourceNotFoundError } from "@appstrate/mcp-transport";
import { createInProcessPair } from "@appstrate/mcp-transport/testing";
import {
  SKILL_DEFINITION_META_KEY,
  SKILL_LOCK_VERSION_META_KEY,
  SKILL_MAX_FILES,
  SKILL_MAX_TOTAL_BYTES,
  type SkillEntry,
} from "@appstrate/core/skill-uri";
import { normalizeSkillMd, parseSkillFrontmatter } from "@appstrate/afps-shared/companion-files";
import { conflict, forbidden } from "../../../../src/lib/errors.ts";
import { createServedSkillCache } from "../../../../src/services/served-skill-cache.ts";
import { serveSkill, skillName, type ServedSkill } from "../../../../src/services/served-skill.ts";
import type { ServedSkillsContext } from "../../../../src/services/served-skills.ts";
import { buildSkillServer as createServer } from "../../../../src/modules/mcp/skills.ts";
import type { SkillRead } from "../../../../src/services/skill-read.ts";

/** The result schema the SDK client requires to send a method outside the spec (`skills/*`). */
const ResultSchema = z.looseObject({});
const encode = (text: string) => new TextEncoder().encode(text);
const sha256 = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const SPACE = "spc_1";
const placed = (...ids: string[]) => ids.map((packageId) => ({ packageId, spaceId: SPACE }));

type Fixture = Omit<ServedSkillsContext, "listActiveSkills"> & {
  listActiveSkills: (definition: "published" | "draft") => Promise<ReturnType<typeof placed>>;
};

function buildSkillServer(ctx: Fixture) {
  return createServer(
    {
      ...ctx,
      listActiveSkills: async (definition, spaceIds) =>
        (await ctx.listActiveSkills(definition))
          .filter(({ spaceId }) => !spaceIds || spaceIds.includes(spaceId))
          .map(({ spaceId, packageId }) => ({
            spaceId,
            packageId,
            read: () => ctx.readSkill(spaceId, packageId, definition),
          })),
    },
    true,
  );
}

describe("serveSkill", () => {
  const md = (name: string) =>
    `---\nname: ${name}\ndescription: Sets the tone.\nx-extra: kept\n---\nBody $& $1\n`;

  it("drops packaging entries, keeps every other file as stored", () => {
    const script = new Uint8Array([0, 255, 1]);
    const served = serveSkill(
      "@acme/tone",
      {
        "SKILL.md": encode(md("tone")),
        "manifest.json": encode("{}"),
        RECORD: encode("record"),
        "signature.sig": encode("signature"),
        "scripts/run.bin": script,
      },
      null,
    );
    expect(served.ok).toBe(true);
    if (!served.ok) return;
    expect(Object.keys(served.skill.files)).toEqual(["SKILL.md", "scripts/run.bin"]);
    expect(served.skill.files["scripts/run.bin"]).toBe(script);
    expect(served.skill.frontmatter).toEqual({
      name: "tone",
      description: "Sets the tone.",
      "x-extra": "kept",
    });
  });

  it("names an invalid frontmatter name after the package and rewrites only that line", () => {
    const served = serveSkill("@acme/tone-kit", { "SKILL.md": encode(md("Tone Kit")) }, null);
    expect(served.ok).toBe(true);
    if (!served.ok) return;
    expect(served.skill.name).toBe("tone-kit");
    const text = new TextDecoder().decode(served.skill.files["SKILL.md"]);
    expect(text).toBe(md("tone-kit"));
    // The entry's frontmatter is the served SKILL.md's.
    expect(parseSkillFrontmatter(text).fields).toEqual(served.skill.frontmatter);
  });

  it("writes the version in metadata.version, read back into the entry's frontmatter", () => {
    const served = serveSkill("@acme/tone", { "SKILL.md": encode(md("tone")) }, "2.1.0");
    expect(served.ok).toBe(true);
    if (!served.ok) return;
    const text = new TextDecoder().decode(served.skill.files["SKILL.md"]);
    expect(text).toBe(
      "---\nname: tone\ndescription: Sets the tone.\nx-extra: kept\nmetadata:\n  version: 2.1.0\n---\nBody $& $1\n",
    );
    expect(served.skill.frontmatter.metadata).toEqual({ version: "2.1.0" });
    expect(parseSkillFrontmatter(text).fields).toEqual(served.skill.frontmatter);
  });

  it("drops an authored metadata.version from a draft and keeps the other metadata", () => {
    const authored =
      "---\nname: tone\ndescription: d\nmetadata:\n  author: me\n  version: 9.9.9\n---\n";
    const served = serveSkill("@acme/tone", { "SKILL.md": encode(authored) }, null);
    expect(served.ok).toBe(true);
    if (!served.ok) return;
    expect(served.skill.frontmatter.metadata).toEqual({ author: "me" });
  });

  it("serves a file of any size within the spec's total", () => {
    const big = new Uint8Array(2 * 1024 * 1024);
    const served = serveSkill("@acme/tone", { "SKILL.md": encode(md("tone")), "a.bin": big }, null);
    expect(served.ok).toBe(true);
  });

  it("counts the normalized SKILL.md against the total", () => {
    const authored = encode(md("tone"));
    const filler = new Uint8Array(16 * 1024 * 1024 - authored.byteLength);
    const stored = { "SKILL.md": authored, "a.bin": filler };
    expect(serveSkill("@acme/tone", stored, null).ok).toBe(true);
    expect(serveSkill("@acme/tone", stored, "1.0.0").ok).toBe(false);
  });

  it("refuses a tree it cannot serve whole", () => {
    const total = 16 * 1024 * 1024;
    expect(
      serveSkill(
        "@acme/tone",
        { "SKILL.md": encode(md("tone")), "a.bin": new Uint8Array(total + 1) },
        null,
      ).ok,
    ).toBe(false);
    const many: Record<string, Uint8Array> = { "SKILL.md": encode(md("tone")) };
    for (let i = 0; i < SKILL_MAX_FILES; i += 1) many[`f/${i}`] = encode("x");
    expect(serveSkill("@acme/tone", many, null).ok).toBe(false);
    expect(serveSkill("@acme/tone", { "README.md": encode("x") }, null).ok).toBe(false);
    expect(
      serveSkill("@acme/tone", { "SKILL.md": encode("---\nname: tone\n---\n") }, null).ok,
    ).toBe(false);
  });

  it("keeps the normalization rules: valid name wins, `$` sequences untouched, name inserted", () => {
    expect(skillName("tone", "other")).toBe("tone");
    expect(skillName("Not Valid", "Tone Kit")).toBe("tone-kit");
    expect(skillName("", "")).toBeNull();
    expect(normalizeSkillMd("---\r\ndescription: d\r\nx: y\r\n---\r\n", "tone")).toBe(
      "---\r\nname: tone\r\ndescription: d\r\nx: y\r\n---\r\n",
    );
    expect(normalizeSkillMd("no frontmatter", "tone")).toBe("no frontmatter");
  });
});

describe("skills/list, skills/get and resources/read", () => {
  const skillMd = encode("---\nname: tone\ndescription: Sets the tone.\n---\nBody\n");
  const binary = new Uint8Array([0xff, 0xfe, 0x00]);
  const bom = encode("\uFEFFwith bom");

  const files = { "SKILL.md": skillMd, "data.bin": binary, "refs/bom.txt": bom };

  function snapshot(
    packageId: string,
    definition: "published" | "draft",
    stored: Record<string, Uint8Array> = files,
  ): SkillRead {
    return {
      packageId,
      version: definition === "draft" ? null : "1.0.0",
      integrity: definition === "draft" ? null : "sha256-a",
      definition,
      readSnapshot: async () => ({
        files: stored,
        snapshotId: "s",
        lockVersion: definition === "draft" ? 7 : null,
      }),
    };
  }

  function server(overrides: Partial<Fixture> = {}) {
    const unservable: string[] = [];
    const ctx: Fixture = {
      spaceIds: [SPACE],
      listActiveSkills: async () => placed("@acme/tone", "@acme/hidden"),
      readSkill: async (_spaceId, packageId, definition) => {
        if (packageId === "@acme/hidden") throw forbidden("no");
        return snapshot(packageId, definition);
      },
      logUnservable: (event) => unservable.push(event.packageId),
      cache: createServedSkillCache(1024 * 1024),
      ...overrides,
    };
    return { ...buildSkillServer(ctx), unservable };
  }

  async function pair(s: ReturnType<typeof server>) {
    return createInProcessPair([], {
      resources: { read: (uri) => s.read(uri) },
      skills: s.provider,
    });
  }

  it("lists what the caller may read, every digest verifiable against resources/read", async () => {
    const s = server();
    const p = await pair(s);
    try {
      const list = await p.client.request({ method: "skills/list", params: {} }, ResultSchema);
      const skills = list.skills as SkillEntry[];
      expect(skills.map((entry) => entry.uri)).toEqual(["skill://spc_1/acme/tone/tone/SKILL.md"]);
      const [entry] = skills;
      expect(entry!.frontmatter).toEqual({
        name: "tone",
        description: "Sets the tone.",
        metadata: { version: "1.0.0" },
      });
      for (const resource of entry!.resources) {
        const read = await p.client.readResource({ uri: resource.uri });
        const content = read.contents[0]!;
        const bytes =
          "text" in content
            ? encode(content.text as string)
            : new Uint8Array(Buffer.from(content.blob as string, "base64"));
        expect(sha256(bytes)).toBe(resource.digest);
        expect(bytes.byteLength).toBe(resource.size);
      }
      const [md] = (await p.client.readResource({ uri: entry!.uri })).contents;
      const text = (md as { text?: unknown } | undefined)?.text;
      expect(typeof text).toBe("string");
      expect(parseSkillFrontmatter(String(text)).fields).toEqual(entry!.frontmatter);
    } finally {
      await p.close();
    }
  });

  it("lists the drafts the caller may read at their @draft URIs, without a version", async () => {
    const definitions: string[] = [];
    const s = server({
      listActiveSkills: async (definition) => {
        definitions.push(definition);
        return placed("@acme/tone", "@acme/hidden");
      },
    });
    const drafts = await s.list("draft");
    expect(definitions).toEqual(["draft"]);
    expect(drafts.map((entry) => entry.uri)).toEqual([
      "skill://spc_1/acme/tone@draft/tone/SKILL.md",
    ]);
    expect(drafts[0]!.frontmatter.metadata).toBeUndefined();
  });

  it("serves an unlisted draft by its @draft URI through skills/get, with its lock_version", async () => {
    const s = server();
    const p = await pair(s);
    try {
      const uri = "skill://spc_1/acme/tone@draft/tone/SKILL.md";
      const get = await p.client.request({ method: "skills/get", params: { uri } }, ResultSchema);
      const skill = get.skill as SkillEntry;
      expect(skill.uri).toBe(uri);
      expect(skill._meta).toEqual({ [SKILL_LOCK_VERSION_META_KEY]: 7 });
    } finally {
      await p.close();
    }
  });

  it("lists the drafts on skills/list when the request _meta names them, each with its lock_version", async () => {
    const definitions: string[] = [];
    const s = server({
      listActiveSkills: async (definition) => {
        definitions.push(definition);
        return placed("@acme/tone");
      },
    });
    const p = await pair(s);
    const list = (meta?: Record<string, unknown>) =>
      p.client.request(
        { method: "skills/list", params: meta ? { _meta: meta } : {} },
        ResultSchema,
      );
    try {
      const drafts = (await list({ [SKILL_DEFINITION_META_KEY]: "draft" })).skills as SkillEntry[];
      expect(drafts).toEqual(await s.list("draft"));
      expect(drafts.map((entry) => [entry.uri, entry._meta])).toEqual([
        ["skill://spc_1/acme/tone@draft/tone/SKILL.md", { [SKILL_LOCK_VERSION_META_KEY]: 7 }],
      ]);
      const published = (await list({ [SKILL_DEFINITION_META_KEY]: "published" }))
        .skills as SkillEntry[];
      expect(published.map((entry) => [entry.uri, entry._meta])).toEqual([
        ["skill://spc_1/acme/tone/tone/SKILL.md", undefined],
      ]);
      expect(definitions).toEqual(["draft", "draft", "published"]);
      const refused = await list({ [SKILL_DEFINITION_META_KEY]: "latest" }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(refused).toMatchObject({ code: -32602 });
    } finally {
      await p.close();
    }
  });

  it("refuses a refused, mismatched, other-space or unservable skill", async () => {
    const s = server({
      readSkill: async (_spaceId, packageId, definition) =>
        packageId === "@acme/big"
          ? snapshot(packageId, definition, {})
          : packageId === "@acme/pinned"
            ? snapshot(packageId, "draft")
            : null,
      listActiveSkills: async () => placed("@acme/big", "@acme/pinned", "@acme/gone"),
    });
    const p = await pair(s);
    try {
      const list = await p.client.request({ method: "skills/list", params: {} }, ResultSchema);
      expect(list.skills).toEqual([]);
      expect(s.unservable).toEqual(["@acme/big"]);
      for (const uri of [
        "skill://spc_1/acme/gone/tone/SKILL.md",
        "skill://spc_1/acme/pinned/tone/SKILL.md",
        "skill://spc_2/acme/tone/tone/SKILL.md",
        "skill://spc_1/acme/big/tone/SKILL.md",
      ]) {
        const err = await p.client
          .request({ method: "skills/get", params: { uri } }, ResultSchema)
          .then(
            () => undefined,
            (e: unknown) => e,
          );
        expect(err).toMatchObject({ code: -32602 });
        const readErr = await p.client.readResource({ uri }).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(readErr).toBeInstanceOf(ResourceNotFoundError);
      }
    } finally {
      await p.close();
    }
  });

  it("lists and reads every space reached, each with its own read", async () => {
    const reads: string[] = [];
    const s = server({
      spaceIds: [SPACE, "spc_2"],
      listActiveSkills: async () => [
        ...placed("@acme/tone"),
        { spaceId: "spc_2", packageId: "@acme/voice" },
      ],
      readSkill: async (spaceId, packageId, definition) => {
        reads.push(`${spaceId} ${packageId}`);
        return spaceId === "spc_2" && packageId === "@acme/tone"
          ? null
          : snapshot(packageId, definition);
      },
    });
    const p = await pair(s);
    try {
      const list = await p.client.request({ method: "skills/list", params: {} }, ResultSchema);
      expect((list.skills as SkillEntry[]).map((entry) => entry.uri)).toEqual([
        "skill://spc_1/acme/tone/tone/SKILL.md",
        "skill://spc_2/acme/voice/tone/SKILL.md",
      ]);
      expect(reads).toEqual(["spc_1 @acme/tone", "spc_2 @acme/voice"]);
      const read = await p.client.readResource({ uri: "skill://spc_2/acme/voice/tone/SKILL.md" });
      expect(read.contents).toHaveLength(1);
      // A skill readable in one space is not readable through another space's URI.
      const err = await p.client
        .readResource({ uri: "skill://spc_2/acme/tone/tone/SKILL.md" })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(ResourceNotFoundError);
      expect(reads.at(-1)).toBe("spc_2 @acme/tone");
    } finally {
      await p.close();
    }
  });

  it("lists a package active in several spaces once, at the first space that serves it", async () => {
    const reads: string[] = [];
    const s = server({
      spaceIds: [SPACE, "spc_2", "spc_3"],
      listActiveSkills: async () => [
        ...placed("@acme/tone", "@acme/voice"),
        { spaceId: "spc_2", packageId: "@acme/tone" },
        { spaceId: "spc_2", packageId: "@acme/voice" },
        { spaceId: "spc_3", packageId: "@acme/voice" },
        { spaceId: "spc_3", packageId: "@acme/mood" },
      ],
      readSkill: async (spaceId, packageId, definition) => {
        reads.push(`${spaceId} ${packageId}`);
        // `@acme/voice` is refused in spc_1, readable in spc_2 and spc_3.
        if (packageId === "@acme/voice" && spaceId === SPACE) throw forbidden("no");
        return snapshot(packageId, definition);
      },
    });
    const listed = await s.list("published");
    expect(listed.map((entry) => entry.uri)).toEqual([
      "skill://spc_1/acme/tone/tone/SKILL.md",
      "skill://spc_2/acme/voice/tone/SKILL.md",
      "skill://spc_3/acme/mood/tone/SKILL.md",
    ]);
    // No space of a package is read past the one that served it.
    expect(reads.sort()).toEqual([
      "spc_1 @acme/tone",
      "spc_1 @acme/voice",
      "spc_2 @acme/voice",
      "spc_3 @acme/mood",
    ]);
    // A subset lists that subset's skills, deduplicated the same way.
    expect((await s.list("published", ["spc_2", "spc_3"])).map((entry) => entry.uri)).toEqual([
      "skill://spc_2/acme/tone/tone/SKILL.md",
      "skill://spc_2/acme/voice/tone/SKILL.md",
      "skill://spc_3/acme/mood/tone/SKILL.md",
    ]);
    // The URI of a space whose copy is not listed still reads it there.
    for (const uri of [
      "skill://spc_2/acme/tone/tone/SKILL.md",
      "skill://spc_3/acme/voice/tone/SKILL.md",
    ]) {
      expect((await s.entry(uri))?.uri).toBe(uri);
      expect(await s.file(uri)).not.toBeNull();
      expect(await s.skillFiles(uri)).not.toBeNull();
    }
  });

  it("refuses an archive of skills over the byte limit together, each of which fits alone", async () => {
    const reads: string[] = [];
    const s = server({
      readSkill: async (_spaceId, packageId, definition) => {
        reads.push(packageId);
        return snapshot(packageId, definition, {
          "SKILL.md": files["SKILL.md"]!,
          "data.bin": new Uint8Array(SKILL_MAX_TOTAL_BYTES * 0.6),
        });
      },
    });
    const uris = ["one", "two", "three"].map(
      (name) => `skill://${SPACE}/acme/${name}/tone/SKILL.md`,
    );
    expect(Object.keys(await s.archiveFiles([uris[0]!])).sort()).toEqual([
      "acme/one/tone/SKILL.md",
      "acme/one/tone/data.bin",
    ]);
    reads.length = 0;
    const err = await s.archiveFiles(uris).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ status: 413, code: "payload_too_large" });
    // Reading stops at the skill that crosses the limit.
    expect(reads).toEqual(["@acme/one", "@acme/two"]);
  });

  it("falls through a space whose copy is unknown or a changed injected draft", async () => {
    const changed = conflict("injected_draft_changed", "The draft of '@acme/tone' changed.");
    const s = server({
      spaceIds: [SPACE, "spc_3", "spc_4"],
      listActiveSkills: async () =>
        [SPACE, "spc_3", "spc_4"].map((spaceId) => ({ spaceId, packageId: "@acme/tone" })),
      readSkill: async (spaceId, packageId, definition) => {
        if (spaceId === SPACE) return null;
        if (spaceId === "spc_3") {
          return {
            ...snapshot(packageId, definition),
            readSnapshot: () => Promise.reject(changed),
          };
        }
        return snapshot(packageId, definition);
      },
    });
    expect((await s.list("draft")).map((entry) => entry.uri)).toEqual([
      "skill://spc_4/acme/tone@draft/tone/SKILL.md",
    ]);
    expect(s.unservable).toEqual([]);
  });

  it("refuses a URI whose name segment is not the served name", async () => {
    const s = server();
    const p = await pair(s);
    try {
      const err = await p.client
        .readResource({ uri: "skill://spc_1/acme/tone/other/SKILL.md" })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(ResourceNotFoundError);
    } finally {
      await p.close();
    }
  });
});

describe("the served skill cache", () => {
  const TONE = "skill://spc_1/acme/tone/tone/SKILL.md";
  const DRAFT = "skill://spc_1/acme/tone@draft/tone/SKILL.md";
  const skillMd = encode("---\nname: tone\ndescription: Sets the tone.\n---\nBody\n");

  /** A skill server whose file reads are counted, over `cache`. */
  function counted(
    cache = createServedSkillCache(1024 * 1024),
    readSkill?: ServedSkillsContext["readSkill"],
  ) {
    const fileReads: string[] = [];
    const server = buildSkillServer({
      spaceIds: [SPACE],
      listActiveSkills: async () => placed("@acme/tone"),
      readSkill:
        readSkill ??
        (async (_spaceId, packageId, definition) => ({
          packageId,
          version: definition === "draft" ? null : "1.0.0",
          integrity: definition === "draft" ? null : "sha256-a",
          definition,
          readSnapshot: async () => {
            fileReads.push(definition);
            return {
              files: { "SKILL.md": skillMd },
              snapshotId: "s",
              lockVersion: definition === "draft" ? 7 : null,
            };
          },
        })),
      logUnservable: () => {},
      cache,
    });
    return { server, fileReads, cache };
  }

  /** `skills/get` of `uri` over a real MCP client of `server`. */
  async function getOverMcp(server: ReturnType<typeof buildSkillServer>, uri: string) {
    const p = await createInProcessPair([], {
      resources: { read: (u) => server.read(u) },
      skills: server.provider,
    });
    try {
      return await p.client.request({ method: "skills/get", params: { uri } }, ResultSchema);
    } finally {
      await p.close();
    }
  }

  it("serves a published version from the cache on the next call, without reading its files", async () => {
    const { server, fileReads } = counted();
    const listed = await server.list("published");
    const read = await server.read(TONE);
    expect((await getOverMcp(server, TONE)).skill).toEqual(listed[0]!);
    expect(read.contents).toHaveLength(1);
    expect(fileReads).toEqual(["published"]);
  });

  it("shares concurrent archive reads across spaces and retries a failed read", async () => {
    let reads = 0;
    const spaces = [SPACE, "spc_2"];
    const ctx: Fixture = {
      cache: createServedSkillCache(1024),
      spaceIds: spaces,
      listActiveSkills: async () => spaces.map((spaceId) => ({ spaceId, packageId: "@acme/tone" })),
      readSkill: async () => ({
        packageId: "@acme/tone",
        version: "1.0.0",
        integrity: "sha256-a",
        definition: "published",
        readSnapshot: async () => {
          if (++reads === 1) throw new Error("storage unavailable");
          return { files: { "SKILL.md": skillMd }, lockVersion: null, snapshotId: "s" };
        },
      }),
      logUnservable: () => {},
    };
    const server = buildSkillServer(ctx);
    await expect(server.list("published")).rejects.toThrow("storage unavailable");
    // Cold cache: both spaces' reads of the one archive share a single read.
    const other = TONE.replace(SPACE, "spc_2");
    const [inFirst, inOther] = await Promise.all([server.entry(TONE), server.entry(other)]);
    expect([inFirst?.uri, inOther?.uri]).toEqual([TONE, other]);
    expect(reads).toBe(2);
    expect((await server.list("published")).map((entry) => entry.uri)).toEqual([TONE]);
    expect(reads).toBe(2);
  });

  it("reads again an archive published again under the same version", async () => {
    const cache = createServedSkillCache(1024 * 1024);
    const fileReads: string[] = [];
    const republished =
      (integrity: string): ServedSkillsContext["readSkill"] =>
      async (_spaceId, packageId) => ({
        packageId,
        version: "1.0.0",
        integrity,
        definition: "published",
        readSnapshot: async () => {
          fileReads.push(integrity);
          return { files: { "SKILL.md": skillMd }, snapshotId: "s", lockVersion: null };
        },
      });
    await counted(cache, republished("sha256-a")).server.read(TONE);
    await counted(cache, republished("sha256-b")).server.read(TONE);
    expect(fileReads).toEqual(["sha256-a", "sha256-b"]);
  });

  it("reads a draft on every call, never from the cache", async () => {
    const { server, fileReads } = counted();
    await server.read(DRAFT);
    await server.read(DRAFT);
    await getOverMcp(server, DRAFT);
    expect(fileReads).toEqual(["draft", "draft", "draft"]);
  });

  it("gives nothing to a caller the access rule refuses, even with the skill cached", async () => {
    const cache = createServedSkillCache(1024 * 1024);
    const { server: allowed } = counted(cache);
    await allowed.list("published");
    const { server: refused } = counted(cache, async () => null);
    expect(await refused.list("published")).toEqual([]);
    expect(await refused.skillFiles(TONE)).toBeNull();
    const err = await refused.read(TONE).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ResourceNotFoundError);
  });

  it("evicts the least recently used skill past its byte budget, and keeps none larger than it", async () => {
    const skill = (bytes: number): ServedSkill => ({
      name: "tone",
      frontmatter: { name: "tone", description: "d" },
      files: { "SKILL.md": new Uint8Array(bytes) },
      resources: [],
    });
    const cache = createServedSkillCache(10);
    const reads: string[] = [];
    const load = (key: string, bytes = 4) =>
      cache.load(key, async () => {
        reads.push(key);
        return skill(bytes);
      });
    for (const key of ["a", "b", "a", "c", "a", "c"]) await load(key);
    await load("big", 11);
    await load("big", 11);
    await load("a");
    await load("b");
    expect(reads).toEqual(["a", "b", "c", "big", "big", "b"]);
  });
});

describe("a draft the chat turn injected that changed since", () => {
  it("answers skills/get and resources/read with the explicit conflict, not a not-found", async () => {
    const uri = "skill://spc_1/acme/tone@draft/tone/SKILL.md";
    const changed = conflict("injected_draft_changed", "The draft of '@acme/tone' changed.");
    const server = buildSkillServer({
      spaceIds: [SPACE],
      listActiveSkills: async () => [],
      readSkill: async (_spaceId, packageId, definition) => ({
        packageId,
        version: null,
        integrity: null,
        definition,
        readSnapshot: () => Promise.reject(changed),
      }),
      logUnservable: () => {},
      cache: createServedSkillCache(1024),
    });
    const p = await createInProcessPair([], {
      resources: { read: (u) => server.read(u) },
      skills: server.provider,
    });
    try {
      const getErr = await p.client
        .request({ method: "skills/get", params: { uri } }, ResultSchema)
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      const readErr = await p.client.readResource({ uri }).then(
        () => undefined,
        (e: unknown) => e,
      );
      for (const err of [getErr, readErr]) {
        expect(err).toMatchObject({ code: -32600 });
        expect(String((err as Error).message)).toContain("The draft of '@acme/tone' changed.");
      }
    } finally {
      await p.close();
    }
  });

  it("is left out of skills/list, which lists the other skills", async () => {
    const changed = conflict("injected_draft_changed", "The draft of '@acme/tone' changed.");
    const server = buildSkillServer({
      spaceIds: [SPACE],
      listActiveSkills: async () => placed("@acme/tone", "@acme/other"),
      readSkill: async (_spaceId, packageId, definition) => ({
        packageId,
        version: null,
        integrity: null,
        definition,
        readSnapshot: () =>
          packageId === "@acme/tone"
            ? Promise.reject(changed)
            : Promise.resolve({
                files: { "SKILL.md": encode("---\nname: other\ndescription: Other.\n---\n") },
                snapshotId: "s",
                lockVersion: 3,
              }),
      }),
      logUnservable: () => {},
      cache: createServedSkillCache(1024),
    });
    const p = await createInProcessPair([], {
      resources: { read: (u) => server.read(u) },
      skills: server.provider,
    });
    try {
      const listed = await p.client.request(
        { method: "skills/list", params: { _meta: { [SKILL_DEFINITION_META_KEY]: "draft" } } },
        ResultSchema,
      );
      expect((listed.skills as SkillEntry[]).map((entry) => entry.uri)).toEqual([
        "skill://spc_1/acme/other@draft/other/SKILL.md",
      ]);
    } finally {
      await p.close();
    }
  });
});

describe("a read failure that is not an access refusal", () => {
  it("propagates as an error, never as a skill not found", async () => {
    const server = buildSkillServer({
      spaceIds: [SPACE],
      listActiveSkills: async () => placed("@acme/tone"),
      readSkill: async () => {
        throw new Error("storage unreachable");
      },
      logUnservable: () => {},
      cache: createServedSkillCache(1024),
    });
    const p = await createInProcessPair([], {
      resources: { read: (u) => server.read(u) },
      skills: server.provider,
    });
    try {
      const uri = "skill://spc_1/acme/tone/tone/SKILL.md";
      const failure = (call: Promise<unknown>): Promise<unknown> =>
        call.then(
          () => undefined,
          (e: unknown) => e,
        );
      const failures = await Promise.all([
        failure(p.client.request({ method: "skills/list", params: {} }, ResultSchema)),
        failure(p.client.request({ method: "skills/get", params: { uri } }, ResultSchema)),
        failure(p.client.readResource({ uri })),
      ]);
      for (const err of failures) {
        expect(String((err as Error | undefined)?.message)).toContain("storage unreachable");
      }
    } finally {
      await p.close();
    }
  });
});
