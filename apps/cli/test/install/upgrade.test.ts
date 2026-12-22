// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for `lib/install/upgrade.ts`.
 *
 * These cover the safety-critical upgrade path:
 *   - mode detection (fresh vs upgrade, with any combination of
 *     `.env` / `docker-compose.yml` present),
 *   - `.env` parsing (what Docker Compose reads from the same text),
 *   - `.env` upgrade (every line the installer does not own stays byte
 *     for byte — secrets must never rotate on a re-run),
 *   - backup + restore round-trip (file identity preserved byte-for-
 *     byte, no timestamp accumulation),
 *   - atomic replace (the `.tmp` sibling is renamed, not left behind).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, writeFile, readFile, readdir, stat, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir, platform } from "node:os";
import {
  detectInstallMode,
  inferInstalledTier,
  parseEnvFile,
  envFileBody,
  upgradeEnvText,
  backupFiles,
  restoreBackups,
  cleanupBackups,
  atomicReplace,
  runWithRollback,
} from "../../src/lib/install/upgrade.ts";
import { generateEnvForTier } from "../../src/lib/install/secrets.ts";
import { writeEnvFile } from "../../src/lib/install/tier123.ts";

let workDir: string;

// A dev build of the CLI pins no image tag of its own (see secrets.test.ts).
const previousAppstrateVersion = process.env.APPSTRATE_VERSION;

beforeEach(async () => {
  process.env.APPSTRATE_VERSION = "2.0.0";
  workDir = await mkdtemp(join(tmpdir(), "appstrate-cli-upgrade-"));
});

afterEach(async () => {
  if (previousAppstrateVersion === undefined) delete process.env.APPSTRATE_VERSION;
  else process.env.APPSTRATE_VERSION = previousAppstrateVersion;
  await rm(workDir, { recursive: true, force: true });
});

describe("detectInstallMode", () => {
  it("reports 'fresh' on an empty directory", async () => {
    const { mode, existing } = await detectInstallMode(workDir);
    expect(mode).toBe("fresh");
    expect(existing.hasEnv).toBe(false);
    expect(existing.hasCompose).toBe(false);
    expect(existing.existingEnv).toEqual({});
  });

  it("reports 'upgrade' when only .env is present", async () => {
    await writeFile(join(workDir, ".env"), "BETTER_AUTH_SECRET=keep-me\n");
    const { mode, existing } = await detectInstallMode(workDir);
    expect(mode).toBe("upgrade");
    expect(existing.hasEnv).toBe(true);
    expect(existing.hasCompose).toBe(false);
    expect(existing.existingEnv).toEqual({ BETTER_AUTH_SECRET: "keep-me" });
  });

  it("reports 'upgrade' when only docker-compose.yml is present (half-installed state)", async () => {
    await writeFile(join(workDir, "docker-compose.yml"), "services: {}\n");
    const { mode, existing } = await detectInstallMode(workDir);
    expect(mode).toBe("upgrade");
    expect(existing.hasEnv).toBe(false);
    expect(existing.hasCompose).toBe(true);
  });

  it("reports 'upgrade' when both are present (typical re-run)", async () => {
    await writeFile(
      join(workDir, ".env"),
      "BETTER_AUTH_SECRET=keep\nCONNECTION_ENCRYPTION_KEY=dont-rotate\n",
    );
    await writeFile(join(workDir, "docker-compose.yml"), "services: {}\n");
    const { mode, existing } = await detectInstallMode(workDir);
    expect(mode).toBe("upgrade");
    expect(existing.existingEnv.BETTER_AUTH_SECRET).toBe("keep");
    expect(existing.existingEnv.CONNECTION_ENCRYPTION_KEY).toBe("dont-rotate");
  });

  it("returns 'fresh' when .env truly does not exist (ENOENT path)", async () => {
    // Happy-path coverage that ENOENT is treated as absence — the
    // counterpart to the EACCES test below.
    const { mode, existing } = await detectInstallMode(workDir);
    expect(mode).toBe("fresh");
    expect(existing.hasEnv).toBe(false);
  });

  it("throws when stat() returns a non-ENOENT error (EACCES is NOT silently treated as fresh)", async () => {
    // Critical: a permission error must NOT be swallowed as
    // `hasEnv: false`. Doing so would route the install through the
    // fresh-install path and rotate BETTER_AUTH_SECRET +
    // CONNECTION_ENCRYPTION_KEY on top of an existing deployment the
    // current user just can't read. We'd rather surface the error.
    //
    // Note: on POSIX, `stat(file)` only needs SEARCH permission on the
    // parent dir, not READ on the file itself — chmod 000 on the file
    // alone won't trigger EACCES. We chmod the parent dir to 000
    // instead, which exercises the same code path: any non-ENOENT
    // errno from stat() must re-throw, not be coerced to `false`.
    if (platform() === "win32") return;
    if (process.getuid?.() === 0) return; // root bypasses unix perms
    const subDir = join(workDir, "deployment");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(subDir);
    await writeFile(join(subDir, ".env"), "BETTER_AUTH_SECRET=keep-me\n");
    await chmod(subDir, 0o000);
    try {
      await expect(detectInstallMode(subDir)).rejects.toThrow(/EACCES|permission/i);
    } finally {
      // Restore perms so afterEach's rm() can clean up.
      await chmod(subDir, 0o700);
    }
  });

  it("throws when .env exists but cannot be read, instead of replacing its secrets", async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(workDir, ".env"));
    await expect(detectInstallMode(workDir)).rejects.toThrow(/EISDIR/);
  });
});

describe("parseEnvFile", () => {
  it("parses plain KEY=value lines", () => {
    const out = parseEnvFile("FOO=bar\nBAZ=qux\n");
    expect(out).toEqual({ FOO: "bar", BAZ: "qux" });
  });

  it("ignores # comments and blank lines", () => {
    const body = "# top-level header\n\nFOO=bar\n  # indented comment\n\nBAZ=qux\n";
    expect(parseEnvFile(body)).toEqual({ FOO: "bar", BAZ: "qux" });
  });

  it("strips surrounding single or double quotes from values", () => {
    const body = `SINGLE='v1'\nDOUBLE="v2"\nUNQUOTED=v3\n`;
    expect(parseEnvFile(body)).toEqual({ SINGLE: "v1", DOUBLE: "v2", UNQUOTED: "v3" });
  });

  it("treats an '=' inside the value as part of the value (only the first '=' is the separator)", () => {
    // base64 passwords contain `=` padding — must not be mis-split.
    const out = parseEnvFile("CONNECTION_ENCRYPTION_KEY=AAAAAAAAAAAAAAAA=\n");
    expect(out.CONNECTION_ENCRYPTION_KEY).toBe("AAAAAAAAAAAAAAAA=");
  });

  // Expected values: what `docker compose config` resolves from the same text.
  for (const [name, text, expected] of [
    ["a single-quoted value is literal", "A='S3cr$et #7' # note\n", { A: "S3cr$et #7" }],
    [
      "a quoted value spans lines",
      `A='{\n  "a": 1 # x\n}'\nB=2\n`,
      { A: `{\n  "a": 1 # x\n}`, B: "2" },
    ],
    [
      "`export` is accepted",
      "export A=1\nexport\tB = 2 \nexport=3\n",
      { A: "1", B: "2", export: "3" },
    ],
    [
      "` #` ends an unquoted value",
      "A=v # c\nB=v#c\nC= # c\nD=#c\n",
      { A: "v", B: "v#c", C: "# c", D: "#c" },
    ],
    [
      "an escaped quote does not close",
      `A='it\\'s'\nB="a \\"b\\" \\\\ \\n"\n`,
      { A: "it's", B: 'a "b" \\ \n' },
    ],
    ["a quote inside an unquoted value is literal", `A=a'b\nB=a"b"c\n`, { A: "a'b", B: 'a"b"c' }],
    ["`KEY: value` is accepted", "A: x\n", { A: "x" }],
    [
      "a key may hold dots, dashes and digits first",
      "A-B.C=1\n1D=2\n",
      { "A-B.C": "1", "1D": "2" },
    ],
    ["the last statement of a key wins", "A=1\nA=2\n", { A: "2" }],
    ["a byte order mark is ignored", "\uFEFFA=1\n", { A: "1" }],
    ["a name alone has no value in the file", "A\nB=1\n", { B: "1" }],
  ] as const) {
    it(name, () => {
      expect(parseEnvFile(text)).toEqual({ ...expected });
    });
  }

  it("keeps `$NAME` literal, which Compose would replace", () => {
    expect(parseEnvFile("A=${B}-$C\n")).toEqual({ A: "${B}-$C" });
  });

  it("skips a line Compose refuses, and reads the next ones", () => {
    expect(parseEnvFile("FOO BAR=1\nFOO$=1\nA='open\nB=1\n")).toEqual({ B: "1" });
  });

  it("handles CRLF line endings", () => {
    expect(parseEnvFile("FOO=bar\r\nBAZ=qux\r\n")).toEqual({ FOO: "bar", BAZ: "qux" });
  });

  it("returns an empty dict for empty or whitespace-only input", () => {
    expect(parseEnvFile("")).toEqual({});
    expect(parseEnvFile("\n\n  \n")).toEqual({});
  });
});

describe("upgradeEnvText", () => {
  const PLAIN = { backendNamed: false, leavesBundledMinio: false };
  /** A hand-edited `.env` holding every form an upgrade must not rewrite. */
  const HAND_EDITED = [
    "# My install — do not reorder",
    "export SMTP_HOST=smtp.example.com",
    "SMTP_PASS='S3cr$et #7'",
    `SYSTEM_PROVIDER_KEYS='[{"id":"a","apiKey":"sk-$x9"}]'`,
    "SYSTEM_INTEGRATIONS='[",
    `  { "id": "x" } # kept`,
    "]'",
    "",
    "  LOG_LEVEL = debug   # noisy",
    'SMTP_FROM="Acme <a@example.com>"',
    "PROXY_URL=${CORP_PROXY}",
    "BETTER_AUTH_SECRET=kept-secret",
    "CONNECTION_ENCRYPTION_KEY=AAAAAAAA=",
    "APPSTRATE_VERSION=1.0.0-beta.77 # pinned",
    "CONNECT_SESSION_SECRET",
    "S3_REGION=eu-west-1",
    "# last line, no newline",
  ].join("\n");

  it("replaces APPSTRATE_VERSION in place, appends what is missing, and touches no other byte", () => {
    const fresh = generateEnvForTier(3, "https://fresh.example.com");
    const out = upgradeEnvText(HAND_EDITED, fresh, PLAIN);
    const untouched = HAND_EDITED.replace("1.0.0-beta.77", "2.0.0");
    expect(out.startsWith(`${untouched}\n`)).toBe(true);

    const appended = out.slice(untouched.length + 1);
    const present = Object.keys(parseEnvFile(HAND_EDITED));
    // A name alone takes its value from the shell: a generated secret after it would win.
    expect(Object.keys(parseEnvFile(appended)).sort()).toEqual(
      Object.keys(fresh)
        .filter((key) => !present.includes(key) && key !== "CONNECT_SESSION_SECRET")
        .sort(),
    );
    expect(parseEnvFile(out)).toMatchObject({
      SMTP_HOST: "smtp.example.com",
      SMTP_PASS: "S3cr$et #7",
      SYSTEM_PROVIDER_KEYS: `[{"id":"a","apiKey":"sk-$x9"}]`,
      SYSTEM_INTEGRATIONS: `[\n  { "id": "x" } # kept\n]`,
      BETTER_AUTH_SECRET: "kept-secret",
      APPSTRATE_VERSION: "2.0.0",
    });
  });

  it("changes nothing when run again with other generated secrets", () => {
    const once = upgradeEnvText(HAND_EDITED, generateEnvForTier(3), PLAIN);
    expect(upgradeEnvText(once, generateEnvForTier(3), PLAIN)).toBe(once);
  });

  it("keeps CRLF line endings", () => {
    const text = "APPSTRATE_VERSION=1.0.0\r\nSMTP_PASS='a b'\r\n";
    expect(upgradeEnvText(text, { APPSTRATE_VERSION: "2.0.0" }, PLAIN)).toBe(
      "APPSTRATE_VERSION=2.0.0\r\nSMTP_PASS='a b'\r\n",
    );
  });

  it("replaces the last statement of a repeated key, the one Compose reads", () => {
    const text = "APPSTRATE_VERSION=1.0.0\nA=1\nexport APPSTRATE_VERSION='1.1.0'\n";
    expect(upgradeEnvText(text, { APPSTRATE_VERSION: "2.0.0" }, PLAIN)).toBe(
      "APPSTRATE_VERSION=1.0.0\nA=1\nexport APPSTRATE_VERSION=2.0.0\n",
    );
  });

  it("quotes an appended value Compose would otherwise cut or replace", () => {
    const org = "Acme $1 #2's";
    const out = upgradeEnvText("A=1\n", { AUTH_BOOTSTRAP_ORG_NAME: org }, PLAIN);
    expect(out).toBe("A=1\nAUTH_BOOTSTRAP_ORG_NAME='Acme $1 #2\\'s'\n");
    expect(parseEnvFile(out).AUTH_BOOTSTRAP_ORG_NAME).toBe(org);
  });

  it("removes the bundled MinIO's bucket when Tier 3 becomes a lower tier, and only then", () => {
    // The platform container receives the whole `.env`: a leftover bucket would switch a
    // filesystem tier to S3.
    const text =
      "A=1\n  export S3_BUCKET='appstrate' # bundled\nMINIO_ROOT_USER=kept\nS3_BUCKET=x\nS3_REGION=us-east-1";
    const tier2 = { APPSTRATE_VERSION: "2.0.0" };
    expect(upgradeEnvText(text, tier2, { ...PLAIN, leavesBundledMinio: true })).toBe(
      "A=1\nMINIO_ROOT_USER=kept\nAPPSTRATE_VERSION=2.0.0\n",
    );
    expect(upgradeEnvText(text, tier2, PLAIN)).toBe(`${text}\nAPPSTRATE_VERSION=2.0.0\n`);
  });
});

describe("backupFiles + restoreBackups", () => {
  it("round-trips byte-for-byte including 0600 mode and secret content", async () => {
    const envBody = "BETTER_AUTH_SECRET=abc\nMINIO_ROOT_PASSWORD=def\n";
    await writeFile(join(workDir, ".env"), envBody, { mode: 0o600 });
    await writeFile(join(workDir, "docker-compose.yml"), "services:\n  postgres: {}\n");

    const backedUp = await backupFiles(workDir, [".env", "docker-compose.yml"]);
    expect(backedUp).toEqual([".env", "docker-compose.yml"]);

    // Overwrite the originals with garbage.
    await writeFile(join(workDir, ".env"), "WIPED=yes\n");
    await writeFile(join(workDir, "docker-compose.yml"), "services: {}\n");

    await restoreBackups(workDir, backedUp);

    const restoredEnv = await readFile(join(workDir, ".env"), "utf8");
    const restoredCompose = await readFile(join(workDir, "docker-compose.yml"), "utf8");
    expect(restoredEnv).toBe(envBody);
    expect(restoredCompose).toBe("services:\n  postgres: {}\n");
  });

  it("skips files that don't exist (half-installed dir)", async () => {
    // Only .env exists; compose is missing.
    await writeFile(join(workDir, ".env"), "X=1\n");
    const backedUp = await backupFiles(workDir, [".env", "docker-compose.yml"]);
    expect(backedUp).toEqual([".env"]);
  });

  it("uses a single .backup suffix — never accumulates timestamped files", async () => {
    await writeFile(join(workDir, ".env"), "X=1\n");
    await backupFiles(workDir, [".env"]);
    await backupFiles(workDir, [".env"]);
    const entries = await readdir(workDir);
    // One original + one backup — no .backup.2025-… proliferation.
    expect(entries.sort()).toEqual([".env", ".env.backup"]);
  });

  it("is a no-op on restore when no backups were taken", async () => {
    await restoreBackups(workDir, []);
    // Just assert no throw — dir is untouched.
    const entries = await readdir(workDir);
    expect(entries).toEqual([]);
  });
});

describe("cleanupBackups", () => {
  it("removes the .backup files after a successful upgrade", async () => {
    await writeFile(join(workDir, ".env"), "X=1\n");
    const backedUp = await backupFiles(workDir, [".env"]);
    expect((await readdir(workDir)).sort()).toEqual([".env", ".env.backup"]);
    await cleanupBackups(workDir, backedUp);
    expect((await readdir(workDir)).sort()).toEqual([".env"]);
  });

  it("swallows missing-file errors (belt-and-braces)", async () => {
    // `.env.backup` never existed — cleanup should still succeed.
    await cleanupBackups(workDir, [".env"]);
  });
});

describe("atomicReplace", () => {
  it("writes the body to the target path", async () => {
    const target = join(workDir, ".env");
    await atomicReplace(target, "FOO=bar\n");
    expect(await readFile(target, "utf8")).toBe("FOO=bar\n");
  });

  it("honours the mode argument", async () => {
    if (platform() === "win32") return;
    const target = join(workDir, ".env");
    await atomicReplace(target, "SECRET=1\n", 0o600);
    const s = await stat(target);
    expect(s.mode & 0o777).toBe(0o600);
  });

  it("does not leave the .tmp sibling behind on success", async () => {
    const target = join(workDir, ".env");
    await atomicReplace(target, "FOO=bar\n");
    const entries = await readdir(workDir);
    expect(entries).toEqual([".env"]);
  });

  it("overwrites an existing target atomically", async () => {
    const target = join(workDir, ".env");
    await writeFile(target, "OLD=1\n");
    await atomicReplace(target, "NEW=1\n");
    expect(await readFile(target, "utf8")).toBe("NEW=1\n");
  });

  it("works without a mode argument (write-file-atomic must not receive `{ mode: undefined }`)", async () => {
    // Regression guard: passing `{ mode: undefined }` to write-file-atomic
    // can short-circuit its "infer mode from existing file" behaviour,
    // so we deliberately omit the options object when the caller didn't
    // pass a mode. Just assert the call resolves and the bytes land.
    const target = join(workDir, "compose.yml");
    await atomicReplace(target, "services: {}\n");
    expect(await readFile(target, "utf8")).toBe("services: {}\n");
  });

  it("cleans up any tmp sibling on success — directory contains only the target", async () => {
    // write-file-atomic uses a crypto-random suffix (not `.tmp`), so
    // the regression we're guarding against is "stray tmp file with
    // any suffix left in the dir". Asserting `entries.length === 1`
    // catches both the old-style `.env.tmp` and the new-style random
    // suffix if cleanup ever broke.
    const target = join(workDir, ".env");
    await atomicReplace(target, "FOO=bar\n");
    const entries = await readdir(workDir);
    expect(entries.length).toBe(1);
    expect(entries[0]).toBe(".env");
  });
});

describe("end-to-end upgrade flow (integration)", () => {
  it("preserves BETTER_AUTH_SECRET + CONNECTION_ENCRYPTION_KEY across a re-run", async () => {
    // Simulate the critical invariant: the user ran tier 1 once, then
    // re-runs tier 3. Their session-signing secret and credential-
    // encryption key MUST NOT change.
    const originalEnv = [
      "BETTER_AUTH_SECRET=user-original-session-secret",
      "CONNECTION_ENCRYPTION_KEY=user-original-encryption-key-base64==",
      "POSTGRES_PASSWORD=user-original-db-password",
      "APP_URL=https://my-production.example.com",
    ].join("\n");
    await writeFile(join(workDir, ".env"), originalEnv, { mode: 0o600 });
    await writeFile(join(workDir, "docker-compose.yml"), "# old tier 1 compose\n");

    const { mode } = await detectInstallMode(workDir);
    expect(mode).toBe("upgrade");

    await writeEnvFile(
      workDir,
      await envFileBody(workDir, generateEnvForTier(3), {
        backendNamed: false,
        leavesBundledMinio: false,
      }),
    );
    const written = await readFile(join(workDir, ".env"), "utf8");

    expect(written.startsWith(`${originalEnv}\n`)).toBe(true);
    const env = parseEnvFile(written);
    expect(env.BETTER_AUTH_SECRET).toBe("user-original-session-secret");
    expect(env.CONNECTION_ENCRYPTION_KEY).toBe("user-original-encryption-key-base64==");
    expect(env.POSTGRES_PASSWORD).toBe("user-original-db-password");
    expect(env.APP_URL).toBe("https://my-production.example.com");
    // New tier 3 keys are introduced.
    expect(env.MINIO_ROOT_PASSWORD).toBeTruthy();
    expect(env.S3_BUCKET).toBe("appstrate");
  });

  it("writes a whole new .env only where there is none", async () => {
    const fresh = generateEnvForTier(1);
    const body = await envFileBody(workDir, fresh, {
      backendNamed: false,
      leavesBundledMinio: false,
    });
    expect(body.startsWith("# Appstrate")).toBe(true);
    expect(parseEnvFile(body)).toEqual(fresh);
  });

  it("rollback restores the original files byte-for-byte after a failed upgrade", async () => {
    const originalEnv = "BETTER_AUTH_SECRET=orig\nPOSTGRES_PASSWORD=orig-pg\n";
    const originalCompose = "# tier 1\nservices:\n  postgres: {}\n";
    await writeFile(join(workDir, ".env"), originalEnv, { mode: 0o600 });
    await writeFile(join(workDir, "docker-compose.yml"), originalCompose);

    // Simulate the upgrade start: backup, then overwrite.
    const backedUp = await backupFiles(workDir, [".env", "docker-compose.yml"]);
    await writeFile(join(workDir, ".env"), "WIPED=1\n");
    await writeFile(join(workDir, "docker-compose.yml"), "# new tier 3\n");

    // Simulate downstream failure (docker compose up) — rollback.
    await restoreBackups(workDir, backedUp);

    expect(await readFile(join(workDir, ".env"), "utf8")).toBe(originalEnv);
    expect(await readFile(join(workDir, "docker-compose.yml"), "utf8")).toBe(originalCompose);
    // Backups are kept on the rollback path so the user can inspect.
    const entries = await readdir(workDir);
    expect(entries).toContain(".env.backup");
    expect(entries).toContain("docker-compose.yml.backup");
  });
});

describe("runWithRollback", () => {
  // Contract that guards `commands/install.ts::installDockerTier`: a
  // downstream failure (docker compose up, healthcheck timeout, ctrl-C)
  // MUST trigger `restoreBackups` before re-raising, so the user is
  // never left with a half-upgraded config that matches neither the old
  // nor the new stack. Extracting the helper into `upgrade.ts` means
  // the contract is unit-testable — a regression that dropped the
  // try/catch in `installDockerTier` would be caught here, not silently
  // bypassed on the install command's happy path.
  const originalEnv = "BETTER_AUTH_SECRET=keep-me\n";
  const originalCompose = "# tier 1\n";

  beforeEach(async () => {
    await writeFile(join(workDir, ".env"), originalEnv);
    await writeFile(join(workDir, "docker-compose.yml"), originalCompose);
  });

  it("returns the step's value on success and runs onSuccess", async () => {
    const backedUp = await backupFiles(workDir, [".env", "docker-compose.yml"]);
    let onSuccessCalled = false;
    const out = await runWithRollback(
      workDir,
      backedUp,
      async () => {
        await writeFile(join(workDir, ".env"), "REWRITTEN=1\n");
        return "ok";
      },
      async () => {
        onSuccessCalled = true;
      },
    );
    expect(out).toBe("ok");
    expect(onSuccessCalled).toBe(true);
    // Step wrote the new content; onSuccess was called so the files
    // stay at the new state.
    expect(await readFile(join(workDir, ".env"), "utf8")).toBe("REWRITTEN=1\n");
  });

  it("restores backups when the step throws and wraps the error", async () => {
    const backedUp = await backupFiles(workDir, [".env", "docker-compose.yml"]);
    let onSuccessCalled = false;
    await expect(
      runWithRollback(
        workDir,
        backedUp,
        async () => {
          // Mid-upgrade: overwrite both files, then simulate docker
          // compose up failing.
          await writeFile(join(workDir, ".env"), "ROTATED_SECRET=danger\n");
          await writeFile(join(workDir, "docker-compose.yml"), "# wrong tier\n");
          throw new Error("docker compose up failed");
        },
        async () => {
          onSuccessCalled = true;
        },
      ),
    ).rejects.toThrow(/Upgrade failed.*docker compose up failed.*restored from backup/s);

    // onSuccess must NOT have run on the failure path.
    expect(onSuccessCalled).toBe(false);

    // Both files are back to their pre-upgrade content.
    expect(await readFile(join(workDir, ".env"), "utf8")).toBe(originalEnv);
    expect(await readFile(join(workDir, "docker-compose.yml"), "utf8")).toBe(originalCompose);
  });

  it("reports restore failure distinctly so the user can escalate", async () => {
    const backedUp = await backupFiles(workDir, [".env", "docker-compose.yml"]);
    // Delete the backup files so `restoreBackups` itself will fail.
    await rm(join(workDir, ".env.backup"));

    await expect(
      runWithRollback(workDir, backedUp, async () => {
        throw new Error("docker compose up failed");
      }),
    ).rejects.toThrow(/Rollback also failed.*manual recovery/s);
  });

  it("propagates the original error unchanged on fresh installs (no backups)", async () => {
    // Fresh install → backedUp is empty. Any failure should bubble up
    // verbatim; there's nothing to restore and dressing the message up
    // would be misleading ("restored from backup" is false).
    await expect(
      runWithRollback(workDir, [], async () => {
        throw new Error("docker compose up failed");
      }),
    ).rejects.toThrow(/^docker compose up failed$/);
  });
});

describe("inferInstalledTier", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "appstrate-tier-infer-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const compose = (services: string[]) =>
    `services:\n${services.map((svc) => `  ${svc}:\n    image: x\n`).join("")}`;

  it("returns 3 when the compose file declares a minio service", async () => {
    await writeFile(join(dir, "docker-compose.yml"), compose(["postgres", "redis", "minio"]));
    expect(await inferInstalledTier(dir)).toBe(3);
  });

  it("returns 2 when redis is declared but minio is not", async () => {
    await writeFile(join(dir, "docker-compose.yml"), compose(["postgres", "redis"]));
    expect(await inferInstalledTier(dir)).toBe(2);
  });

  it("returns 1 for a postgres-only compose file", async () => {
    await writeFile(join(dir, "docker-compose.yml"), compose(["postgres"]));
    expect(await inferInstalledTier(dir)).toBe(1);
  });

  it("returns null for an empty dir (nothing installed)", async () => {
    expect(await inferInstalledTier(dir)).toBeNull();
  });

  it("tolerates user-reformatted 4-space indentation", async () => {
    const body =
      "services:\n    postgres:\n        image: x\n    redis:\n        image: x\n    minio:\n        image: x\n";
    await writeFile(join(dir, "docker-compose.yml"), body);
    expect(await inferInstalledTier(dir)).toBe(3);
  });

  it("tolerates CRLF line endings", async () => {
    const body = compose(["postgres", "redis"]).replace(/\n/g, "\r\n");
    await writeFile(join(dir, "docker-compose.yml"), body);
    expect(await inferInstalledTier(dir)).toBe(2);
  });

  it("recognizes the alternate compose file names Docker itself looks up", async () => {
    for (const name of ["compose.yaml", "compose.yml", "docker-compose.yaml"]) {
      const sub = await mkdtemp(join(tmpdir(), "appstrate-tier-alt-"));
      try {
        await writeFile(join(sub, name), compose(["postgres", "redis", "minio"]));
        expect(await inferInstalledTier(sub)).toBe(3);
      } finally {
        await rm(sub, { recursive: true, force: true });
      }
    }
  });

  it("infers Tier 0 from a CLI-shaped .env with no compose file (PGlite install)", async () => {
    // Tier 0 `.env` has secrets but neither docker credentials
    // (POSTGRES_PASSWORD — always rendered for tiers 1-3) nor a hand-rolled
    // DATABASE_URL. A --yes re-run must inherit Tier 0, not silently convert
    // the install to Docker/Postgres and hide the PGlite data.
    await writeFile(
      join(dir, ".env"),
      "BETTER_AUTH_SECRET=x\nUPLOAD_SIGNING_SECRET=verylongsecret1\nAPP_URL=http://localhost:3000\n",
    );
    expect(await inferInstalledTier(dir)).toBe(0);
  });

  it("does NOT infer Tier 0 when the .env carries docker or external-DB config", async () => {
    await writeFile(join(dir, ".env"), "BETTER_AUTH_SECRET=x\nPOSTGRES_PASSWORD=y\n");
    expect(await inferInstalledTier(dir)).toBeNull();
    await writeFile(join(dir, ".env"), "BETTER_AUTH_SECRET=x\nDATABASE_URL=postgres://h/db\n");
    expect(await inferInstalledTier(dir)).toBeNull();
  });

  it("returns null for a compose file with none of our service keys", async () => {
    await writeFile(join(dir, "docker-compose.yml"), compose(["nginx", "app"]));
    expect(await inferInstalledTier(dir)).toBeNull();
  });

  it("does not confuse nested keys or comments with top-level services", async () => {
    // `minio` appearing at a deeper indent (env value, comment) must not
    // count — only a 2-space-indented service key does.
    const body =
      "services:\n  appstrate:\n    environment:\n      - S3_ENDPOINT=http://minio:9000\n    # minio: disabled\n  postgres:\n    image: x\n";
    await writeFile(join(dir, "docker-compose.yml"), body);
    expect(await inferInstalledTier(dir)).toBe(1);
  });

  it("recognizes the real tier templates", async () => {
    const root = join(import.meta.dir, "..", "..", "..", "..");
    for (const [tier, file] of [
      [1, "docker-compose.tier1.yml"],
      [2, "docker-compose.tier2.yml"],
      [3, "docker-compose.tier3.yml"],
    ] as const) {
      const text = await readFile(join(root, "examples", "self-hosting", file), "utf8");
      await writeFile(join(dir, "docker-compose.yml"), text);
      expect(await inferInstalledTier(dir)).toBe(tier);
    }
  });
});

/**
 * An upgrade that names no backend keeps the one the install runs. The installs that predate
 * `SANDBOX_ADAPTER` have no such key, so the fresh env's `docker` would otherwise be appended
 * and move a Firecracker host to Docker without anyone naming it.
 */
describe("upgradeEnvText — sandbox backend", () => {
  const upgrade = (text: string, fresh: Record<string, string>, backendNamed: boolean) =>
    parseEnvFile(upgradeEnvText(text, fresh, { backendNamed, leavesBundledMinio: false }));

  /** What `generateEnvForTier` writes on a Docker tier when no backend was named. */
  const docker = { SANDBOX_ADAPTER: "docker", POSTGRES_PASSWORD: "fresh" };
  const firecracker = {
    SANDBOX_ADAPTER: "firecracker",
    MODULES: "oidc,firecracker",
    FIRECRACKER_RUNNER_URL: "https://kvm.example.com:3100",
    FIRECRACKER_RUNNER_TOKEN: "new-token",
  };
  const MODULES = "oidc,webhooks,mcp,core-providers,@appstrate/module-chat, firecracker";
  const firecrackerHost =
    `MODULES=${MODULES}\nFIRECRACKER_RUNNER_URL=http://10.0.0.9:3100\n` +
    "FIRECRACKER_RUNNER_TOKEN=paired\nFIRECRACKER_RUNNER_TLS_REQUIRED=0\nPOSTGRES_PASSWORD=kept\n";

  it("keeps a Firecracker host on Firecracker when its .env has no SANDBOX_ADAPTER", () => {
    const text = upgradeEnvText(firecrackerHost, docker, {
      backendNamed: false,
      leavesBundledMinio: false,
    });
    expect(text).toBe(`${firecrackerHost}SANDBOX_ADAPTER=firecracker\n`);
  });

  it("names docker for any other Docker-tier host with no SANDBOX_ADAPTER", () => {
    expect(upgrade("POSTGRES_PASSWORD=kept\n", docker, false).SANDBOX_ADAPTER).toBe("docker");
    expect(upgrade("MODULES=oidc,webhooks\n", docker, false).SANDBOX_ADAPTER).toBe("docker");
  });

  it("keeps the SANDBOX_ADAPTER the .env already names, and reads an empty one as absent", () => {
    expect(upgrade("SANDBOX_ADAPTER=firecracker\n", docker, false).SANDBOX_ADAPTER).toBe(
      "firecracker",
    );
    expect(upgrade(`${firecrackerHost}SANDBOX_ADAPTER=\n`, docker, false).SANDBOX_ADAPTER).toBe(
      "firecracker",
    );
  });

  it("names none on a tier that writes none (Tier 0)", () => {
    expect(upgrade("A=1\n", {}, false)).toEqual({ A: "1" });
  });

  it("switches to the backend the operator names", () => {
    expect(upgrade("SANDBOX_ADAPTER=firecracker\n", docker, true).SANDBOX_ADAPTER).toBe("docker");
    expect(upgrade("SANDBOX_ADAPTER=docker\n", firecracker, true)).toEqual(firecracker);
  });

  it("re-pairs the runner when firecracker is named, and keeps a hand-set MODULES", () => {
    expect(upgrade(firecrackerHost, firecracker, true)).toEqual({
      ...firecracker,
      MODULES,
      POSTGRES_PASSWORD: "kept",
    });
    const plaintext = { ...firecracker, FIRECRACKER_RUNNER_TLS_REQUIRED: "0" };
    expect(
      upgrade("FIRECRACKER_RUNNER_TLS_REQUIRED=1\n", plaintext, true)
        .FIRECRACKER_RUNNER_TLS_REQUIRED,
    ).toBe("0");
  });
});
