// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codeSyncCommand } from "../src/commands/code-sync.ts";
import { getDataDir, getProfile, updateProfile } from "../src/lib/config.ts";
import { getStatePath } from "../src/lib/skills-sync/state.ts";
import {
  installFakeKeyring,
  seedLoggedInProfile,
  useTempConfigHome,
  type FakeKeyringInstall,
} from "./helpers/auth-fixture.ts";
import { createMemoryIO } from "./helpers/memory-io.ts";
import { CommandExit } from "../src/lib/io.ts";
import {
  ARCHIVE_PATH,
  createSkillServer,
  skillMd,
  type SkillFixture,
} from "./helpers/skills-server.ts";

const configHome = useTempConfigHome("appstrate-multi-context-config-");
const originalFetch = globalThis.fetch;
const originalHome = process.env.HOME;
const originalDataHome = process.env.XDG_DATA_HOME;
let keyring: FakeKeyringInstall;
let directory: string;

beforeEach(async () => {
  await configHome.setup();
  keyring = installFakeKeyring();
  directory = await mkdtemp(join(tmpdir(), "appstrate-multi-context-"));
  process.env.HOME = join(directory, "home");
  process.env.XDG_DATA_HOME = join(directory, "data");
  await seedLoggedInProfile("default", { orgId: "org_1", spaceId: "spc_active" });
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  keyring.restore();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalDataHome;
  await configHome.teardown();
  await rm(directory, { recursive: true, force: true });
});

const pluginRoot = (): string => join(getDataDir(), "claude-plugin");
const SPACES = [
  { id: "spc_active", name: "Active" },
  { id: "spc_library", name: "Library" },
  { id: "spc_closed", name: "Closed" },
];

/**
 * `memberships` is the space → package attribution (`space_packages`), and
 * `listed` is what `GET /api/spaces` answers for this principal — the two
 * halves the real API keeps apart. Default: every space named in `memberships`.
 *
 * Being LISTED is not being able to use it: `isSpaceVisibleTo` also returns a
 * `closed` space an org member never joined, so they can ask to be added, and
 * `unjoined` models exactly that — listed with `access: "none"`, every
 * space-scoped read of it refused 403, as the real server does.
 */
function installSpaces(
  fixtures: SkillFixture[],
  memberships: Record<string, string[]>,
  options: {
    failingList?: { spaceId: string; status: 422 | 503 };
    duplicateNames?: boolean;
    seen?: string[];
    reachable?: string[];
    /** Listed with `access: "none"` — visible, not enterable. */
    unjoined?: string[];
    /** Listed as a member, but with a space role that lacks `skills:read`. */
    withoutSkillsRead?: string[];
  } = {},
) {
  const server = createSkillServer(fixtures);
  server.install();
  const serve = globalThis.fetch;
  // What a space-scoped route answers when the header names a space this
  // caller cannot use: `applySpacePermissions` first, then the route guard.
  const refuse = (spaceId: string): Response | null => {
    if (options.unjoined?.includes(spaceId)) {
      return Response.json(
        { code: "not_a_space_member", message: `You are not a member of space '${spaceId}'` },
        { status: 403 },
      );
    }
    if (options.withoutSkillsRead?.includes(spaceId)) {
      return Response.json(
        { code: "forbidden", message: "Insufficient permissions: skills:read required" },
        { status: 403 },
      );
    }
    return null;
  };
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    const spaceId = new Headers(init?.headers).get("X-Space-Id") ?? "";
    if (url.pathname === "/api/spaces") {
      const listed = options.reachable ?? Object.keys(memberships);
      return Response.json({
        data: SPACES.filter((space) => listed.includes(space.id)).map((space) => {
          const member = !options.unjoined?.includes(space.id);
          return {
            ...space,
            name: options.duplicateNames ? "Duplicate" : space.name,
            access: member ? "member" : "none",
            permissions:
              member && !options.withoutSkillsRead?.includes(space.id) ? ["skills:read"] : [],
          };
        }),
      });
    }
    const refusal = refuse(spaceId);
    if (refusal) return refusal;
    if (url.pathname === "/api/packages/skills/served") {
      if (options.failingList?.spaceId === spaceId)
        return Response.json(
          options.failingList.status === 422
            ? {
                code: "version_artifact_unavailable",
                detail: "Published skill has no readable archive",
              }
            : { message: "Unavailable" },
          { status: options.failingList.status },
        );
      // The space's list holds the skills attributed to it, at their URIs in it.
      const listed = (await (await serve(input, init)).json()) as { data: { uri: string }[] };
      return Response.json({
        object: "list",
        data: listed.data.filter((entry) =>
          (memberships[spaceId] ?? []).includes(packageOf(entry.uri)),
        ),
        hasMore: false,
      });
    }
    if (url.pathname === ARCHIVE_PATH) {
      const { uris } = JSON.parse(String(init?.body)) as { uris: string[] };
      // A URI of another space, or a skill not attributed to this one, is not readable here.
      const readable = uris.filter(
        (uri) =>
          uri.startsWith(`skill://${spaceId}/`) && memberships[spaceId]?.includes(packageOf(uri)),
      );
      options.seen?.push(...readable.map((uri) => `${spaceId}:${uri}`));
      if (readable.length < uris.length) {
        return Response.json({ message: "Not found" }, { status: 404 });
      }
    }
    return serve(input, init);
  }) as typeof fetch;
  return server;
}

/** The package id a `skill://<space>/<scope>/<package-name>[@draft]/…` URI names. */
function packageOf(uri: string): string {
  const [, , , scope, packageSegment] = uri.split("/");
  return `@${scope}/${packageSegment!.replace(/@draft$/, "")}`;
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      for (const [path, content] of Object.entries(await snapshot(join(root, entry.name)))) {
        result[`${entry.name}/${path}`] = content;
      }
    } else {
      result[entry.name] = await readFile(join(root, entry.name), "utf8");
    }
  }
  return result;
}

describe("multi-space skill distribution regressions", () => {
  it("reads the draft list and the draft files in their source space", async () => {
    const seen: string[] = [];
    const server = installSpaces(
      [
        {
          id: "@acme/library",
          skillMd: skillMd("library"),
          draft: { files: { "references/detail.md": "Library-only draft reference" } },
        },
      ],
      { spc_library: ["@acme/library"] },
      { seen },
    );

    await codeSyncCommand(
      { target: ["claude-plugin"], space: ["spc_library"], source: "draft" },
      createMemoryIO().io,
    );

    expect(server.draftDownloads()).toBe(1);
    // Each skill is named by its SKILL.md URI.
    expect(seen).toEqual(["spc_library:skill://spc_library/acme/library@draft/library/SKILL.md"]);
    expect(await readFile(join(pluginRoot(), "skills/library/references/detail.md"), "utf8")).toBe(
      "Library-only draft reference",
    );
    const mcp = JSON.parse(await readFile(join(pluginRoot(), ".mcp.json"), "utf8"));
    expect(mcp.mcpServers.appstrate.url).toEndWith("/api/mcp/o/org_1");
    expect((await getProfile("default"))?.spaceId).toBe("spc_active");
  });

  it.each([422, 503] as const)(
    "preserves files and ledger when a selected catalogue returns %i",
    async (status) => {
      const fixtures = [
        {
          id: "@acme/retained",
          skillMd: skillMd("retained"),
          extraFiles: { "references/guide.md": "Keep the installed guide" },
        },
      ];
      installSpaces(fixtures, { spc_active: ["@acme/retained"] });
      await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
      const before = await snapshot(pluginRoot());
      expect(before["skills/retained/references/guide.md"]).toBe("Keep the installed guide");
      const ledger = await readFile(getStatePath(), "utf8");
      installSpaces(
        fixtures,
        { spc_active: [], spc_library: [] },
        {
          failingList: { spaceId: "spc_library", status },
        },
      );
      const { io, stdout } = createMemoryIO();

      await expect(
        codeSyncCommand(
          { target: ["claude-plugin"], space: ["spc_active", "spc_library"], printPath: true },
          io,
        ),
      ).rejects.toBeInstanceOf(CommandExit);

      expect(stdout()).toBe("");
      expect(await snapshot(pluginRoot())).toEqual(before);
      expect(await readFile(getStatePath(), "utf8")).toBe(ledger);
    },
  );

  it("removes only exclusive skills when a configured space is removed", async () => {
    const server = installSpaces(
      [
        { id: "@acme/shared", skillMd: skillMd("shared") },
        { id: "@acme/exclusive", skillMd: skillMd("exclusive") },
      ],
      { spc_active: ["@acme/shared"], spc_library: ["@acme/shared", "@acme/exclusive"] },
    );
    await updateProfile("default", { syncSpaces: ["spc_active", "spc_library"] });
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    expect(server.downloads()).toBe(2);

    await updateProfile("default", { syncSpaces: ["spc_active"] });
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);

    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual(["shared"]);
    expect(server.downloads()).toBe(2);
    expect((await getProfile("default"))?.syncSpaces).toEqual(["spc_active"]);
  });

  it("rejects ambiguous names without altering the installed plugin or ledger", async () => {
    const fixtures = [{ id: "@acme/retained", skillMd: skillMd("retained") }];
    installSpaces(
      fixtures,
      { spc_active: ["@acme/retained"], spc_library: [] },
      { duplicateNames: true },
    );
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    const before = await snapshot(pluginRoot());
    const ledger = await readFile(getStatePath(), "utf8");
    const { io, stderr, stdout } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin"], space: ["Duplicate"], printPath: true }, io),
    ).rejects.toBeInstanceOf(CommandExit);

    expect(stderr()).toMatch(/ambiguous/i);
    expect(stdout()).toBe("");
    expect(await snapshot(pluginRoot())).toEqual(before);
    expect(await readFile(getStatePath(), "utf8")).toBe(ledger);
  });
});

describe("multi-space skill distribution — access decides the sources", () => {
  const TWO_SPACES = [
    { id: "@acme/active-only", skillMd: skillMd("active-only") },
    { id: "@acme/library-only", skillMd: skillMd("library-only") },
    { id: "@acme/shared", skillMd: skillMd("shared") },
  ];
  const BOTH = {
    spc_active: ["@acme/active-only", "@acme/shared"],
    spc_library: ["@acme/library-only", "@acme/shared"],
  };

  it("installs the union of every reachable space, downloading a shared package once", async () => {
    const server = installSpaces(TWO_SPACES, BOTH);

    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);

    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual([
      "active-only",
      "library-only",
      "shared",
    ]);
    // `@acme/shared` is one org package attributed to both spaces.
    expect(server.downloads()).toBe(3);
  });

  it("picks up a newly reachable space, and drops one that is taken away", async () => {
    installSpaces(TWO_SPACES, BOTH, { reachable: ["spc_active"] });
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual(["active-only", "shared"]);

    installSpaces(TWO_SPACES, BOTH);
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual([
      "active-only",
      "library-only",
      "shared",
    ]);

    // Access revoked: the exclusive skill goes, the shared one stays because
    // the other space still supplies it.
    installSpaces(TWO_SPACES, BOTH, { reachable: ["spc_active"] });
    const { io, stderr } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual(["active-only", "shared"]);
    expect(stderr()).not.toMatch(/not accessible/);
  });

  it("syncs the spaces that live when the pinned space died, without a word about the pin", async () => {
    installSpaces(TWO_SPACES, BOTH, { reachable: ["spc_library"] });
    const { io, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect(stderr()).not.toMatch(/pinned/i);
    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual([
      "library-only",
      "shared",
    ]);
    const mcp = JSON.parse(await readFile(join(pluginRoot(), ".mcp.json"), "utf8"));
    expect(mcp.mcpServers.appstrate.url).toEndWith("/api/mcp/o/org_1");
  });

  // A space the org lists so a member can ASK to join it (`closed`,
  // `access: "none"`) used to become a skill source, and its 403 failed the
  // whole run — every session, for anyone whose org has one.
  const CLOSED_SPACES = [...TWO_SPACES, { id: "@acme/closed-only", skillMd: skillMd("closed") }];
  const WITH_CLOSED = { ...BOTH, spc_closed: ["@acme/closed-only"] };

  it("ignores a listed space this member never joined and syncs the rest", async () => {
    installSpaces(CLOSED_SPACES, WITH_CLOSED, { unjoined: ["spc_closed"] });
    const { io, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual([
      "active-only",
      "library-only",
      "shared",
    ]);
    expect(stderr()).not.toMatch(/not_a_space_member|403/);
  });

  it("treats a member space whose role lacks skills:read as no source at all", async () => {
    installSpaces(CLOSED_SPACES, WITH_CLOSED, { withoutSkillsRead: ["spc_closed"] });
    const { io, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual([
      "active-only",
      "library-only",
      "shared",
    ]);
    expect(stderr()).not.toMatch(/Insufficient permissions|403/);
  });

  it("skips a configured sync space that is listed but not joined, and says why", async () => {
    installSpaces(CLOSED_SPACES, WITH_CLOSED, { unjoined: ["spc_closed"] });
    await updateProfile("default", { syncSpaces: ["spc_active", "spc_closed"] });
    const { io, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect(stderr()).toContain('Configured sync space "spc_closed" cannot supply skills');
    expect(stderr()).toContain("you are not a member of it");
    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual(["active-only", "shared"]);
  });

  it("fails an explicit --space naming a space this member never joined", async () => {
    installSpaces(CLOSED_SPACES, WITH_CLOSED, { unjoined: ["spc_closed"] });
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    const before = await snapshot(pluginRoot());
    const ledger = await readFile(getStatePath(), "utf8");
    const { io, stderr, stdout } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin"], space: ["spc_closed"], printPath: true }, io),
    ).rejects.toBeInstanceOf(CommandExit);

    // Distinct from "no space matches": the id IS listed, it just cannot be used.
    expect(stderr()).toContain("cannot supply skills: you are not a member of it");
    expect(stderr()).not.toMatch(/No space matches/);
    expect(stdout()).toBe("");
    expect(await snapshot(pluginRoot())).toEqual(before);
    expect(await readFile(getStatePath(), "utf8")).toBe(ledger);
  });

  it("fails an explicit --space naming that space by name too", async () => {
    installSpaces(CLOSED_SPACES, WITH_CLOSED, { unjoined: ["spc_closed"] });
    const { io, stderr } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin"], space: ["Closed"] }, io),
    ).rejects.toBeInstanceOf(CommandExit);

    expect(stderr()).toContain('Space "Closed" (spc_closed) cannot supply skills');
  });

  it("drops a pinned space that is listed but not joined, like any other", async () => {
    installSpaces(CLOSED_SPACES, WITH_CLOSED, { unjoined: ["spc_active"] });
    const { io, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect(stderr()).not.toMatch(/pinned/i);
    // The pin supplies nothing; the spaces this member did join do.
    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual([
      "closed",
      "library-only",
      "shared",
    ]);
  });

  // #1363: a malformed `syncSpaces` no longer breaks `readConfig`, so the one
  // command that reads the list is the one command that has to refuse it —
  // rather than silently syncing every space it can reach.
  it("fails the sync when the configured syncSpaces is malformed", async () => {
    installSpaces(TWO_SPACES, BOTH);
    await updateProfile("default", { syncSpaces: { invalid: "spc_library" } });
    const { io, stderr } = createMemoryIO();

    await expect(codeSyncCommand({ target: ["claude-plugin"] }, io)).rejects.toBeInstanceOf(
      CommandExit,
    );

    expect(stderr()).toContain('Invalid syncSpaces for profile "default"');
  });

  it("narrows to syncSpaces, and skips a configured space that access no longer covers", async () => {
    installSpaces(TWO_SPACES, BOTH);
    await updateProfile("default", { syncSpaces: ["spc_library"] });
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual([
      "library-only",
      "shared",
    ]);

    installSpaces(TWO_SPACES, BOTH, { reachable: ["spc_active"] });
    await updateProfile("default", { syncSpaces: ["spc_active", "spc_library"] });
    const { io, stderr } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    // A stored id the grant no longer covers is a note, not a run failure: the
    // spaces that ARE reachable still sync.
    expect(stderr()).toContain('Configured sync space "spc_library" is not accessible');
    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual(["active-only", "shared"]);
  });
});
