// SPDX-License-Identifier: Apache-2.0

/**
 * `appstrate code sync`, end to end minus the network.
 *
 * The command is called directly (commander is not in the loop) with a
 * per-test `createMemoryIO()` sink, a throw-away `XDG_CONFIG_HOME` /
 * `XDG_DATA_HOME`, and a throw-away `HOME` so the shared `~/.agents/skills`
 * and `~/.claude/skills` targets land in a tmpdir instead of the developer's
 * home directory. The last suite alone runs the real `src/cli.ts`, for the
 * commander routing.
 *
 * What is asserted here rather than in the unit suites: the properties that
 * only exist once the pieces are wired — the single stdout line under
 * `--print-path`, "unchanged means no download", and the deletion rule that
 * separates a directory this sync created from one the user wrote by hand.
 */

import { describe, it, expect } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SKILL_ARCHIVE_MAX_SKILLS } from "@appstrate/core/skill-uri";
import { codeSyncCommand } from "../src/commands/code-sync.ts";
import { getDataDir } from "../src/lib/config.ts";
import { deleteTokens } from "../src/lib/keyring.ts";
import { cleanupProfileSkills } from "../src/lib/skills-sync/cleanup.ts";
import { loginFix, switchFix } from "../src/lib/remedy.ts";
import { renderNotice } from "../src/lib/skills-sync/notice.ts";
import {
  getNoticePath,
  getStatePath,
  readSyncState,
  STATE_VERSION,
  writeNotice,
} from "../src/lib/skills-sync/state.ts";
import { seedLoggedInProfile } from "./helpers/auth-fixture.ts";
import { runCli } from "./helpers/isolated-process.ts";
import { createMemoryIO } from "./helpers/memory-io.ts";
import { CommandExit } from "../src/lib/io.ts";
import {
  ARCHIVE_PATH,
  createSkillServer,
  skillMd,
  type SkillFixture,
} from "./helpers/skills-server.ts";
import { exists, pluginRoot, readText, snapshot, useSyncHarness } from "./helpers/sync-harness.ts";

const harness = useSyncHarness("appstrate-cli-skills", "spc_1");
const codexRoot = (): string => join(harness.home(), ".agents", "skills");

const ONE_SKILL: SkillFixture[] = [
  { id: "@acme/pdf-tools", skillMd: skillMd("PDF Tools", "Work with PDFs.") },
];
const TARGET_REQUIRED = "--target is required (repeatable): claude-plugin | codex | claude-user\n";

interface HookOutput {
  systemMessage: string;
  hookSpecificOutput: { hookEventName: string; additionalContext: string };
}

/** The plugin's `SessionStart` hook, run as Claude Code runs it: its command through `sh -c`. */
async function runHook(): Promise<{ exitCode: number | null; stdout: string }> {
  const hooks = JSON.parse(await readText(join(pluginRoot(), "hooks", "hooks.json"))) as {
    hooks: { SessionStart: { matcher: string; hooks: { type: string; command: string }[] }[] };
  };
  const [entry] = hooks.hooks.SessionStart;
  expect(entry?.matcher).toBe("startup");
  expect(entry?.hooks[0]?.type).toBe("command");
  const proc = Bun.spawnSync(["sh", "-c", entry!.hooks[0]!.command]);
  return { exitCode: proc.exitCode, stdout: proc.stdout.toString() };
}

/** What the hook printed, asserting it exited 0 with the shape Claude Code reads. */
async function hookOutput(): Promise<HookOutput> {
  const { exitCode, stdout } = await runHook();
  expect(exitCode).toBe(0);
  const out = JSON.parse(stdout) as HookOutput;
  expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
  return out;
}

const SILENT_HOOK = { exitCode: 0, stdout: "" };
const PLUGIN_UPDATE = "`claude plugin update appstrate@appstrate`";

describe("code sync — claude-plugin target", () => {
  it("writes a complete plugin: manifest without a version, MCP config, README, and one skill dir", async () => {
    createSkillServer(ONE_SKILL).install();
    const { io, stdout } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    const manifest = JSON.parse(
      await readText(join(pluginRoot(), ".claude-plugin", "plugin.json")),
    ) as Record<string, unknown>;
    expect(manifest.name).toBe("appstrate");
    expect(manifest).not.toHaveProperty("version");
    expect(await readText(join(pluginRoot(), ".mcp.json"))).toBe(
      '{\n  "mcpServers": {\n    "appstrate": {\n      "type": "http",\n      "url": "https://app.example.com/api/mcp/o/org_1"\n    }\n  }\n}\n',
    );
    expect(await readText(join(pluginRoot(), "README.md"))).toContain("appstrate code sync");

    const skill = await readText(join(pluginRoot(), "skills", "pdf-tools", "SKILL.md"));
    expect(skill).toContain("name: pdf-tools");
    expect(skill).not.toContain("name: PDF Tools");
    expect(await readdir(join(pluginRoot(), "skills", "pdf-tools"))).toEqual(["SKILL.md"]);
    expect(stdout()).toContain("claude-plugin");
  });

  it("removes a ledger entry the catalogue no longer lists, an agent command's included", async () => {
    createSkillServer(ONE_SKILL).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    // An entry the catalogue cannot produce: a `run-<agent>` directory recorded with a `spaceId`.
    const state = JSON.parse(await readText(getStatePath()));
    state.targets["claude-plugin"].managed["run-report"] = {
      packageId: "@acme/report",
      spaceId: "spc_1",
      version: "1.0.0",
      integrity: "sha256-x",
    };
    await writeFile(getStatePath(), JSON.stringify(state));
    await mkdir(join(pluginRoot(), "skills", "run-report"), { recursive: true });
    await writeFile(
      join(pluginRoot(), "skills", "run-report", "SKILL.md"),
      "---\nname: run-report\n---\n",
    );

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["pdf-tools"]);
    const after = (await readSyncState()).state.targets["claude-plugin"]!.managed;
    expect(Object.keys(after)).toEqual(["pdf-tools"]);
  });

  it("keeps each distinct local edit when a beta.68 ledger retries a failed placement", async () => {
    createSkillServer(ONE_SKILL).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    const ledger = JSON.parse(await readText(getStatePath()));
    ledger.version = 1;
    ledger.targets["claude-plugin"].managed["pdf-tools"].integrity = "sha256-b2xkIHppcA==";
    await writeFile(getStatePath(), JSON.stringify(ledger));
    await writeFile(join(pluginRoot(), "skills/pdf-tools/SKILL.md"), "my edited skill");
    const staging = join(getDataDir(), ".appstrate-staging");
    await writeFile(staging, "blocks placement");
    const sync = () => codeSyncCommand({ target: ["claude-plugin"] }, io);
    await expect(sync()).rejects.toBeInstanceOf(CommandExit);
    const backups = join(getDataDir(), "skills-sync/backups");
    const first = await readdir(backups);
    expect(first).toHaveLength(1);
    await expect(sync()).rejects.toBeInstanceOf(CommandExit);
    expect(await readdir(backups)).toEqual(first);
    await writeFile(join(pluginRoot(), "skills/pdf-tools/SKILL.md"), "my second edit");
    await expect(sync()).rejects.toBeInstanceOf(CommandExit);
    const second = await readdir(backups);
    expect(second).toHaveLength(2);
    expect(
      await Promise.all(
        second.map((dir) => readText(join(backups, dir, "pdf-tools/SKILL.md"))),
      ).then((values) => values.sort()),
    ).toEqual(["my edited skill", "my second edit"]);
    await rm(staging);
    await sync();
    expect(await readText(join(pluginRoot(), "skills/pdf-tools/SKILL.md"))).toContain(
      "name: pdf-tools",
    );
    await sync();
    expect((await readdir(backups)).sort()).toEqual(second.sort());
  });

  it("produces byte-identical bytes when rebuilt from scratch", async () => {
    // Two FULL builds, not "build then no-op": the second run of the old test
    // short-circuited and wrote nothing, so it compared a tree against itself.
    const server = createSkillServer([
      ...ONE_SKILL,
      { id: "@acme/notes", skillMd: skillMd("notes"), extraFiles: { "ref/a.md": "a" } },
    ]);
    server.install();
    const { io } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    const first = await snapshot(pluginRoot());

    await rm(pluginRoot(), { recursive: true, force: true });
    await rm(getStatePath(), { force: true });
    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    const second = await snapshot(pluginRoot());

    expect(second).toEqual(first);
    expect(server.downloads()).toBe(4); // two skills, two full builds
  });

  it("does not re-download a skill whose integrity is unchanged", async () => {
    const server = createSkillServer(ONE_SKILL);
    server.install();
    const { io } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    expect(server.downloads()).toBe(1);

    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    expect(server.downloads()).toBe(1);
  });

  for (const [changed, profile, url] of [
    ["organization", { orgId: "org_2" }, "https://app.example.com/api/mcp/o/org_2"],
    [
      "instance",
      { instance: "https://other.example.com/" },
      "https://other.example.com/api/mcp/o/org_1",
    ],
  ] as const) {
    it(`updates the MCP ${changed} without re-downloading unchanged skills`, async () => {
      const server = createSkillServer(ONE_SKILL);
      server.install();
      await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
      const skillPath = join(pluginRoot(), "skills", "pdf-tools", "SKILL.md");
      const before = await readText(skillPath);
      await seedLoggedInProfile("default", { orgId: "org_1", spaceId: "spc_1", ...profile });
      const { io, stdout } = createMemoryIO();

      await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io);

      expect(JSON.parse(await readText(join(pluginRoot(), ".mcp.json")))).toEqual({
        mcpServers: { appstrate: { type: "http", url } },
      });
      expect(await readText(skillPath)).toBe(before);
      expect(server.downloads()).toBe(1);
      expect(stdout()).toBe(`${pluginRoot()}\n`);
    });
  }

  // The organization's URL reaches every space: the pin is not part of it.
  it("keeps connected plugin bytes unchanged when only the pinned space changes", async () => {
    const server = createSkillServer(ONE_SKILL);
    server.install();
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    const before = await snapshot(pluginRoot());
    const mcpStats = await lstat(join(pluginRoot(), ".mcp.json"));
    await seedLoggedInProfile("default", { orgId: "org_1", spaceId: "spc_2" });

    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);

    expect(await snapshot(pluginRoot())).toEqual(before);
    expect((await lstat(join(pluginRoot(), ".mcp.json"))).ino).toBe(mcpStats.ino);
    expect(
      JSON.parse(await readText(join(pluginRoot(), ".mcp.json"))).mcpServers.appstrate.url,
    ).toBe("https://app.example.com/api/mcp/o/org_1");
    expect(server.downloads()).toBe(1);
  });

  it("keeps connected plugin bytes unchanged when only the login changes", async () => {
    const server = createSkillServer(ONE_SKILL);
    server.install();
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    const before = await snapshot(pluginRoot());
    const mcpStats = await lstat(join(pluginRoot(), ".mcp.json"));
    await seedLoggedInProfile("default", {
      orgId: "org_1",
      spaceId: "spc_1",
      userId: "usr_other",
      email: "other@example.com",
    });

    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);

    expect(await snapshot(pluginRoot())).toEqual(before);
    expect((await lstat(join(pluginRoot(), ".mcp.json"))).ino).toBe(mcpStats.ino);
    expect(server.downloads()).toBe(1);
  });

  it("writes the MCP server even when the connected space has no skills", async () => {
    const server = createSkillServer([]);
    server.install();
    const { io, stdout } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io);

    expect(JSON.parse(await readText(join(pluginRoot(), ".mcp.json")))).toEqual({
      mcpServers: {
        appstrate: {
          type: "http",
          url: "https://app.example.com/api/mcp/o/org_1",
        },
      },
    });
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual([]);
    expect(server.downloads()).toBe(0);
    expect(stdout()).toBe(`${pluginRoot()}\n`);
  });

  it("re-downloads when the published version moves", async () => {
    createSkillServer(ONE_SKILL).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    const bumped = createSkillServer([
      { ...ONE_SKILL[0]!, version: "2.0.0", skillMd: skillMd("PDF Tools", "Now with tables.") },
    ]);
    bumped.install();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect(bumped.downloads()).toBe(1);
    expect(await readText(join(pluginRoot(), "skills", "pdf-tools", "SKILL.md"))).toContain(
      "Now with tables.",
    );
  });

  it("renames a colliding skill and says so on stderr", async () => {
    createSkillServer([
      { id: "@acme/pdf-tools", skillMd: skillMd("pdf-tools") },
      { id: "@other/reports", skillMd: skillMd("pdf-tools") },
    ]).install();
    const { io, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual([
      "other-reports",
      "pdf-tools",
    ]);
    expect(stderr()).toContain('Renamed @other/reports to "other-reports"');

    // The next run keeps the name it holds, without saying so again.
    const again = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, again.io);
    expect(again.stderr()).not.toContain("Renamed");
  });

  it("leaves out a skill with no published version, which the list does not hold", async () => {
    createSkillServer([
      ...ONE_SKILL,
      { id: "@acme/unpublished", skillMd: skillMd("unpublished"), unpublished: true },
    ]).install();
    const { io, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect(stderr()).not.toContain("@acme/unpublished");
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["pdf-tools"]);
  });

  it("reports an integrity mismatch and exits non-zero", async () => {
    createSkillServer([{ ...ONE_SKILL[0]!, corruptDownload: true }]).install();
    const { io, stderr } = createMemoryIO();

    await expect(codeSyncCommand({ target: ["claude-plugin"] }, io)).rejects.toBeInstanceOf(
      CommandExit,
    );
    expect(stderr()).toContain("does not match its served digest");
  });
});

describe("code sync — --print-path", () => {
  it("prints the plugin directory as the only stdout line", async () => {
    createSkillServer([
      ...ONE_SKILL,
      { id: "@acme/broken", skillMd: skillMd("broken"), corruptDownload: true },
    ]).install();
    const { io, stdout, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io);

    expect(stdout()).toBe(`${pluginRoot()}\n`);
    expect(stderr()).toContain("Failed @acme/broken");
  });

  it("refuses to run without the claude-plugin target", async () => {
    const { io, stderr } = createMemoryIO();

    await expect(
      codeSyncCommand({ printPath: true, target: ["codex"] }, io),
    ).rejects.toBeInstanceOf(CommandExit);
    expect(stderr()).toContain("--print-path prints the Claude Code plugin directory");
  });
});

describe("code sync — shared targets", () => {
  it("leaves client MCP configurations untouched for codex and claude-user", async () => {
    const codexConfig = join(harness.home(), ".codex", "config.toml");
    const claudeConfig = join(harness.home(), ".claude.json");
    await mkdir(join(harness.home(), ".codex"), { recursive: true });
    await writeFile(codexConfig, '[mcp_servers.personal]\nurl = "https://mcp.example.com"\n');
    await writeFile(claudeConfig, '{"mcpServers":{"personal":{"url":"https://mcp.example.com"}}}');
    const before = [await readText(codexConfig), await readText(claudeConfig)];
    createSkillServer(ONE_SKILL).install();

    await codeSyncCommand({ target: ["codex", "claude-user"] }, createMemoryIO().io);

    expect([await readText(codexConfig), await readText(claudeConfig)]).toEqual(before);
    expect(await readdir(codexRoot())).toEqual(["pdf-tools"]);
    expect(await readdir(join(harness.home(), ".claude", "skills"))).toEqual(["pdf-tools"]);
    expect(await exists(pluginRoot())).toBe(false);
  });
  it("writes into ~/.agents/skills and leaves a foreign directory alone", async () => {
    const foreign = join(codexRoot(), "my-own-skill");
    await mkdir(foreign, { recursive: true });
    await writeFile(join(foreign, "SKILL.md"), "mine\n");

    createSkillServer(ONE_SKILL).install();
    const { io } = createMemoryIO();

    await codeSyncCommand({ target: ["codex"] }, io);

    expect((await readdir(codexRoot())).sort()).toEqual(["my-own-skill", "pdf-tools"]);
    expect(await readText(join(foreign, "SKILL.md"))).toBe("mine\n");
  });

  it("removes a managed directory when the skill leaves the catalogue, and only that one", async () => {
    const foreign = join(codexRoot(), "my-own-skill");
    createSkillServer([...ONE_SKILL, { id: "@acme/notes", skillMd: skillMd("notes") }]).install();
    const { io } = createMemoryIO();

    await codeSyncCommand({ target: ["codex"] }, io);
    await mkdir(foreign, { recursive: true });
    await writeFile(join(foreign, "SKILL.md"), "mine\n");

    createSkillServer(ONE_SKILL).install();
    await codeSyncCommand({ target: ["codex"] }, io);

    expect((await readdir(codexRoot())).sort()).toEqual(["my-own-skill", "pdf-tools"]);
    expect(await exists(join(codexRoot(), "notes"))).toBe(false);
  });

  it("drops the state entry along with the directory", async () => {
    createSkillServer([...ONE_SKILL, { id: "@acme/notes", skillMd: skillMd("notes") }]).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["codex"] }, io);

    createSkillServer(ONE_SKILL).install();
    await codeSyncCommand({ target: ["codex"] }, io);

    const state = JSON.parse(await readText(getStatePath())) as {
      targets: Record<string, { managed: Record<string, unknown> }>;
    };
    expect(Object.keys(state.targets.codex!.managed)).toEqual(["pdf-tools"]);
  });

  it("re-materializes a skill whose SKILL.md was deleted but whose directory survives", async () => {
    const server = createSkillServer([
      { ...ONE_SKILL[0]!, extraFiles: { "references/guide.md": "# Guide\n" } },
    ]);
    server.install();
    const { io } = createMemoryIO();

    await codeSyncCommand({ target: ["codex"] }, io);
    // Only SKILL.md goes: the directory, and `references/guide.md` inside it,
    // stay put. The ledger entry still matches the server's integrity, so
    // nothing but an on-disk check can notice the skill is now unloadable.
    await rm(join(codexRoot(), "pdf-tools", "SKILL.md"));

    await codeSyncCommand({ target: ["codex"] }, io);

    expect(server.downloads()).toBe(2);
    expect(await readText(join(codexRoot(), "pdf-tools", "SKILL.md"))).toContain("name: pdf-tools");
    expect(await readText(join(codexRoot(), "pdf-tools", "references/guide.md"))).toBe("# Guide\n");
  });

  it("re-materializes a skill whose directory a user deleted by hand", async () => {
    const server = createSkillServer(ONE_SKILL);
    server.install();
    const { io } = createMemoryIO();

    await codeSyncCommand({ target: ["codex"] }, io);
    await rm(join(codexRoot(), "pdf-tools"), { recursive: true, force: true });

    await codeSyncCommand({ target: ["codex"] }, io);
    expect(server.downloads()).toBe(2);
    expect(await exists(join(codexRoot(), "pdf-tools"))).toBe(true);
  });
});

describe("code sync — guards and dry run", () => {
  it("syncs with no space pinned: the organization is the whole connection", async () => {
    createSkillServer(ONE_SKILL).install();
    await seedLoggedInProfile("default", { orgId: "org_1" });
    const { io, stdout, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io);

    expect(stdout()).toBe(`${pluginRoot()}\n`);
    expect(stderr()).toBe("");
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["pdf-tools"]);
  });

  it("exits 1 with a remedy when the profile is not configured", async () => {
    const { io, stderr } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin"], profile: "nope" }, io),
    ).rejects.toBeInstanceOf(CommandExit);
    expect(stderr()).toContain("Run: appstrate login --profile nope");
  });

  it("writes nothing under --dry-run", async () => {
    const server = createSkillServer(ONE_SKILL);
    server.install();
    const { io, stdout } = createMemoryIO();

    await codeSyncCommand({ dryRun: true, target: ["claude-plugin", "codex"] }, io);

    expect(await exists(pluginRoot())).toBe(false);
    expect(await exists(codexRoot())).toBe(false);
    expect(server.downloads()).toBe(0);
    expect(stdout()).toContain("+ pdf-tools 1.0.0\n");
    expect(stdout()).toContain("claude-plugin");
    expect(stdout()).toContain("codex");
  });

  it("reports the version of each skill it adds, moves and removes", async () => {
    const notes = { id: "@acme/notes", skillMd: skillMd("notes"), version: "3.1.0" };
    createSkillServer([...ONE_SKILL, notes]).install();
    const first = createMemoryIO();
    await codeSyncCommand({ target: ["codex"] }, first.io);
    expect(first.stdout()).toContain("  + notes 3.1.0\n  + pdf-tools 1.0.0\n");

    createSkillServer([{ ...ONE_SKILL[0]!, version: "2.0.0" }]).install();
    const second = createMemoryIO();
    await codeSyncCommand({ target: ["codex"] }, second.io);

    expect(second.stdout()).toContain("  ~ pdf-tools 1.0.0 → 2.0.0\n  - notes 3.1.0\n");
  });

  it("treats a corrupt state file as empty and warns instead of crashing", async () => {
    await mkdir(join(getDataDir(), "skills-sync"), { recursive: true });
    await writeFile(getStatePath(), "{ not json");
    createSkillServer(ONE_SKILL).install();
    const { io, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect(stderr()).toContain("Sync state could not be used");
    expect(await exists(join(pluginRoot(), "skills", "pdf-tools"))).toBe(true);
  });

  // A managed key is a directory name, a removal path and a frontmatter `name`.
  it("claims nothing from a ledger whose key is not a skill name", async () => {
    const entry = { packageId: "@acme/pdf-tools", version: "1.0.0", integrity: "sha256-x" };
    const context = {
      profileName: "default",
      instance: "https://x",
      userId: "u_1",
      orgId: "org_1",
    };
    const writeLedger = async (slugs: string[]): Promise<void> => {
      const managed = Object.fromEntries(slugs.map((slug) => [slug, entry]));
      const target = { context, source: "published", root: pluginRoot(), managed };
      await mkdir(join(getDataDir(), "skills-sync"), { recursive: true });
      await writeFile(
        getStatePath(),
        JSON.stringify({ version: STATE_VERSION, targets: { "claude-plugin": target } }),
      );
    };
    await writeLedger(["pdf-tools"]);
    expect((await readSyncState()).corrupt).toBe(false);

    for (const slug of ["../../escape", "x\ny: z"]) {
      await writeLedger(["pdf-tools", slug]);
      expect(await readSyncState()).toEqual({
        state: { version: STATE_VERSION, targets: {} },
        corrupt: true,
      });
    }
  });
});

describe("code sync — unmanaged destinations", () => {
  it("refuses to overwrite a hand-written skill dir and reports it", async () => {
    const mine = join(codexRoot(), "pdf-tools");
    await mkdir(mine, { recursive: true });
    await writeFile(join(mine, "SKILL.md"), "hand written\n");

    createSkillServer(ONE_SKILL).install();
    const { io, stderr } = createMemoryIO();

    await expect(codeSyncCommand({ target: ["codex"] }, io)).rejects.toBeInstanceOf(CommandExit);

    expect(await readText(join(mine, "SKILL.md"))).toBe("hand written\n");
    expect(stderr()).toContain(
      `Skipped @acme/pdf-tools on codex: ${mine} exists and is not managed by appstrate — remove or rename it`,
    );
    const state = JSON.parse(await readText(getStatePath())) as {
      targets: Record<string, { managed: Record<string, unknown> }>;
    };
    expect(Object.keys(state.targets.codex!.managed)).toEqual([]);
  });

  it("still syncs the plugin target when a shared target is blocked", async () => {
    await mkdir(join(codexRoot(), "pdf-tools"), { recursive: true });
    createSkillServer(ONE_SKILL).install();
    const { io } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin", "codex"] }, io),
    ).rejects.toBeInstanceOf(CommandExit);

    expect(await exists(join(pluginRoot(), "skills", "pdf-tools"))).toBe(true);
  });
});

describe("code sync — exit codes", () => {
  it("exits 0 under --print-path when only individual skills failed", async () => {
    createSkillServer([
      ...ONE_SKILL,
      { id: "@acme/broken", skillMd: skillMd("broken"), corruptDownload: true },
    ]).install();
    const { io, stdout, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io);

    expect(stdout()).toBe(`${pluginRoot()}\n`);
    expect(stderr()).toContain("does not match its served digest");
    expect(await exists(join(pluginRoot(), "skills", "pdf-tools"))).toBe(true);
  });

  it("exits 1 without --print-path for the same per-skill failure", async () => {
    createSkillServer([
      ...ONE_SKILL,
      { id: "@acme/broken", skillMd: skillMd("broken"), corruptDownload: true },
    ]).install();
    const { io } = createMemoryIO();

    await expect(codeSyncCommand({ target: ["claude-plugin"] }, io)).rejects.toBeInstanceOf(
      CommandExit,
    );
  });

  it("exits 1 and prints nothing on stdout when the catalogue call fails", async () => {
    globalThis.fetch = (async () =>
      new Response("boom", { status: 500 })) as unknown as typeof fetch;
    const { io, stdout } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io),
    ).rejects.toBeInstanceOf(CommandExit);
    expect(stdout()).toBe("");
  });
});

describe("code sync — resilience", () => {
  it("keeps the previous version of a skill whose refresh failed", async () => {
    createSkillServer(ONE_SKILL).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    createSkillServer([{ ...ONE_SKILL[0]!, version: "2.0.0", corruptDownload: true }]).install();
    await expect(codeSyncCommand({ target: ["claude-plugin"] }, io)).rejects.toBeInstanceOf(
      CommandExit,
    );

    // The v1 directory must survive: a full-tree rebuild that dropped it would
    // delete a working skill because the NEW one could not be fetched.
    expect(await exists(join(pluginRoot(), "skills", "pdf-tools"))).toBe(true);
    const state = JSON.parse(await readText(getStatePath())) as {
      targets: Record<string, { managed: Record<string, { version: string }> }>;
    };
    expect(state.targets["claude-plugin"]!.managed["pdf-tools"]!.version).toBe("1.0.0");
  });

  it("rebuilds when the plugin root exists without its manifest", async () => {
    const server = createSkillServer(ONE_SKILL);
    server.install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    await rm(join(pluginRoot(), ".claude-plugin"), { recursive: true, force: true });

    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    expect(await exists(join(pluginRoot(), ".claude-plugin"))).toBe(true);
  });

  it("leaves no staging directory inside a shared root", async () => {
    createSkillServer(ONE_SKILL).install();
    const { io } = createMemoryIO();

    await codeSyncCommand({ target: ["codex"] }, io);

    expect(await readdir(codexRoot())).toEqual(["pdf-tools"]);
  });
});

describe("code sync — --source draft", () => {
  const DRAFT: SkillFixture[] = [
    {
      id: "@acme/pdf-tools",
      skillMd: skillMd("PDF Tools", "Published copy."),
      draft: {
        skillMd: skillMd("PDF Tools", "Draft copy."),
        files: { "reference/small.md": "small", "assets/big.txt": "big" },
      },
    },
  ];

  it("writes the working copy the draft list serves", async () => {
    const server = createSkillServer(DRAFT);
    server.install();
    const { io } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], source: "draft" }, io);

    const dir = join(pluginRoot(), "skills", "pdf-tools");
    expect(await readText(join(dir, "SKILL.md"))).toContain("Draft copy.");
    expect(await readText(join(dir, "reference/small.md"))).toBe("small");
    expect(await readText(join(dir, "assets/big.txt"))).toBe("big");
    expect(server.draftDownloads()).toBe(1);
    expect(server.downloads()).toBe(0);
  });

  it("does not re-fetch when no served digest moved", async () => {
    const server = createSkillServer(DRAFT);
    server.install();
    const { io } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], source: "draft" }, io);
    const after = server.draftDownloads();
    await codeSyncCommand({ target: ["claude-plugin"], source: "draft" }, io);

    expect(server.draftDownloads()).toBe(after);
  });

  it("re-materializes when the draft's served digests move", async () => {
    createSkillServer(DRAFT).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"], source: "draft" }, io);

    const edited = createSkillServer([
      {
        ...DRAFT[0]!,
        draft: {
          ...DRAFT[0]!.draft!,
          skillMd: skillMd("PDF Tools", "Edited draft."),
        },
      },
    ]);
    edited.install();
    await codeSyncCommand({ target: ["claude-plugin"], source: "draft" }, io);

    expect(edited.draftDownloads()).toBe(1);
    expect(await readText(join(pluginRoot(), "skills", "pdf-tools", "SKILL.md"))).toContain(
      "Edited draft.",
    );
  });

  it("re-materializes everything when --source flips", async () => {
    const server = createSkillServer(DRAFT);
    server.install();
    const { io } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], source: "draft" }, io);
    expect(server.downloads()).toBe(0);

    await codeSyncCommand({ target: ["claude-plugin"], source: "published" }, io);

    expect(server.downloads()).toBe(1);
    expect(await readText(join(pluginRoot(), "skills", "pdf-tools", "SKILL.md"))).toContain(
      "Published copy.",
    );
  });
});

describe("code sync — a failed download is not a deletion", () => {
  const TWO: SkillFixture[] = [...ONE_SKILL, { id: "@acme/notes", skillMd: skillMd("notes") }];

  it("keeps the directory and the ledger entry when /archive 500s", async () => {
    createSkillServer(TWO).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin", "codex"] }, io);

    // Same catalogue, one skill now failing to resolve. Nothing about that
    // says the skill is gone.
    createSkillServer([
      ONE_SKILL[0]!,
      {
        id: "@acme/notes",
        skillMd: skillMd("notes"),
        version: "1.1.0",
        extraFiles: { "new.md": "x" },
        resolveError: 500,
      },
    ]).install();
    await expect(
      codeSyncCommand({ target: ["claude-plugin", "codex"] }, io),
    ).rejects.toBeInstanceOf(CommandExit);

    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual(["notes", "pdf-tools"]);
    expect((await readdir(codexRoot())).sort()).toEqual(["notes", "pdf-tools"]);
    const state = JSON.parse(await readText(getStatePath())) as {
      targets: Record<string, { managed: Record<string, unknown> }>;
    };
    expect(Object.keys(state.targets["claude-plugin"]!.managed).sort()).toEqual([
      "notes",
      "pdf-tools",
    ]);
    expect(Object.keys(state.targets.codex!.managed).sort()).toEqual(["notes", "pdf-tools"]);
  });

  it("exits 0 under --print-path and still prints the path", async () => {
    createSkillServer(TWO).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io);

    createSkillServer([
      ONE_SKILL[0]!,
      {
        id: "@acme/notes",
        skillMd: skillMd("notes"),
        version: "1.1.0",
        extraFiles: { "new.md": "x" },
        resolveError: 500,
      },
    ]).install();
    const second = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, second.io);

    expect(second.stdout()).toBe(`${pluginRoot()}\n`);
    expect(await exists(join(pluginRoot(), "skills", "notes"))).toBe(true);
  });

  it("still deletes a skill that genuinely left the catalogue", async () => {
    createSkillServer(TWO).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["codex"] }, io);

    createSkillServer(ONE_SKILL).install();
    await codeSyncCommand({ target: ["codex"] }, io);

    expect(await readdir(codexRoot())).toEqual(["pdf-tools"]);
  });

  it("stops claiming an unresolved skill whose directory is already gone", async () => {
    createSkillServer(TWO).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["codex"] }, io);
    await rm(join(codexRoot(), "notes"), { recursive: true, force: true });

    createSkillServer([
      ONE_SKILL[0]!,
      {
        id: "@acme/notes",
        skillMd: skillMd("notes"),
        version: "1.1.0",
        extraFiles: { "new.md": "x" },
        resolveError: 500,
      },
    ]).install();
    await expect(codeSyncCommand({ target: ["codex"] }, io)).rejects.toBeInstanceOf(CommandExit);

    // Nothing on disk and nothing fetchable: there is nothing to retain, and
    // a ledger entry pointing at a missing directory would later fail the
    // plugin rebuild that copies carried-over directories.
    const state = JSON.parse(await readText(getStatePath())) as {
      targets: Record<string, { managed: Record<string, unknown> }>;
    };
    expect(Object.keys(state.targets.codex!.managed)).toEqual(["pdf-tools"]);
  });

  it("does not let a failed resolution hand its slug to another skill", async () => {
    // Both claim `pdf-tools`; `@acme/pdf-tools` sorts first and keeps it.
    createSkillServer([
      { id: "@acme/pdf-tools", skillMd: skillMd("pdf-tools") },
      { id: "@zz/other", skillMd: skillMd("pdf-tools") },
    ]).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual(["pdf-tools", "zz-other"]);

    createSkillServer([
      {
        id: "@acme/pdf-tools",
        skillMd: skillMd("pdf-tools"),
        version: "1.1.0",
        extraFiles: { "new.md": "x" },
        resolveError: 500,
      },
      { id: "@zz/other", skillMd: skillMd("pdf-tools") },
    ]).install();
    await expect(codeSyncCommand({ target: ["claude-plugin"] }, io)).rejects.toBeInstanceOf(
      CommandExit,
    );

    // `@zz/other` must NOT be promoted to `pdf-tools`: that command belongs to
    // a skill that is still in the catalogue and merely failed to answer.
    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual(["pdf-tools", "zz-other"]);
  });
});

describe("code sync — ledger ownership", () => {
  it("refuses to overwrite directories recorded under a different HOME", async () => {
    createSkillServer(ONE_SKILL).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["codex"] }, io);

    // Same profile and same state file, different HOME: cron, launchd,
    // `sudo -E`, a devcontainer. The ledger describes the OTHER tree.
    const otherHome = await mkdtemp(join(tmpdir(), "appstrate-cli-skills-home2-"));
    process.env.HOME = otherHome;
    const mine = join(otherHome, ".agents", "skills", "pdf-tools");
    await mkdir(mine, { recursive: true });
    await writeFile(join(mine, "SKILL.md"), "hand written\n");

    const second = createMemoryIO();
    await expect(codeSyncCommand({ target: ["codex"] }, second.io)).rejects.toBeInstanceOf(
      CommandExit,
    );

    expect(await readText(join(mine, "SKILL.md"))).toBe("hand written\n");
    expect(second.stderr()).toContain("is not managed by appstrate");
    await rm(otherHome, { recursive: true, force: true });
  });

  it("carries the ledger of a target this run did not touch", async () => {
    createSkillServer(ONE_SKILL).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin", "codex"] }, io);

    // A run that names only the plugin, as a human typing it would.
    // The codex ledger must survive it — otherwise the next marketplace run
    // finds the directory it wrote itself and refuses it as unmanaged.
    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    const after = JSON.parse(await readText(getStatePath())) as {
      targets: Record<string, { managed: Record<string, unknown> }>;
    };
    expect(Object.keys(after.targets.codex!.managed)).toEqual(["pdf-tools"]);

    const third = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin", "codex"] }, third.io);
    expect(third.stderr()).not.toContain("is not managed by appstrate");
    expect(await exists(join(codexRoot(), "pdf-tools", "SKILL.md"))).toBe(true);
  });

  it("retains ownership of a slug whose removal failed", async () => {
    createSkillServer([...ONE_SKILL, { id: "@acme/notes", skillMd: skillMd("notes") }]).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["codex"] }, io);

    // `notes` leaves the catalogue, and its managed directory has been
    // replaced by a plain file — `removeManagedDir` refuses it and throws.
    await rm(join(codexRoot(), "notes"), { recursive: true, force: true });
    await writeFile(join(codexRoot(), "notes"), "not a directory\n");

    createSkillServer(ONE_SKILL).install();
    const second = createMemoryIO();
    await expect(codeSyncCommand({ target: ["codex"] }, second.io)).rejects.toBeInstanceOf(
      CommandExit,
    );

    const state = JSON.parse(await readText(getStatePath())) as {
      targets: Record<string, { root: string; managed: Record<string, unknown> }>;
    };
    expect(state.targets.codex!.root).toBe(codexRoot());
    expect(Object.keys(state.targets.codex!.managed)).toEqual(["notes", "pdf-tools"]);
  });

  it("keeps --print-path at exit 0 when only the passenger target failed to write", async () => {
    await seedTwoThenBreakCodexNotes();

    const withPath = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin", "codex"], printPath: true }, withPath.io);

    expect(withPath.stdout()).toBe(`${pluginRoot()}\n`);
    expect(withPath.stderr()).toContain("Failed to remove codex/notes");
    expect(await exists(join(pluginRoot(), "skills", "pdf-tools"))).toBe(true);
  });

  it("still exits 1 for the same passenger failure without --print-path", async () => {
    await seedTwoThenBreakCodexNotes();

    const plain = createMemoryIO();
    await expect(
      codeSyncCommand({ target: ["claude-plugin", "codex"] }, plain.io),
    ).rejects.toBeInstanceOf(CommandExit);
    expect(plain.stderr()).toContain("Failed to remove codex/notes");
  });
});

/**
 * Sync two skills to both targets, then put a plain FILE where the managed
 * `notes` directory was and shrink the catalogue to one skill: the next run
 * must try to remove `codex/notes`, and `removeManagedDir` must refuse it.
 */
async function seedTwoThenBreakCodexNotes(): Promise<void> {
  createSkillServer([
    { id: "@acme/pdf-tools", skillMd: skillMd("PDF Tools", "Work with PDFs.") },
    { id: "@acme/notes", skillMd: skillMd("notes") },
  ]).install();
  const { io } = createMemoryIO();
  await codeSyncCommand({ target: ["claude-plugin", "codex"] }, io);

  await rm(join(codexRoot(), "notes"), { recursive: true, force: true });
  await writeFile(join(codexRoot(), "notes"), "not a directory\n");
  createSkillServer([
    { id: "@acme/pdf-tools", skillMd: skillMd("PDF Tools", "Work with PDFs.") },
  ]).install();
}

describe("code sync — plugin tree hygiene", () => {
  for (const damage of ["missing", "tampered"] as const) {
    it(`repairs a ${damage} MCP file without downloading skills again`, async () => {
      const server = createSkillServer(ONE_SKILL);
      server.install();
      await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
      const before = await snapshot(pluginRoot());
      const mcpPath = join(pluginRoot(), ".mcp.json");
      if (damage === "missing") {
        // A pre-MCP plugin has the same skill ledger and no .mcp.json.
        await rm(mcpPath);
      } else {
        await writeFile(
          mcpPath,
          '{"mcpServers":{"appstrate":{"type":"http","url":"https://wrong.example.com"}}}',
        );
      }

      await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);

      expect(await snapshot(pluginRoot())).toEqual(before);
      expect(server.downloads()).toBe(1);
    });
  }

  it("keeps the previous MCP endpoint and prints no path when its replacement cannot be staged", async () => {
    const server = createSkillServer(ONE_SKILL);
    server.install();
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    const before = await snapshot(pluginRoot());
    const staging = join(getDataDir(), ".appstrate-staging");
    await writeFile(staging, "blocks the next staging directory");
    await seedLoggedInProfile("default", { orgId: "org_2", spaceId: "spc_2" });
    const { io, stdout, stderr } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io),
    ).rejects.toBeInstanceOf(CommandExit);

    expect(stdout()).toBe("");
    expect(stderr()).toContain("Failed to write claude-plugin");
    expect(await snapshot(pluginRoot())).toEqual(before);
    expect(server.downloads()).toBe(1);
    await rm(staging);

    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, createMemoryIO().io);
    expect(await readText(join(pluginRoot(), ".mcp.json"))).toContain("/api/mcp/o/org_2");
    expect(server.downloads()).toBe(1);
  });

  it("rebuilds when a foreign directory appears under skills/", async () => {
    const server = createSkillServer(ONE_SKILL);
    server.install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    await mkdir(join(pluginRoot(), "skills", "intruder"), { recursive: true });
    await writeFile(join(pluginRoot(), "skills", "intruder", "SKILL.md"), "not ours\n");

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["pdf-tools"]);
    // Rebuilt from what is already on disk — no re-download needed.
    expect(server.downloads()).toBe(1);
  });
});

describe("code sync — flag combinations", () => {
  it("refuses to run without --target, names the three targets, and writes nothing", async () => {
    for (const target of [undefined, []]) {
      const { io, stdout, stderr } = createMemoryIO();

      const failure = await codeSyncCommand({ target }, io).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(CommandExit);
      expect((failure as CommandExit).code).toBe(1);
      expect(stdout()).toBe("");
      expect(stderr()).toBe(TARGET_REQUIRED);
    }
    expect(await exists(join(getDataDir(), "skills-sync"))).toBe(false);
    expect(await exists(pluginRoot())).toBe(false);
    expect(await readdir(harness.home())).toEqual([]);
  });

  it("refuses --print-path together with --dry-run", async () => {
    const { io, stdout, stderr } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin"], printPath: true, dryRun: true }, io),
    ).rejects.toBeInstanceOf(CommandExit);

    expect(stdout()).toBe("");
    expect(stderr()).toBe(
      "--print-path cannot be combined with --dry-run: a dry run writes no plugin.\n",
    );
  });
});

describe("code sync — one bad skill does not cost the plugin", () => {
  it("drops an artifact whose entries conflict and still writes the tree", async () => {
    createSkillServer([
      ...ONE_SKILL,
      // `a` is a file and `a/b` needs `a` to be a directory: the write of this
      // one skill must fail without aborting the whole plugin build.
      {
        id: "@acme/broken",
        skillMd: skillMd("broken"),
        extraFiles: { a: "file", "a/b": "under a file" },
      },
    ]).install();
    const { io, stdout, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io);

    expect(stdout()).toBe(`${pluginRoot()}\n`);
    expect(stderr()).toContain("Failed to write claude-plugin/broken");
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["pdf-tools"]);
    const state = JSON.parse(await readText(getStatePath())) as {
      targets: Record<string, { managed: Record<string, unknown> }>;
    };
    expect(Object.keys(state.targets["claude-plugin"]!.managed)).toEqual(["pdf-tools"]);
  });

  it("keeps existing ledger entries when a new skill's destination is not ours", async () => {
    createSkillServer([...ONE_SKILL, { id: "@acme/notes", skillMd: skillMd("notes") }]).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["codex"] }, io);

    // A third skill arrives, and something the ledger does not claim already
    // sits at its destination: it takes the BLOCKED path. The two existing
    // entries must survive — they are on disk and still ours.
    await writeFile(join(codexRoot(), "third"), "in the way\n");
    createSkillServer([
      ...ONE_SKILL,
      { id: "@acme/notes", skillMd: skillMd("notes") },
      { id: "@acme/third", skillMd: skillMd("third") },
    ]).install();
    const second = createMemoryIO();
    await expect(codeSyncCommand({ target: ["codex"] }, second.io)).rejects.toBeInstanceOf(
      CommandExit,
    );

    expect(second.stderr()).toContain("is not managed by appstrate");
    const state = JSON.parse(await readText(getStatePath())) as {
      targets: Record<string, { managed: Record<string, unknown> }>;
    };
    expect(Object.keys(state.targets.codex!.managed).sort()).toEqual(["notes", "pdf-tools"]);
  });

  it("keeps existing ledger entries when a shared-target write actually fails", async () => {
    createSkillServer([...ONE_SKILL, { id: "@acme/notes", skillMd: skillMd("notes") }]).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["codex"] }, io);

    // A plain FILE where the staging directory has to be created: the write of
    // the new skill fails inside `writeSharedSkill`, not before it.
    await writeFile(join(codexRoot(), ".appstrate-staging"), "in the way\n");
    createSkillServer([
      ...ONE_SKILL,
      { id: "@acme/notes", skillMd: skillMd("notes") },
      { id: "@acme/third", skillMd: skillMd("third") },
    ]).install();
    const second = createMemoryIO();
    await expect(codeSyncCommand({ target: ["codex"] }, second.io)).rejects.toBeInstanceOf(
      CommandExit,
    );

    expect(second.stderr()).toContain("Failed to write codex/third");
    const state = JSON.parse(await readText(getStatePath())) as {
      targets: Record<string, { managed: Record<string, unknown> }>;
    };
    expect(Object.keys(state.targets.codex!.managed).sort()).toEqual(["notes", "pdf-tools"]);
  });
});

describe("code sync — the plugin tree is repaired, not just extended", () => {
  it("rebuilds when README.md was deleted", async () => {
    createSkillServer(ONE_SKILL).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    await rm(join(pluginRoot(), "README.md"));

    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    expect(await exists(join(pluginRoot(), "README.md"))).toBe(true);
  });

  it("rebuilds when plugin.json was tampered with", async () => {
    createSkillServer(ONE_SKILL).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    await writeFile(join(pluginRoot(), ".claude-plugin", "plugin.json"), '{"name":"other"}');

    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    const manifest = JSON.parse(
      await readText(join(pluginRoot(), ".claude-plugin", "plugin.json")),
    ) as { name: string };
    expect(manifest.name).toBe("appstrate");
  });

  it("rebuilds when a stray file sits in the plugin root", async () => {
    createSkillServer(ONE_SKILL).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    await writeFile(join(pluginRoot(), "stray.txt"), "not ours\n");

    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    expect((await readdir(pluginRoot())).sort()).toEqual([
      ".claude-plugin",
      ".mcp.json",
      "README.md",
      "hooks",
      "skills",
    ]);
  });

  it("re-materializes everything when the ledger format version moves", async () => {
    const server = createSkillServer(ONE_SKILL);
    server.install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin", "codex"] }, io);
    expect(server.downloads()).toBe(1);

    // A CLI whose materializer changed leaves a ledger this build cannot
    // trust: every entry is stale, but ownership is untouched, so the shared
    // root refreshes its own directory instead of refusing it.
    const raw = JSON.parse(await readText(getStatePath())) as { version: number };
    raw.version = 999;
    await writeFile(getStatePath(), JSON.stringify(raw));

    await codeSyncCommand({ target: ["claude-plugin", "codex"] }, io);
    expect(server.downloads()).toBe(2);
    expect(await exists(join(codexRoot(), "pdf-tools"))).toBe(true);
  });
});

describe("code sync — non-conforming frontmatter", () => {
  it("syncs the skill as authored and says so once, without failing the run", async () => {
    // A published artifact the server still serves: its description is
    // over the Agent Skills bound. The sync writes the served bytes and reports
    // it; it never rewrites the body.
    const description = "x".repeat(1025);
    const source = `---\nname: meeting-notes-fr\ndescription: ${description}\n---\n\nBody.\n`;
    createSkillServer([{ id: "@pierre-cabriere/meeting-notes-fr", skillMd: source }]).install();
    const { io, stdout, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io);

    expect(stdout()).toBe(`${pluginRoot()}\n`);
    expect(stderr()).toContain(
      "Note: @pierre-cabriere/meeting-notes-fr does not pass the skill frontmatter rule (",
    );
    expect(stderr()).toContain(
      "Claude Code and Codex may not load it — republish it from Appstrate.",
    );
    expect(await readText(join(pluginRoot(), "skills", "meeting-notes-fr", "SKILL.md"))).toBe(
      `---\nname: meeting-notes-fr\ndescription: ${description}\nmetadata:\n  version: 1.0.0\n---\n\nBody.\n`,
    );
  });

  it("says nothing about a skill whose frontmatter conforms", async () => {
    createSkillServer([{ id: "@acme/pdf-tools", skillMd: skillMd("pdf-tools") }]).install();
    const { io, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io);

    expect(stderr()).toBe("");
  });
});

describe("code sync — fresh install", () => {
  const setupSkill = (): string => join(pluginRoot(), "skills", "setup", "SKILL.md");

  it("installs a setup skill under --print-path when the profile is not configured", async () => {
    const { io, stdout, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], profile: "nope", printPath: true }, io);

    expect(stdout()).toBe(`${pluginRoot()}\n`);
    expect(stderr()).toBe(
      'Profile "nope" not configured. Run: appstrate login --profile nope --instance <url>\n',
    );
    const skill = await readText(setupSkill());
    expect(skill).toContain("name: setup");
    expect(skill).toContain("appstrate login --profile nope");
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["setup"]);
    expect(await exists(join(pluginRoot(), ".mcp.json"))).toBe(false);
    expect(await exists(getStatePath())).toBe(false);
  });

  it("ships a SessionStart hook whose command prints the remedy to the user and the model", async () => {
    await codeSyncCommand(
      { target: ["claude-plugin"], profile: "nope", printPath: true },
      createMemoryIO().io,
    );

    const out = await hookOutput();
    expect(out.systemMessage).toContain("appstrate login --profile nope");
    expect(out.hookSpecificOutput.additionalContext).toContain("--instance <url>");
  });

  it("offers a TTY-free org pick, never a login flag, when no organization is pinned", async () => {
    await seedLoggedInProfile("default", {});

    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, createMemoryIO().io);

    const skill = await readText(setupSkill());
    expect(skill).toContain("appstrate org switch <org-id-or-slug>");
    expect(skill).not.toContain("--instance");
    expect(skill).not.toContain("--org");
    const out = await hookOutput();
    expect(out.systemMessage).toContain(
      "`appstrate org switch <org-id-or-slug> --profile default`",
    );
    expect(JSON.stringify(out)).not.toContain("--instance");
  });

  it("is byte-identical across runs, so the plugin version does not churn", async () => {
    await codeSyncCommand(
      { target: ["claude-plugin"], profile: "nope", printPath: true },
      createMemoryIO().io,
    );
    const first = await readText(setupSkill());
    await codeSyncCommand(
      { target: ["claude-plugin"], profile: "nope", printPath: true },
      createMemoryIO().io,
    );
    expect(await readText(setupSkill())).toBe(first);
  });

  it("keeps an existing plugin and exits 1 instead when the profile is lost later", async () => {
    createSkillServer(ONE_SKILL).install();
    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, createMemoryIO().io);
    const { io, stdout, stderr } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin"], profile: "nope", printPath: true }, io),
    ).rejects.toBeInstanceOf(CommandExit);

    expect(stdout()).toBe("");
    expect(stderr()).toContain("Run: appstrate login --profile nope");
    expect(await exists(join(pluginRoot(), "skills", "pdf-tools", "SKILL.md"))).toBe(true);
    expect(await exists(setupSkill())).toBe(false);
  });

  for (const source of ["published", "draft"] as const) {
    it(`preserves an empty connected plugin on a profile gap with source ${source}`, async () => {
      createSkillServer([]).install();
      await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, createMemoryIO().io);
      const before = await snapshot(pluginRoot());
      const { io, stdout, stderr } = createMemoryIO();

      await expect(
        codeSyncCommand(
          { target: ["claude-plugin"], profile: "nope", printPath: true, source },
          io,
        ),
      ).rejects.toBeInstanceOf(CommandExit);

      expect(stdout()).toBe("");
      expect(stderr()).toContain("Run: appstrate login --profile nope");
      expect(await snapshot(pluginRoot())).toEqual(before);
      expect(await exists(setupSkill())).toBe(false);
    });
  }

  it("does not print a nonexistent plugin path after a failed empty connected sync", async () => {
    createSkillServer([]).install();
    await mkdir(getDataDir(), { recursive: true });
    const staging = join(getDataDir(), ".appstrate-staging");
    await writeFile(staging, "blocks staging");
    await expect(
      codeSyncCommand({ target: ["claude-plugin"], printPath: true }, createMemoryIO().io),
    ).rejects.toBeInstanceOf(CommandExit);
    await rm(staging);
    const { io, stdout } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], profile: "nope", printPath: true }, io);
    expect(stdout()).toBe(`${pluginRoot()}\n`);
    expect(await exists(setupSkill())).toBe(true);
    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, createMemoryIO().io);
    expect(await exists(join(pluginRoot(), ".mcp.json"))).toBe(true);
  });

  it("replaces the setup skill with the real skills once connected", async () => {
    await codeSyncCommand(
      { target: ["claude-plugin"], profile: "nope", printPath: true },
      createMemoryIO().io,
    );
    createSkillServer(ONE_SKILL).install();
    const { io, stdout } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io);

    expect(stdout()).toBe(`${pluginRoot()}\n`);
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["pdf-tools"]);
    expect(await runHook()).toEqual(SILENT_HOOK);
    expect(await exists(join(pluginRoot(), ".mcp.json"))).toBe(true);
  });
});

describe("code sync — session notice", () => {
  const syncPlugin = (): Promise<void> =>
    codeSyncCommand({ target: ["claude-plugin"], printPath: true }, createMemoryIO().io);
  const older = renderNotice(
    { problem: "Something older", remedy: "appstrate whoami" },
    "failed",
    new Date("2026-01-02T03:04:05Z"),
  );

  it("says at the next session that the login is gone, keeps the plugin, and goes quiet once a sync succeeds", async () => {
    createSkillServer(ONE_SKILL).install();
    await syncPlugin();
    expect(await runHook()).toEqual(SILENT_HOOK);
    const before = await snapshot(pluginRoot());
    await deleteTokens("default");
    const { io, stdout, stderr } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io),
    ).rejects.toBeInstanceOf(CommandExit);

    expect(stdout()).toBe("");
    // The same TTY-free login the notice offers.
    expect(stderr()).toBe(
      'No credentials for profile "default". Run: appstrate login --profile default --instance https://app.example.com\n',
    );
    expect(await snapshot(pluginRoot())).toEqual(before);
    const out = await hookOutput();
    // `login` prompts for the instance unless it is named, and Claude's shell has no TTY.
    const login = "`appstrate login --profile default --instance https://app.example.com`";
    expect(out.systemMessage).toContain(login);
    expect(out.systemMessage).toContain(PLUGIN_UPDATE);
    expect(out.systemMessage).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    const context = out.hookSpecificOutput.additionalContext;
    expect(context).toContain(login);
    expect(context).toContain(PLUGIN_UPDATE);

    await seedLoggedInProfile("default", { orgId: "org_1", spaceId: "spc_1" });
    await syncPlugin();

    expect(await exists(getNoticePath())).toBe(false);
    expect(await runHook()).toEqual(SILENT_HOOK);
  });

  it("fails the run when the session is lost mid-download, and says so next session", async () => {
    createSkillServer(ONE_SKILL).install();
    await syncPlugin();
    const before = await snapshot(pluginRoot());
    // The listing still answers; the new version's download is refused and
    // the refresh that follows is too, so the session is gone.
    createSkillServer([{ ...ONE_SKILL[0]!, version: "2.0.0" }]).install();
    const serve = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === ARCHIVE_PATH) return new Response("", { status: 401 });
      if (path === "/api/auth/cli/token") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return serve(input, init);
    }) as unknown as typeof fetch;
    const { io, stdout } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io),
    ).rejects.toBeInstanceOf(CommandExit);

    expect(stdout()).toBe("");
    expect(await snapshot(pluginRoot())).toEqual(before);
    expect((await hookOutput()).systemMessage).toContain(
      "`appstrate login --profile default --instance https://app.example.com`",
    );
  });

  it("fails the run when the session is lost mid-listing, and says so next session", async () => {
    createSkillServer(ONE_SKILL).install();
    await syncPlugin();
    const before = await snapshot(pluginRoot());
    // The space list still answers; the skill list is refused and the
    // refresh that follows is too, so the session is gone.
    const serve = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/packages/skills/served") return new Response("", { status: 401 });
      if (path === "/api/auth/cli/token") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return serve(input, init);
    }) as unknown as typeof fetch;
    const { io, stdout } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io),
    ).rejects.toBeInstanceOf(CommandExit);

    expect(stdout()).toBe("");
    expect(await snapshot(pluginRoot())).toEqual(before);
    expect((await hookOutput()).systemMessage).toContain(
      "`appstrate login --profile default --instance https://app.example.com`",
    );
  });

  it("names the remedy when an existing plugin loses its profile", async () => {
    createSkillServer(ONE_SKILL).install();
    await syncPlugin();

    await expect(
      codeSyncCommand(
        { target: ["claude-plugin"], profile: "nope", printPath: true },
        createMemoryIO().io,
      ),
    ).rejects.toBeInstanceOf(CommandExit);

    expect(await exists(join(pluginRoot(), "skills", "pdf-tools", "SKILL.md"))).toBe(true);
    const out = await hookOutput();
    expect(out.systemMessage).toContain("`appstrate login --profile nope --instance <url>`");
    expect(out.hookSpecificOutput.additionalContext).toContain("`<placeholder>`");
  });

  it("still resets to the setup plugin when logout cannot write the notice", async () => {
    createSkillServer(ONE_SKILL).install();
    await syncPlugin();
    await mkdir(getNoticePath());

    const result = await cleanupProfileSkills("default");

    expect(result.pluginReset).toBe(true);
    // A retry would skip the plugin, its ledger gone: no retry is suggested.
    expect(result.warnings).toEqual([expect.stringContaining(getNoticePath())]);
    expect(result.warnings[0]).not.toContain("Retry");
    expect((await readSyncState()).state.targets["claude-plugin"]).toBeUndefined();
    expect(await readText(join(pluginRoot(), "skills", "setup", "SKILL.md"))).toContain(
      "appstrate login --profile default --instance https://app.example.com",
    );
  });

  it("tells logout to retry a removal it could not finish, as a command that runs", async () => {
    createSkillServer(ONE_SKILL).install();
    await seedLoggedInProfile("work laptop", { orgId: "org_1", spaceId: "spc_1" });
    await codeSyncCommand({ target: ["codex"], profile: "work laptop" }, createMemoryIO().io);
    await rm(join(codexRoot(), "pdf-tools"), { recursive: true });
    await writeFile(join(codexRoot(), "pdf-tools"), "blocks deletion");

    const result = await cleanupProfileSkills("work laptop");

    expect(result.warnings).toEqual([
      expect.stringContaining("Retry appstrate logout --profile 'work laptop'."),
    ]);
  });

  it("quotes a remedy argument only when the shell would read it", () => {
    expect(loginFix("x", "work laptop", "https://app.example.com/").remedy).toBe(
      "appstrate login --profile 'work laptop' --instance https://app.example.com/",
    );
    expect(switchFix("x", "space", "$(touch pwned)").remedy).toBe(
      "appstrate space switch <space-id> --profile '$(touch pwned)'",
    );
    // zsh expands a leading `=word` to a command's path.
    expect(switchFix("x", "org", "=ls").remedy).toBe(
      "appstrate org switch <org-id-or-slug> --profile '=ls'",
    );
  });

  it("says nothing about a failure no command fixes, and keeps an older notice", async () => {
    createSkillServer(ONE_SKILL).install();
    await syncPlugin();
    const before = await snapshot(pluginRoot());
    globalThis.fetch = (async () =>
      new Response("unavailable", { status: 503 })) as unknown as typeof fetch;

    await expect(syncPlugin()).rejects.toBeInstanceOf(CommandExit);
    expect(await exists(getNoticePath())).toBe(false);

    await writeNotice(older);
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;

    await expect(syncPlugin()).rejects.toBeInstanceOf(CommandExit);
    expect(await hookOutput()).toEqual(older);
    expect(await snapshot(pluginRoot())).toEqual(before);
  });

  it("ignores a pinned space this profile cannot use: code sync never reads the pin", async () => {
    createSkillServer(ONE_SKILL, [{ id: "spc_2", name: "Space Two", isDefault: true }]).install();
    await writeNotice(older);
    const { io, stdout, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io);

    expect(stdout()).toBe(`${pluginRoot()}\n`);
    expect(stderr()).toBe("");
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["pdf-tools"]);
    expect(await exists(getNoticePath())).toBe(false);
  });

  it("warns when the organization revoked this profile, while removing its skills", async () => {
    createSkillServer(ONE_SKILL).install();
    await syncPlugin();
    failSpaceListing(403);

    await syncPlugin();

    expect(await readdir(join(pluginRoot(), "skills"))).toEqual([]);
    const out = await hookOutput();
    expect(out.systemMessage).toContain("no longer grants this profile access to its spaces");
    expect(out.systemMessage).toContain(
      "`appstrate org switch <org-id-or-slug> --profile default`",
    );
  });

  it("leaves the notice alone under --dry-run", async () => {
    createSkillServer(ONE_SKILL).install();
    await syncPlugin();
    await writeNotice(older);

    await codeSyncCommand({ target: ["claude-plugin"], dryRun: true }, createMemoryIO().io);
    expect(await hookOutput()).toEqual(older);

    await deleteTokens("default");
    await expect(
      codeSyncCommand({ target: ["claude-plugin"], dryRun: true }, createMemoryIO().io),
    ).rejects.toBeInstanceOf(CommandExit);
    expect(await hookOutput()).toEqual(older);
  });

  it("does not rebuild an up-to-date plugin: the hook is part of its fixed files", async () => {
    createSkillServer(ONE_SKILL).install();
    await syncPlugin();
    const before = await snapshot(pluginRoot());
    const hookStats = await lstat(join(pluginRoot(), "hooks", "hooks.json"));

    await syncPlugin();

    expect(await snapshot(pluginRoot())).toEqual(before);
    expect((await lstat(join(pluginRoot(), "hooks", "hooks.json"))).ino).toBe(hookStats.ino);
  });
});

const manySkills = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `@acme/skill-${i}`,
    skillMd: skillMd(`skill-${i}`),
  }));

describe("code sync — request concurrency", () => {
  it("installs, then replaces on an organization switch, more skills than one archive names", async () => {
    const { updateProfile } = await import("../src/lib/config.ts");
    const server = createSkillServer(manySkills(63));
    server.install();
    const { io } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin", "codex"] }, io);

    expect(await readdir(join(pluginRoot(), "skills"))).toHaveLength(63);
    expect(await readdir(codexRoot())).toHaveLength(63);
    expect(server.archiveRequests()).toBe(2);

    await updateProfile("default", { orgId: "org_2" });
    createSkillServer(manySkills(120)).install();
    await codeSyncCommand({ target: ["claude-plugin", "codex"] }, io);

    expect(await readdir(join(pluginRoot(), "skills"))).toHaveLength(120);
    expect(
      JSON.parse(await readText(join(pluginRoot(), ".mcp.json"))).mcpServers.appstrate.url,
    ).toBe("https://app.example.com/api/mcp/o/org_2");
  });

  it("fails the run, writing nothing, on an instance that does not serve the archive route", async () => {
    createSkillServer(ONE_SKILL).install();
    const serve = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      new URL(String(input)).pathname === ARCHIVE_PATH
        ? Response.json({ code: "not_found", detail: "Route not found" }, { status: 404 })
        : serve(input, init)) as unknown as typeof fetch;
    const { io, stdout, stderr } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io),
    ).rejects.toBeInstanceOf(CommandExit);

    expect(stdout()).toBe("");
    expect(stderr()).toContain("its version is older than this CLI's");
    expect(await exists(pluginRoot())).toBe(false);
  });

  it("never holds more than eight skill-route requests open", async () => {
    const many = manySkills(9 * SKILL_ARCHIVE_MAX_SKILLS);
    const server = createSkillServer(many);
    const firstBatch = Promise.withResolvers<void>();
    let started = 0;
    server.install(async () => {
      if (++started === 8) firstBatch.resolve();
      await firstBatch.promise;
    });
    const { io } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect((await readdir(join(pluginRoot(), "skills"))).length).toBe(many.length);
    expect(server.peakInFlight()).toBe(8);
  });
});

/** The caller's standing in a space, as `GET /api/spaces` reports it — a
 * space listed without it is one this profile may only ask to join, and can
 * therefore not be a skill source. */
const MEMBER = { access: "member" as const, permissions: ["skills:read"] };

/** Answer `GET /api/spaces` with `respond()`, serving every other path as before. */
function interceptSpaceListing(respond: () => Response): void {
  const serve = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    new URL(String(input)).pathname === "/api/spaces"
      ? respond()
      : serve(input, init)) as unknown as typeof fetch;
}

/** The problem detail the platform sends when it refuses the listing outright. */
function failSpaceListing(status: number): void {
  interceptSpaceListing(() =>
    Response.json({ status, title: "Forbidden", code: "forbidden" }, { status }),
  );
}

describe("code sync — multiple spaces", () => {
  it("never sources a listed space this member never joined", async () => {
    // The org lists its `closed` spaces to every member so they can ask to be
    // added; the stub refuses every space-scoped read of one, as the server
    // does, so selecting it would fail the whole run.
    createSkillServer(ONE_SKILL, [
      { id: "spc_1", name: "Active", isDefault: true },
      { id: "spc_closed", name: "Closed", access: "none" },
    ]).install();
    const { io, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["pdf-tools"]);
    expect(stderr()).not.toMatch(/not_a_space_member/);
  });

  it("refuses a listing with no caller standing instead of deleting every skill", async () => {
    // A CLI that auto-updated ahead of its instance: the server predates
    // granular space roles and serves neither `access` nor `permissions`.
    // Read as standing, that silence resolves zero sources and would plan the
    // removal of every installed skill (issue #1320).
    createSkillServer(ONE_SKILL).install();
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    interceptSpaceListing(() =>
      Response.json({ data: [{ id: "spc_1", name: "Active", isDefault: true }] }),
    );
    const { io, stderr } = createMemoryIO();

    await expect(codeSyncCommand({ target: ["claude-plugin"] }, io)).rejects.toBeInstanceOf(
      CommandExit,
    );

    expect(stderr()).toContain("older than the CLI");
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["pdf-tools"]);
  });

  it("removes every synced skill when the organization has revoked this profile", async () => {
    // Offboarding deletes the membership row and nothing else — the CLI's
    // refresh token survives it — so the profile still authenticates and
    // `GET /api/spaces` answers 403. That is the server stating the grants are
    // gone, and applying it is the point: reported as a fault it exited 1 and
    // left the ex-member's machine holding every one of those skills forever,
    // which under `--print-path` no amount of re-running ever cleared
    // (issue #1362).
    createSkillServer(ONE_SKILL).install();
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["pdf-tools"]);
    failSpaceListing(403);
    const { io, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect(stderr()).toContain("no longer grants this profile access to its spaces");
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual([]);
  });

  it("fails a typed --space instead of deleting every skill on a revocation", async () => {
    // The flag was typed just now, so a revocation that makes it unhonourable
    // has to say so: applied as the removal plan it wiped the tree and exited 0,
    // never acknowledging the space the user named.
    createSkillServer(ONE_SKILL).install();
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    failSpaceListing(403);
    const { io, stderr } = createMemoryIO();

    await expect(
      codeSyncCommand({ target: ["claude-plugin"], space: ["spc_1"] }, io),
    ).rejects.toBeInstanceOf(CommandExit);

    expect(stderr()).toContain(
      "Cannot select spaces: this organization no longer grants this profile access to them. Run: appstrate org switch <org-id-or-slug> --profile default\n",
    );
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["pdf-tools"]);
    expect((await hookOutput()).systemMessage).toContain(
      "`appstrate org switch <org-id-or-slug> --profile default`",
    );
  });

  it("keeps every skill when the space listing fails for anything but a revocation", async () => {
    // A 5xx says nothing about this profile's grants, so the tree is left
    // exactly as it was and the run fails — the revocation branch must not
    // widen into "the listing did not come back".
    createSkillServer(ONE_SKILL).install();
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    failSpaceListing(503);
    const { io, stderr } = createMemoryIO();

    await expect(codeSyncCommand({ target: ["claude-plugin"] }, io)).rejects.toBeInstanceOf(
      CommandExit,
    );

    expect(stderr()).not.toContain("no longer grants");
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["pdf-tools"]);
  });

  it("unions selected spaces, scopes downloads, and keeps MCP on the organization", async () => {
    const second = { id: "@acme/other", skillMd: skillMd("other", "Other skill.") };
    createSkillServer([...ONE_SKILL, second]).install();
    const serve = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const path = url.pathname;
      const space = new Headers(init?.headers).get("X-Space-Id");
      if (path === "/api/spaces")
        return Response.json({
          data: [
            { id: "spc_1", name: "Active", ...MEMBER },
            { id: "spc_2", name: "Library", ...MEMBER },
          ],
        });
      if (path === "/api/packages/skills/served" && space === "spc_1") {
        const listed = (await (await serve(input, init)).json()) as { data: { uri: string }[] };
        return Response.json({
          object: "list",
          data: listed.data.filter((entry) => !entry.uri.includes("/other/")),
          hasMore: false,
        });
      }
      if (String(init?.body).includes("other")) expect(space).toBe("spc_2");
      seen.push(path);
      return serve(input, init);
    }) as unknown as typeof fetch;
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"], space: ["spc_1", "Library", "spc_2"] }, io);
    expect(seen.filter((path) => path === ARCHIVE_PATH)).toHaveLength(2);
    expect(
      JSON.parse(await readText(join(pluginRoot(), ".mcp.json"))).mcpServers.appstrate.url,
    ).toBe("https://app.example.com/api/mcp/o/org_1");
    expect(await exists(join(pluginRoot(), "skills", "other", "SKILL.md"))).toBe(true);
  });
});

it("uses stored sync spaces, supports an empty selection, and explicit spaces replace it", async () => {
  const { updateProfile } = await import("../src/lib/config.ts");
  await updateProfile("default", { syncSpaces: [] });
  createSkillServer(ONE_SKILL).install();
  const serve = globalThis.fetch;
  globalThis.fetch = (async (input, init) =>
    new URL(String(input)).pathname === "/api/spaces"
      ? Response.json({ data: [{ id: "spc_1", name: "Active", ...MEMBER }] })
      : serve(input, init)) as typeof fetch;
  const { io } = createMemoryIO();
  await codeSyncCommand({ target: ["claude-plugin"] }, io);
  expect(await readdir(join(pluginRoot(), "skills"))).toEqual([]);
  expect(await exists(join(pluginRoot(), ".mcp.json"))).toBe(true);
  await codeSyncCommand({ target: ["claude-plugin"], space: ["spc_1"] }, io);
  expect(await readdir(join(pluginRoot(), "skills"))).toHaveLength(1);
  await updateProfile("default", { orgId: "org_2" });
  const profile = await (await import("../src/lib/config.ts")).getProfile("default");
  expect(profile?.syncSpaces).toBeUndefined();
});

describe("code sync — active context replacement", () => {
  it("preserves skills and MCP together when a new context download fails, then replaces on retry", async () => {
    const { updateProfile } = await import("../src/lib/config.ts");
    createSkillServer(ONE_SKILL).install();
    const { io } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    const previousMcp = await readText(join(pluginRoot(), ".mcp.json"));
    const previousState = await readText(getStatePath());
    // The organization is what an installation belongs to; switching the
    // pinned space is not a switch of installation.
    await updateProfile("default", { orgId: "org_2" });
    const nextSkill = {
      id: "@acme/new-context",
      skillMd: skillMd("new-context", "New context skill."),
    };
    createSkillServer([{ ...nextSkill, corruptDownload: true }]).install();
    await expect(
      codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io),
    ).rejects.toBeInstanceOf(CommandExit);
    expect(await readText(join(pluginRoot(), ".mcp.json"))).toBe(previousMcp);
    expect(await readText(getStatePath())).toBe(previousState);
    createSkillServer([nextSkill]).install();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["new-context"]);
    expect(
      JSON.parse(await readText(join(pluginRoot(), ".mcp.json"))).mcpServers.appstrate.url,
    ).toBe("https://app.example.com/api/mcp/o/org_2");
  });

  it("rejects a context changed while downloading before writing any installation", async () => {
    const { updateProfile } = await import("../src/lib/config.ts");
    createSkillServer(ONE_SKILL).install();
    const serve = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).pathname === ARCHIVE_PATH) {
        await updateProfile("default", { orgId: "org_changed" });
      }
      return serve(input, init);
    }) as unknown as typeof fetch;
    const { io } = createMemoryIO();
    await expect(codeSyncCommand({ target: ["claude-plugin"] }, io)).rejects.toBeInstanceOf(
      CommandExit,
    );
    expect(await exists(pluginRoot())).toBe(false);
  });

  it("lets a pinned space change while downloading: nothing in the plugin depends on it", async () => {
    const { updateProfile } = await import("../src/lib/config.ts");
    createSkillServer(ONE_SKILL).install();
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    const previousMcp = await readText(join(pluginRoot(), ".mcp.json"));
    const serve = createSkillServer([
      ...ONE_SKILL,
      { id: "@acme/notes", skillMd: skillMd("notes") },
    ]);
    serve.install();
    const passthrough = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).pathname === ARCHIVE_PATH) {
        await updateProfile("default", { spaceId: "spc_2" });
      }
      return passthrough(input, init);
    }) as unknown as typeof fetch;
    const { io, stdout } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, io);

    expect(stdout()).toBe(`${pluginRoot()}\n`);
    expect((await readdir(join(pluginRoot(), "skills"))).sort()).toEqual(["notes", "pdf-tools"]);
    expect(await readText(join(pluginRoot(), ".mcp.json"))).toBe(previousMcp);
  });

  it("refuses a ledger whose context carries a pinned space", async () => {
    // The shape the previous commits of this branch wrote. It is not this
    // format: there is no second, narrower comparison for it, so it claims
    // nothing and the run re-materializes everything.
    const server = createSkillServer(ONE_SKILL);
    server.install();
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    const pinned = JSON.parse(await readText(getStatePath()));
    pinned.targets["claude-plugin"].context.spaceId = "spc_1";
    await writeFile(getStatePath(), JSON.stringify(pinned));
    const { io, stderr } = createMemoryIO();

    await codeSyncCommand({ target: ["claude-plugin"] }, io);

    expect(stderr()).toContain("Sync state could not be used and has been ignored");
    expect(server.downloads()).toBe(2);
    expect(JSON.parse(await readText(getStatePath())).targets["claude-plugin"].context).toEqual({
      profileName: "default",
      instance: "https://app.example.com",
      userId: "u_1",
      orgId: "org_1",
    });
  });
});

it("aborts a strict context replacement when a staged skill cannot be written", async () => {
  const { writePluginTree, pluginFixedFiles } = await import("../src/lib/skills-sync/targets.ts");
  createSkillServer(ONE_SKILL).install();
  await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
  const before = await snapshot(pluginRoot());
  const bytes = new TextEncoder().encode("content");
  await expect(
    writePluginTree(
      [{ slug: "broken", files: { file: bytes, "file/child": bytes } }],
      [],
      pluginRoot(),
      pluginFixedFiles(),
      true,
    ),
  ).rejects.toThrow("complete plugin");
  expect(await snapshot(pluginRoot())).toEqual(before);
});

describe("logout — managed skills", () => {
  it("cleans offline, preserves unmanaged files, and refreshes as setup after logout", async () => {
    const { logoutCommand } = await import("../src/commands/logout.ts");
    const { getProfile } = await import("../src/lib/config.ts");
    const { loadTokens } = await import("../src/lib/keyring.ts");
    createSkillServer(ONE_SKILL).install();
    await codeSyncCommand({ target: ["claude-plugin", "codex"] }, createMemoryIO().io);
    await mkdir(join(codexRoot(), "personal"));
    await writeFile(join(codexRoot(), "personal", "SKILL.md"), "mine");
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    await logoutCommand({}, createMemoryIO().io);
    expect(await getProfile("default")).toBeNull();
    expect(await loadTokens("default")).toBeNull();
    expect(await exists(join(pluginRoot(), ".mcp.json"))).toBe(false);
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["setup"]);
    expect(await readdir(codexRoot())).toEqual(["personal"]);
    const out = await hookOutput();
    expect(out.systemMessage).toContain("Signed out");
    expect(out.systemMessage).toContain("appstrate login --profile default");
    await codeSyncCommand({ target: ["claude-plugin"], printPath: true }, createMemoryIO().io);
  });

  it("does not remove another profile's installation and retries failed removals without tokens", async () => {
    const { logoutCommand } = await import("../src/commands/logout.ts");
    createSkillServer(ONE_SKILL).install();
    await codeSyncCommand({ target: ["claude-plugin", "codex"] }, createMemoryIO().io);
    await seedLoggedInProfile("other", { orgId: "org_other", spaceId: "spc_other" });
    const before = await snapshot(pluginRoot());
    await logoutCommand({ profile: "other" }, createMemoryIO().io);
    expect(await snapshot(pluginRoot())).toEqual(before);
    await rm(join(codexRoot(), "pdf-tools"), { recursive: true });
    await writeFile(join(codexRoot(), "pdf-tools"), "blocks deletion");
    await logoutCommand({ profile: "default" }, createMemoryIO().io);
    expect(
      JSON.parse(await readText(getStatePath())).targets.codex.managed["pdf-tools"],
    ).toBeDefined();
    await rm(join(codexRoot(), "pdf-tools"));
    await mkdir(join(codexRoot(), "pdf-tools"));
    await logoutCommand({ profile: "default" }, createMemoryIO().io);
    expect(await exists(join(codexRoot(), "pdf-tools"))).toBe(false);
    expect(JSON.parse(await readText(getStatePath())).targets.codex).toBeUndefined();
  });

  it("refuses a ledger that names no context, and owns the tree again after one sync", async () => {
    const { logoutCommand } = await import("../src/commands/logout.ts");
    createSkillServer(ONE_SKILL).install();
    await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
    // The shape written before a ledger carried its context. It is not this
    // format, so it claims nothing — rather than being read as "owner unknown".
    const contextless = JSON.parse(await readText(getStatePath()));
    delete contextless.targets["claude-plugin"].context;
    await writeFile(getStatePath(), JSON.stringify(contextless));

    const before = await snapshot(pluginRoot());
    await logoutCommand({}, createMemoryIO().io);
    expect(await snapshot(pluginRoot())).toEqual(before);

    await seedLoggedInProfile("default", { orgId: "org_1", spaceId: "spc_1" });
    const { io, stderr } = createMemoryIO();
    await codeSyncCommand({ target: ["claude-plugin"] }, io);
    expect(stderr()).toContain("Sync state could not be used and has been ignored");
    await logoutCommand({}, createMemoryIO().io);
    expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["setup"]);
  });
});

it("serializes logout behind an in-flight sync and leaves no connected installation", async () => {
  const { logoutCommand } = await import("../src/commands/logout.ts");
  const { getProfile } = await import("../src/lib/config.ts");
  createSkillServer(ONE_SKILL).install();
  const serve = globalThis.fetch;
  let release!: () => void;
  let started!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const downloading = new Promise<void>((resolve) => {
    started = resolve;
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === ARCHIVE_PATH) {
      started();
      await held;
    }
    if (path.endsWith("/cli/revoke")) return Response.json({ revoked: true });
    return serve(input, init);
  }) as unknown as typeof fetch;
  const sync = codeSyncCommand({ target: ["claude-plugin", "codex"] }, createMemoryIO().io);
  await downloading;
  const logout = logoutCommand({}, createMemoryIO().io);
  release();
  await Promise.all([sync, logout]);
  expect(await getProfile("default")).toBeNull();
  expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["setup"]);
  expect(await exists(join(pluginRoot(), ".mcp.json"))).toBe(false);
  expect(await exists(join(codexRoot(), "pdf-tools"))).toBe(false);
});

it("a sync queued during logout re-reads the disconnected profile under the lock", async () => {
  const { logoutCommand } = await import("../src/commands/logout.ts");
  createSkillServer(ONE_SKILL).install();
  await codeSyncCommand({ target: ["claude-plugin"] }, createMemoryIO().io);
  let release!: () => void;
  let started!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const revoking = new Promise<void>((resolve) => {
    started = resolve;
  });
  globalThis.fetch = (async () => {
    started();
    await held;
    return Response.json({ revoked: true });
  }) as unknown as typeof fetch;
  const logout = logoutCommand({}, createMemoryIO().io);
  await revoking;
  const sync = codeSyncCommand({ target: ["claude-plugin"], printPath: true }, createMemoryIO().io);
  release();
  await Promise.all([logout, sync]);
  expect(await readdir(join(pluginRoot(), "skills"))).toEqual(["setup"]);
  expect(await exists(join(pluginRoot(), ".mcp.json"))).toBe(false);
});

describe("code sync — the real CLI", () => {
  it("routes `code sync` to the command, which refuses a missing --target", async () => {
    const out = await runCli(harness.home(), "code", "sync");

    expect(out.exitCode).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(TARGET_REQUIRED);
  });
});
