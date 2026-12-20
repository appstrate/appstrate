// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the `appstrate runner` command group.
 *
 * Pure logic only — preflight matrix, token generation, config-file
 * rendering (with a snapshot of the hardened systemd unit), firewall
 * synthesis, checksum verification, and the update swap. Every host side
 * effect goes through injected fakes (no `mock.module()`, no real KVM host,
 * no network, no systemctl).
 */

import { describe, it, expect } from "bun:test";
import { runPreflight } from "../src/lib/runner/preflight.ts";
import {
  generateRunnerToken,
  renderRunnerEnvFile,
  parseRunnerEnvFile,
  parseSystemdEnvironment,
  renderRunnerUnit,
  firewallCommands,
  withArtifactsVersionPin,
  droppedRunnerEnvKeys,
  RUNNER_ENV_MANAGED_KEYS,
  type RunnerConfig,
} from "../src/lib/runner/config-files.ts";
import {
  parseSha256,
  sha256Hex,
  daemonUrls,
  firecrackerUrls,
  downloadDaemon,
  resolveDaemonReleaseVersion,
} from "../src/lib/runner/download.ts";
import {
  resolveRunnerArch,
  runnerDataPaths,
  daemonAssetName,
  RUNNER_ENV_PATH,
  RUNNER_ENV_PREVIOUS_PATH,
  RUNNER_BIN_PATH,
  RUNNER_UNIT_PATH,
  RUNNER_ETC_DIR,
  RUNNER_DATA_DIR,
  RUNNER_DEFAULT_SOCKET_PATH,
  APPSTRATE_RELEASE_BASE,
} from "../src/lib/runner/constants.ts";
import {
  resolveDaemonVersion,
  resolveInstallConfig,
  writeHostFiles,
  runnerUpdateCommand,
  runnerUninstallCommand,
  runnerDoctor,
  pollHealth,
  enableService,
  assertSaneDataDir,
  resolveUninstallDataDir,
  promoteStagedDaemon,
} from "../src/commands/runner.ts";
import type { RunnerExec, RunnerFs, RunnerHttp } from "../src/lib/runner/exec.ts";
import {
  APPSTRATE_MINISIGN_PUBKEY,
  MinisignMissingError,
  type ReleaseChannelDeps,
} from "../src/lib/self-update.ts";

// ─── fakes ───────────────────────────────────────────────────────────────

function fakeExec(
  overrides: Partial<
    Record<string, () => { ok: boolean; exitCode: number; stdout: string; stderr: string }>
  > = {},
): {
  exec: RunnerExec;
  calls: string[][];
} {
  const calls: string[][] = [];
  const exec: RunnerExec = {
    async run(cmd, args) {
      calls.push([cmd, ...args]);
      const key = `${cmd} ${args[0] ?? ""}`.trim();
      const fn = overrides[key] ?? overrides[cmd];
      if (fn) return fn();
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    },
    exists() {
      return true;
    },
  };
  return { exec, calls };
}

function fakeFs(seed: Record<string, string> = {}): {
  fs: RunnerFs;
  installed: { dest: string; bytes: Uint8Array; mode: number }[];
  removed: string[];
  files: Record<string, string>;
  modes: Record<string, number>;
} {
  const files: Record<string, string> = { ...seed };
  const modes: Record<string, number> = {};
  const installed: { dest: string; bytes: Uint8Array; mode: number }[] = [];
  const removed: string[] = [];
  const fs: RunnerFs = {
    async writeFile(path, data, mode) {
      files[path] = typeof data === "string" ? data : "<bytes>";
      if (mode !== undefined) modes[path] = mode;
    },
    async readFile(path) {
      return files[path] ?? null;
    },
    async readFileBytes(path) {
      return files[path] !== undefined ? new TextEncoder().encode(files[path]) : null;
    },
    async mkdirp() {},
    async chmod(path, mode) {
      modes[path] = mode;
    },
    async exists(path) {
      return files[path] !== undefined;
    },
    async canReadWrite() {
      return true;
    },
    async rename() {},
    async remove(path) {
      removed.push(path);
      delete files[path];
    },
    async installAtomic(dest, bytes, mode) {
      installed.push({ dest, bytes, mode });
      files[dest] = "<installed>";
    },
    async promoteFile(staged, dest, mode) {
      // The streamed daemon binary is promoted here (not installAtomic); record
      // it into the same `installed` list so existing assertions still hold.
      installed.push({ dest, bytes: new Uint8Array(), mode });
      files[dest] = "<installed>";
      delete files[staged];
    },
  };
  return { fs, installed, removed, files, modes };
}

const CHANNEL_MANIFEST_URL = "https://get.appstrate.dev/channels/latest.json";

function channelManifest(tag: unknown): string {
  return JSON.stringify({ schema: 1, channel: "latest", tag });
}

function fakeHttp(opts: {
  binary?: Uint8Array;
  sha?: string;
  health?: { status: number; body: unknown };
  /**
   * Tag the fake signed channel manifest names. A dev CLI resolves its daemon
   * version through that manifest (same resolver as `self-update`) instead of
   * `releases/latest/download`, so the fake has to answer it.
   */
  channelTag?: unknown;
}): RunnerHttp {
  const binary = opts.binary ?? new Uint8Array([1, 2, 3]);
  const refuseGitHubApi = (url: string) => {
    // Version resolution never goes through the GitHub API any more.
    if (url.includes("api.github.com")) throw new Error(`GitHub API requested: ${url}`);
  };
  return {
    async fetchToFile(_url, _dest, onProgress) {
      // The daemon binary streams through here; return its on-the-fly digest so
      // downloadDaemon can compare it to the signed checksums line.
      onProgress?.({ received: binary.byteLength, total: binary.byteLength, rateBytesPerSec: 1 });
      return { sha256: sha256Hex(binary) };
    },
    async fetchBinary(url) {
      refuseGitHubApi(url);
      return binary;
    },
    async fetchText(url) {
      refuseGitHubApi(url);
      // The channel manifest (version resolution) vs the signed checksums
      // manifest — the only two things the runner installer fetches as text.
      if (url === CHANNEL_MANIFEST_URL) return channelManifest(opts.channelTag ?? "v9.9.9");
      return opts.sha ?? "";
    },
    async getJson() {
      if (opts.health)
        return { reachable: true, status: opts.health.status, body: opts.health.body };
      return { reachable: false, error: "no fake health" };
    },
  };
}

/** Signed-artefact deps for `resolveDaemonReleaseVersion`, recording every fetch. */
function fakeChannelDeps(
  opts: { tag?: unknown; minisignOk?: boolean; minisignMissing?: boolean } = {},
): {
  deps: ReleaseChannelDeps;
  fetched: string[];
} {
  const fetched: string[] = [];
  return {
    fetched,
    deps: {
      async fetchText(url) {
        fetched.push(url);
        return channelManifest(opts.tag ?? "v10.1.0");
      },
      async fetchBinary(url) {
        fetched.push(url);
        return new Uint8Array([0xde, 0xad]);
      },
      async runCommand(_cmd, args) {
        // exitCode -1 is how `runCommand` reports ENOENT.
        if (opts.minisignMissing) return { ok: false, exitCode: -1, stdout: "", stderr: "ENOENT" };
        const ok = opts.minisignOk !== false || args[0] !== "-V";
        return { ok, exitCode: ok ? 0 : 1, stdout: "", stderr: "" };
      },
      async writeFile() {},
      async makeWorkDir() {
        return "/tmp/fake-runner-channel";
      },
      async removeDir() {},
    },
  };
}

/** Default install path passed to downloadDaemon in the unit tests. */
const TEST_DAEMON_DEST = "/usr/local/bin/appstrate-runner";

// ─── preflight ──────────────────────────────────────────────────────────

describe("runPreflight", () => {
  const green = {
    platform: "linux" as NodeJS.Platform,
    arch: "x64",
    canAccessKvm: async () => true,
    commandExists: () => true,
  };

  it("passes on a linux/x64 host with kvm + nft + ip", async () => {
    const r = await runPreflight(green);
    expect(r.ok).toBe(true);
    expect(r.arch).toBe("x86_64");
    expect(r.checks.every((c) => c.ok)).toBe(true);
  });

  it("fails and remedies a non-linux host", async () => {
    const r = await runPreflight({ ...green, platform: "darwin" });
    expect(r.ok).toBe(false);
    const os = r.checks.find((c) => c.id === "os")!;
    expect(os.ok).toBe(false);
    expect(os.remedy).toContain("Linux");
    // /dev/kvm probe is skipped on non-linux (no misleading second failure).
    expect(r.checks.find((c) => c.id === "kvm")).toBeUndefined();
  });

  it("fails an unsupported architecture without throwing", async () => {
    const r = await runPreflight({ ...green, arch: "ppc64" });
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.id === "arch")!.ok).toBe(false);
  });

  it("fails when /dev/kvm is not writable", async () => {
    const r = await runPreflight({ ...green, canAccessKvm: async () => false });
    expect(r.ok).toBe(false);
    const kvm = r.checks.find((c) => c.id === "kvm")!;
    expect(kvm.ok).toBe(false);
    expect(kvm.remedy).toContain("kvm");
  });

  it("fails when nft or ip is missing", async () => {
    const noNft = await runPreflight({ ...green, commandExists: (c) => c !== "nft" });
    expect(noNft.checks.find((c) => c.id === "nft")!.ok).toBe(false);
    const noIp = await runPreflight({ ...green, commandExists: (c) => c !== "ip" });
    expect(noIp.checks.find((c) => c.id === "ip")!.ok).toBe(false);
  });
});

// ─── token ──────────────────────────────────────────────────────────────

describe("generateRunnerToken", () => {
  it("is 48 lowercase hex chars", () => {
    expect(generateRunnerToken()).toMatch(/^[0-9a-f]{48}$/);
  });
  it("is unique across calls", () => {
    const seen = new Set(Array.from({ length: 50 }, () => generateRunnerToken()));
    expect(seen.size).toBe(50);
  });
});

// ─── install config: --platform-url validation ────────────────────────────

describe("resolveInstallConfig — --platform-url validation", () => {
  // Only fs is exercised (for token preservation); the URL check runs first,
  // so invalid URLs throw before any dep is touched.
  const deps = () =>
    ({
      exec: fakeExec().exec,
      fs: fakeFs().fs,
      http: fakeHttp({}),
      getuid: () => 0,
      preflight: async () => ({ ok: true, arch: "x86_64", checks: [] }),
    }) as unknown as Parameters<typeof resolveInstallConfig>[1];

  it("accepts a valid IPv4 --platform-url and normalizes it", async () => {
    const { config } = await resolveInstallConfig(
      { platformUrl: "http://10.0.0.5:3100/", token: "x".repeat(16), yes: true },
      deps(),
    );
    expect(config.platformUrl).toBe("http://10.0.0.5:3100");
  });

  it("rejects out-of-range octets (shared IPv4 validator, like the daemon)", async () => {
    // The old `IPV4_URL_RE` regex accepted these dotted-quad-shaped hosts,
    // so the daemon then refused the config at boot. parseIpv4HttpUrl closes
    // the gap — same accept/reject rules as install --runner-url.
    for (const platformUrl of ["http://999.0.0.1", "http://256.256.256.256:3000"]) {
      await expect(
        resolveInstallConfig({ platformUrl, token: "x".repeat(16), yes: true }, deps()),
      ).rejects.toThrow(/must be http\(s\):\/\/<IPv4>/);
    }
  });

  it("rejects a non-IPv4 host --platform-url", async () => {
    await expect(
      resolveInstallConfig(
        { platformUrl: "http://platform.local:3000", token: "x".repeat(16), yes: true },
        deps(),
      ),
    ).rejects.toThrow(/must be http\(s\):\/\/<IPv4>/);
  });
});

// ─── install config: --socket (UDS transport) ─────────────────────────────

describe("resolveInstallConfig — --socket (UDS transport)", () => {
  const deps = () =>
    ({
      exec: fakeExec().exec,
      fs: fakeFs().fs,
      http: fakeHttp({}),
      getuid: () => 0,
      preflight: async () => ({ ok: true, arch: "x86_64", checks: [] }),
    }) as unknown as Parameters<typeof resolveInstallConfig>[1];
  const base = { platformUrl: "http://10.0.0.5:3000", token: "x".repeat(16), yes: true };

  it("accepts an absolute --socket and records it as the transport", async () => {
    const { config } = await resolveInstallConfig(
      { ...base, socket: RUNNER_DEFAULT_SOCKET_PATH },
      deps(),
    );
    expect(config.socketPath).toBe(RUNNER_DEFAULT_SOCKET_PATH);
  });

  it("errors loudly when --socket is combined with --port (mutually exclusive)", async () => {
    await expect(
      resolveInstallConfig({ ...base, socket: RUNNER_DEFAULT_SOCKET_PATH, port: "3200" }, deps()),
    ).rejects.toThrow(/--socket is mutually exclusive with --port\/--host/);
  });

  it("errors loudly when --socket is combined with --host (mutually exclusive)", async () => {
    await expect(
      resolveInstallConfig(
        { ...base, socket: RUNNER_DEFAULT_SOCKET_PATH, host: "10.0.0.5" },
        deps(),
      ),
    ).rejects.toThrow(/--socket is mutually exclusive with --port\/--host/);
  });

  it("rejects a relative or empty --socket with an actionable message", async () => {
    for (const socket of ["runner.sock", "./runner.sock", "", "   "]) {
      await expect(resolveInstallConfig({ ...base, socket }, deps())).rejects.toThrow(
        /must be an absolute path/,
      );
    }
  });

  it("non-interactive without --socket stays TCP (backward compatible)", async () => {
    const { config } = await resolveInstallConfig(base, deps());
    expect(config.socketPath).toBeUndefined();
    expect(config.port).toBe(3100);
    expect(config.host).toBe("0.0.0.0");
  });
});

// ─── config files ─────────────────────────────────────────────────────────

const config: RunnerConfig = {
  token: "a".repeat(48),
  platformUrl: "http://10.0.0.5:3000",
  port: 3100,
  host: "0.0.0.0",
  dataDir: "/var/lib/appstrate-runner",
};

describe("renderRunnerEnvFile / parseRunnerEnvFile", () => {
  it("pins the token, platform URL, port, and ABSOLUTE firecracker paths", () => {
    const text = renderRunnerEnvFile(config);
    const env = parseRunnerEnvFile(text);
    expect(env.FIRECRACKER_RUNNER_TOKEN).toBe(config.token);
    expect(env.FIRECRACKER_RUNNER_PLATFORM_URL).toBe("http://10.0.0.5:3000");
    expect(env.FIRECRACKER_RUNNER_PORT).toBe("3100");
    const paths = runnerDataPaths(config.dataDir);
    expect(env.FIRECRACKER_KERNEL_PATH).toBe(paths.kernelPath);
    expect(env.FIRECRACKER_ROOTFS_PATH).toBe(paths.rootfsPath);
    expect(env.FIRECRACKER_DATA_DIR).toBe(paths.runsDir);
    expect(env.FIRECRACKER_BIN).toBe(paths.firecrackerBin);
    expect(env.FIRECRACKER_JAILER_BIN).toBe(paths.jailerBin);
    // No cwd-relative default leaked through.
    expect(text).not.toContain("./data/firecracker");
  });

  it("parse ignores comments + blank lines", () => {
    const env = parseRunnerEnvFile("# comment\n\nKEY=value\n  OTHER = x \n");
    expect(env).toEqual({ KEY: "value", OTHER: "x" });
  });

  it("omits the artifacts-version pin for a dev (latest) install", () => {
    const env = parseRunnerEnvFile(renderRunnerEnvFile(config));
    expect(env.FIRECRACKER_ARTIFACTS_VERSION).toBeUndefined();
  });

  it("pins the artifacts version to the daemon release when set", () => {
    const env = parseRunnerEnvFile(renderRunnerEnvFile({ ...config, artifactsVersion: "1.2.3" }));
    expect(env.FIRECRACKER_ARTIFACTS_VERSION).toBe("1.2.3");
  });

  it("UDS transport: renders FIRECRACKER_RUNNER_SOCKET and drops the HOST/PORT lines", () => {
    const text = renderRunnerEnvFile({ ...config, socketPath: RUNNER_DEFAULT_SOCKET_PATH });
    const env = parseRunnerEnvFile(text);
    expect(env.FIRECRACKER_RUNNER_SOCKET).toBe(RUNNER_DEFAULT_SOCKET_PATH);
    // The socket REPLACES the TCP listen surface — no dual-listener ambiguity.
    expect(text).not.toContain("FIRECRACKER_RUNNER_HOST=");
    expect(text).not.toContain("FIRECRACKER_RUNNER_PORT=");
    // Everything else is identical to a TCP render.
    expect(env.FIRECRACKER_RUNNER_TOKEN).toBe(config.token);
    expect(env.FIRECRACKER_RUNNER_PLATFORM_URL).toBe(config.platformUrl);
    expect(env.FIRECRACKER_KERNEL_PATH).toBe(runnerDataPaths(config.dataDir).kernelPath);
  });

  it("rejects a newline-injected socketPath (env-file line smuggling)", () => {
    expect(() =>
      renderRunnerEnvFile({ ...config, socketPath: "/run/x.sock\nFIRECRACKER_ARTIFACTS_LOCAL=1" }),
    ).toThrow(/must not contain a newline/);
  });
});

describe("RUNNER_ENV_MANAGED_KEYS / droppedRunnerEnvKeys", () => {
  const pubkey = Buffer.alloc(32, 7).toString("base64");
  const branches: RunnerConfig[] = [
    config,
    { ...config, socketPath: RUNNER_DEFAULT_SOCKET_PATH },
    { ...config, artifactsVersion: "1.2.3", artifactsPubkey: pubkey },
    {
      ...config,
      socketPath: RUNNER_DEFAULT_SOCKET_PATH,
      artifactsVersion: "1.2.3",
      artifactsPubkey: pubkey,
    },
  ];

  it("covers every key the renderer emits, on every branch", () => {
    const emitted = new Set<string>();
    for (const branch of branches) {
      for (const key of Object.keys(parseRunnerEnvFile(renderRunnerEnvFile(branch)))) {
        expect(RUNNER_ENV_MANAGED_KEYS as readonly string[]).toContain(key);
        emitted.add(key);
      }
    }
    // No dead entry either: every managed key is reachable by some branch.
    expect([...emitted].sort()).toEqual([...RUNNER_ENV_MANAGED_KEYS].sort());
  });

  it("ignores managed keys and returns unknown keys sorted", () => {
    expect(
      droppedRunnerEnvKeys({
        FIRECRACKER_RUNNER_TOKEN: "t",
        ZZZ: "1",
        EGRESS_ALLOW_INTERNAL_HOSTS: "h",
        FIRECRACKER_RUNNER_SOCKET: "/run/x.sock",
        FIRECRACKER_EGRESS_DENY_CIDRS: "c",
      }),
    ).toEqual(["EGRESS_ALLOW_INTERNAL_HOSTS", "FIRECRACKER_EGRESS_DENY_CIDRS", "ZZZ"]);
  });

  it("returns nothing for an empty file", () => {
    expect(droppedRunnerEnvKeys({})).toEqual([]);
  });

  it("points the operator at a systemd drop-in in the env file header", () => {
    expect(renderRunnerEnvFile(config)).toContain("`systemctl edit appstrate-runner`");
  });
});

describe("install over an env file with unmanaged keys", () => {
  const base = { platformUrl: "http://10.0.0.5:3000", yes: true };
  const existing = renderRunnerEnvFile(config) + "EGRESS_ALLOW_INTERNAL_HOSTS=secret-ish-value\n";
  const depsWith = (seed: Record<string, string> = {}) => {
    const fake = fakeFs(seed);
    const deps = {
      exec: fakeExec().exec,
      fs: fake.fs,
      http: fakeHttp({}),
      getuid: () => 0,
      preflight: async () => ({ ok: true, arch: "x86_64", checks: [] }),
    } as unknown as Parameters<typeof resolveInstallConfig>[1];
    return { fake, deps };
  };

  it("resolveInstallConfig hands back the previous text and its dropped keys", async () => {
    const { deps } = depsWith({ [RUNNER_ENV_PATH]: existing });
    const { previousEnv, tokenSource } = await resolveInstallConfig(base, deps);
    expect(tokenSource).toBe("preserved");
    expect(previousEnv).toEqual({ text: existing, droppedKeys: ["EGRESS_ALLOW_INTERNAL_HOSTS"] });
  });

  it("resolveInstallConfig carries no previousEnv on a clean re-install or first install", async () => {
    const clean = depsWith({
      [RUNNER_ENV_PATH]: renderRunnerEnvFile({ ...config, artifactsVersion: "1.2.3" }),
    });
    expect((await resolveInstallConfig(base, clean.deps)).previousEnv).toBeUndefined();
    const first = depsWith();
    const resolved = await resolveInstallConfig({ ...base, token: "x".repeat(16) }, first.deps);
    expect(resolved.previousEnv).toBeUndefined();
  });

  it("resolveInstallConfig carries no previousEnv for an empty or comment-only file", async () => {
    for (const text of ["", "# only a comment\n\n"]) {
      const { deps } = depsWith({ [RUNNER_ENV_PATH]: text });
      const resolved = await resolveInstallConfig({ ...base, token: "x".repeat(16) }, deps);
      expect(resolved.previousEnv).toBeUndefined();
    }
  });

  it("writeHostFiles keeps the previous file (0600) and warns with keys, never values", async () => {
    const { fake, deps } = depsWith({ [RUNNER_ENV_PATH]: existing });
    const warning = await writeHostFiles(config, deps, {
      text: existing,
      droppedKeys: ["EGRESS_ALLOW_INTERNAL_HOSTS"],
    });
    expect(fake.files[RUNNER_ENV_PREVIOUS_PATH]).toBe(existing);
    expect(fake.modes[RUNNER_ENV_PREVIOUS_PATH]).toBe(0o600);
    expect(fake.files[RUNNER_ENV_PATH]).not.toContain("EGRESS_ALLOW_INTERNAL_HOSTS");
    expect(warning).toContain("EGRESS_ALLOW_INTERNAL_HOSTS");
    expect(warning).toContain(RUNNER_ENV_PREVIOUS_PATH);
    expect(warning).toContain("systemctl edit appstrate-runner");
    expect(warning).toContain("Environment=KEY=value");
    expect(warning).toContain("it holds the runner token, delete it");
    expect(warning).not.toContain("secret-ish-value");
  });

  it("writeHostFiles without previousEnv writes no backup and returns null", async () => {
    const { fake, deps } = depsWith({ [RUNNER_ENV_PATH]: renderRunnerEnvFile(config) });
    expect(await writeHostFiles(config, deps)).toBeNull();
    expect(fake.files[RUNNER_ENV_PREVIOUS_PATH]).toBeUndefined();
  });
});

describe("parseSystemdEnvironment", () => {
  it("parses plain space-separated assignments", () => {
    expect(parseSystemdEnvironment("PATH=/usr/bin:/bin FIRECRACKER_JAILER=off\n")).toEqual({
      PATH: "/usr/bin:/bin",
      FIRECRACKER_JAILER: "off",
    });
  });

  it("unquotes an assignment holding a space, and C-style escapes", () => {
    expect(parseSystemdEnvironment('A=1 "B=two words" "C=say \\"hi\\" \\\\ done" D=4')).toEqual({
      A: "1",
      B: "two words",
      C: 'say "hi" \\ done',
      D: "4",
    });
  });

  it("ignores tokens without = and returns nothing for empty output", () => {
    expect(parseSystemdEnvironment("junk =x K=v")).toEqual({ K: "v" });
    expect(parseSystemdEnvironment("")).toEqual({});
  });

  it("handles an unterminated quote, an escaped closing quote and a trailing backslash", () => {
    expect(parseSystemdEnvironment('"A=b c')).toEqual({ A: "b c" });
    // The stray backslash after an unterminated quote is its own `=`-less token.
    expect(parseSystemdEnvironment('"A=b\\')).toEqual({ A: "b" });
    expect(parseSystemdEnvironment('"A=x\\"" "B=y\\"')).toEqual({ A: 'x"', B: 'y"' });
    expect(parseSystemdEnvironment("A=b\\")).toEqual({ A: "b\\" });
  });
});

describe("withArtifactsVersionPin", () => {
  it("upserts the pin in place, preserving every other line", () => {
    const original = renderRunnerEnvFile({ ...config, artifactsVersion: "1.0.0" });
    const patched = withArtifactsVersionPin(original, "2.0.0");
    const env = parseRunnerEnvFile(patched);
    expect(env.FIRECRACKER_ARTIFACTS_VERSION).toBe("2.0.0");
    // Untouched keys survive the surgical patch.
    expect(env.FIRECRACKER_RUNNER_TOKEN).toBe(config.token);
    expect(env.FIRECRACKER_KERNEL_PATH).toBe(runnerDataPaths(config.dataDir).kernelPath);
    // No duplicate pin line.
    expect(patched.match(/FIRECRACKER_ARTIFACTS_VERSION=/g)).toHaveLength(1);
  });

  it("appends the pin when absent, keeping operator customizations", () => {
    const base = `${renderRunnerEnvFile(config)}FIRECRACKER_MAX_CONCURRENT_VMS=32\n`;
    const patched = withArtifactsVersionPin(base, "3.1.4");
    const env = parseRunnerEnvFile(patched);
    expect(env.FIRECRACKER_ARTIFACTS_VERSION).toBe("3.1.4");
    expect(env.FIRECRACKER_MAX_CONCURRENT_VMS).toBe("32");
  });

  it("strips the pin for a dev (latest) update", () => {
    const original = renderRunnerEnvFile({ ...config, artifactsVersion: "1.0.0" });
    const env = parseRunnerEnvFile(withArtifactsVersionPin(original, undefined));
    expect(env.FIRECRACKER_ARTIFACTS_VERSION).toBeUndefined();
    // Other keys remain.
    expect(env.FIRECRACKER_RUNNER_PORT).toBe("3100");
  });
});

describe("renderRunnerUnit", () => {
  it("is a hardened, PATH-corrected, always-restarting unit (snapshot)", () => {
    expect(renderRunnerUnit(config)).toMatchSnapshot();
  });

  it("scopes ReadWritePaths to the data dir and puts sbin + data bin on PATH", () => {
    const unit = renderRunnerUnit({ ...config, dataDir: "/srv/runner" });
    expect(unit).toContain("ExecStart=/usr/local/bin/appstrate-runner");
    expect(unit).toContain("EnvironmentFile=/etc/appstrate-runner/env");
    expect(unit).toContain("ProtectSystem=strict");
    expect(unit).toContain("ReadWritePaths=/srv/runner");
    // PrivateTmp: the daemon's VMM socket root lives under tmpdir(), so a private
    // writable /tmp is required or boundary creation fails EROFS under ProtectSystem.
    expect(unit).toContain("PrivateTmp=true");
    // /run/netns writable + pre-created for the boot net-probe's `ip netns add`.
    // The `-` lets the unit start when /run/netns is absent (every reboot):
    // without it systemd 255 fails the mount namespace of the `+` mkdir itself
    // with 226/NAMESPACE before that mkdir can create the dir.
    expect(unit).toContain("ReadWritePaths=-/run/netns");
    expect(unit).not.toContain("ReadWritePaths=/run/netns");
    expect(unit).toContain("ExecStartPre=+/bin/mkdir -p /run/netns");
    expect(unit).toContain("WorkingDirectory=/srv/runner");
    // cgroup-v2 delegation for the jailer's per-VM appstrate-fc slices.
    expect(unit).toContain("Delegate=yes");
    expect(unit).toContain("Restart=always");
    // Start-rate limit bounds the Restart=always loop (StartLimit* live in [Unit]).
    expect(unit).toContain("StartLimitIntervalSec=300");
    expect(unit).toContain("StartLimitBurst=30");
    expect(unit).toContain("/usr/sbin");
    expect(unit).toContain("/sbin");
    expect(unit).toContain("/srv/runner/bin");
    // The aggressive knobs that would break KVM/TAP/sysctl must NOT be set.
    expect(unit).not.toContain("PrivateDevices=");
    expect(unit).not.toContain("ProtectKernelTunables=true");
    expect(unit).not.toContain("RestrictAddressFamilies=");
    // TCP install: no UDS-only directives leak into the unit.
    expect(unit).not.toContain("RuntimeDirectory=");
  });

  it("UDS at the canonical /run location: systemd owns the socket dir (RuntimeDirectory)", () => {
    const unit = renderRunnerUnit({ ...config, socketPath: RUNNER_DEFAULT_SOCKET_PATH });
    // ProtectSystem=strict makes /run read-only — RuntimeDirectory is what
    // lets the daemon bind its socket there. Mode 0771 (not 0770): a
    // rootless / userns-remapped platform container needs o=x TRAVERSAL to
    // reach the socket — the socket mode + bearer token stay the gates.
    // Preserve=yes is load-bearing: the platform container bind-mounts the
    // dir, and a remove+recreate on daemon restart would strand the
    // container on the orphaned directory inode (new socket invisible
    // until container restart).
    expect(unit).toContain("RuntimeDirectory=appstrate-runner");
    expect(unit).toContain("RuntimeDirectoryMode=0771");
    expect(unit).toContain("RuntimeDirectoryPreserve=yes");
    expect(unit).not.toContain("ReadWritePaths=/run/appstrate-runner");
    // The rest of the hardening posture is untouched.
    expect(unit).toContain("ProtectSystem=strict");
    expect(unit).toContain(`ReadWritePaths=${config.dataDir}`);
  });

  it("UDS at a custom parent dir: pre-creates it (privileged) and carves it writable", () => {
    const unit = renderRunnerUnit({ ...config, socketPath: "/srv/sockets/runner.sock" });
    // The sandboxed daemon cannot mkdir it under ProtectSystem=strict — the `+`
    // ExecStartPre is what guarantees the dir exists on a fresh host, and the
    // `-` keeps a missing dir from failing that ExecStartPre's own namespace.
    expect(unit).toContain("ExecStartPre=+/bin/mkdir -p /srv/sockets");
    expect(unit).toContain("ReadWritePaths=-/srv/sockets");
    expect(unit).not.toContain("ReadWritePaths=/srv/sockets");
    expect(unit).not.toContain("RuntimeDirectory=");
    expect(unit).not.toContain("RuntimeDirectoryMode=");
  });
});

describe("firewallCommands", () => {
  it("renders ufw / firewalld / none", () => {
    expect(firewallCommands("ufw", 3100).commands[0]).toContain("ufw allow 3100/tcp");
    expect(firewallCommands("firewalld", 3100).commands).toContain("firewall-cmd --reload");
    expect(firewallCommands("none", 3100).commands[0]).toContain("3100");
  });
});

// ─── download / verification ────────────────────────────────────────────

describe("parseSha256", () => {
  it("extracts the leading 64-hex digest", () => {
    expect(parseSha256(`${"a".repeat(64)}  appstrate-runner-x86_64\n`)).toBe("a".repeat(64));
  });
  it("rejects a malformed manifest", () => {
    expect(() => parseSha256("not-a-hash file")).toThrow(/malformed sha256/);
  });
});

describe("url builders", () => {
  it("daemonUrls: builds a pinned release path", () => {
    const pinned = daemonUrls("1.2.3", "aarch64");
    expect(pinned.binary).toContain("/download/v1.2.3/appstrate-runner-aarch64");
    expect(pinned.checksums).toBe(`${APPSTRATE_RELEASE_BASE}/download/v1.2.3/checksums.txt`);
    expect(pinned.checksumsSig).toBe(`${pinned.checksums}.minisig`);
  });

  it("daemonUrls: refuses `latest` instead of building releases/latest/download", () => {
    // GitHub's "latest" is the newest non-prerelease Release whatever its tag —
    // a `cli@`/`core@`/`afps-shared@` one carries no runner assets and 404s.
    // The resolver below is the only supported way to spell "newest".
    expect(() => daemonUrls("latest", "x86_64")).toThrow(/requires a pinned release version/);
  });

  it("resolveDaemonReleaseVersion: reads the signed channel manifest for `latest`", async () => {
    const { deps, fetched } = fakeChannelDeps({ tag: "v10.1.0" });
    expect(await resolveDaemonReleaseVersion("latest", deps)).toBe("10.1.0");
    expect(fetched).toEqual([CHANNEL_MANIFEST_URL, `${CHANNEL_MANIFEST_URL}.minisig`]);
  });

  it("resolveDaemonReleaseVersion: a pin never hits the network", async () => {
    const { deps, fetched } = fakeChannelDeps();
    expect(await resolveDaemonReleaseVersion("1.4.2", deps)).toBe("1.4.2");
    expect(fetched).toEqual([]);
  });

  it("resolveDaemonReleaseVersion: fails closed with the release-CLI escape hatch", async () => {
    for (const opts of [{ tag: "core@12.0.0" }, { minisignOk: false }]) {
      await expect(
        resolveDaemonReleaseVersion("latest", fakeChannelDeps(opts).deps),
      ).rejects.toThrow(
        /(not a platform v<semver>|Signature verification FAILED)[\s\S]*APPSTRATE_VERSION=vX\.Y\.Z bash -s -- --platform-url <url> --token <token>/,
      );
    }
  });

  it("resolveDaemonReleaseVersion: a missing minisign carries no release-CLI hint", async () => {
    const { deps, fetched } = fakeChannelDeps({ minisignMissing: true });
    const err = await resolveDaemonReleaseVersion("latest", deps).catch((e: unknown) => e);
    // A release CLI verifies with minisign too, so the hint would mislead.
    expect(err).toBeInstanceOf(MinisignMissingError);
    expect((err as Error).message).toMatch(/^minisign is required/);
    expect((err as Error).message).not.toContain("APPSTRATE_VERSION");
    expect(fetched).toEqual([]);
  });

  it("firecrackerUrls: tarball + sha + inner paths (VMM and jailer from ONE archive)", () => {
    const u = firecrackerUrls("1.16.0", "x86_64");
    expect(u.tarball).toContain("/v1.16.0/firecracker-v1.16.0-x86_64.tgz");
    expect(u.sha256).toContain(".tgz.sha256.txt");
    expect(u.innerPath).toBe("release-v1.16.0-x86_64/firecracker-v1.16.0-x86_64");
    expect(u.jailerInnerPath).toBe("release-v1.16.0-x86_64/jailer-v1.16.0-x86_64");
  });
});

describe("downloadDaemon", () => {
  it("returns a staged path next to dest when the signed checksum matches", async () => {
    const bytes = new Uint8Array([9, 8, 7, 6]);
    const sha = sha256Hex(bytes);
    // `sha` doubles as the checksums.txt body (fetchText) — one line for the asset.
    const http = fakeHttp({ binary: bytes, sha: `${sha}  appstrate-runner-x86_64` });
    const { fs } = fakeFs();
    const { exec } = fakeExec(); // default minisign probe + -V both `ok`.
    const out = await downloadDaemon({
      http,
      exec,
      fs,
      version: "1.0.0",
      arch: "x86_64",
      destPath: TEST_DAEMON_DEST,
    });
    // Staged next to the destination (same dir → atomic promote), under a
    // FIXED hidden name — no pid suffix, so a retry after a crash overwrites
    // the previous partial file instead of accumulating hidden orphans.
    expect(out.stagedPath).toBe("/usr/local/bin/.appstrate-runner-x86_64.download");
  });

  it("resolves a dev `latest` to a pinned release before building any asset URL", async () => {
    const bytes = new Uint8Array([9, 8, 7, 6]);
    const sha = sha256Hex(bytes);
    const base = fakeHttp({
      binary: bytes,
      sha: `${sha}  appstrate-runner-x86_64`,
      channelTag: "v3.2.1",
    });
    const urls: string[] = [];
    const http: RunnerHttp = {
      ...base,
      fetchToFile: (url, dest, onProgress) => {
        urls.push(url);
        return base.fetchToFile(url, dest, onProgress);
      },
      fetchBinary: (url) => {
        urls.push(url);
        return base.fetchBinary(url);
      },
      fetchText: (url) => {
        urls.push(url);
        return base.fetchText(url);
      },
    };
    const { fs } = fakeFs();
    const { exec } = fakeExec();
    await downloadDaemon({
      http,
      exec,
      fs,
      version: "latest",
      arch: "x86_64",
      destPath: TEST_DAEMON_DEST,
    });
    // The signed channel manifest first, then only pinned `download/v3.2.1/...`
    // paths — `releases/latest/download` is never built (a non-`v*` release
    // marked latest carries no runner assets and would 404 all three).
    expect(urls.slice(0, 2)).toEqual([CHANNEL_MANIFEST_URL, `${CHANNEL_MANIFEST_URL}.minisig`]);
    expect(urls.some((u) => u.includes("/latest/download/"))).toBe(false);
    for (const asset of ["appstrate-runner-x86_64", "checksums.txt", "checksums.txt.minisig"]) {
      expect(urls).toContain(`${APPSTRATE_RELEASE_BASE}/download/v3.2.1/${asset}`);
    }
  });

  it("throws on a sha256 mismatch and removes the staged file", async () => {
    const bytes = new Uint8Array([1, 1, 1]);
    const http = fakeHttp({ binary: bytes, sha: `${"b".repeat(64)}  appstrate-runner-x86_64` });
    const { fs, removed } = fakeFs();
    const { exec } = fakeExec();
    await expect(
      downloadDaemon({
        http,
        exec,
        fs,
        version: "1.0.0",
        arch: "x86_64",
        destPath: TEST_DAEMON_DEST,
      }),
    ).rejects.toThrow(/mismatch/);
    // The unverified staged download must be cleaned up, never left on disk.
    expect(removed.some((p) => p.includes("appstrate-runner-x86_64"))).toBe(true);
  });

  it("gives an actionable error when the release omitted runner assets (404)", async () => {
    const http: RunnerHttp = {
      // Mirror defaultRunnerHttp's non-2xx message shape (now on fetchToFile).
      async fetchToFile(url) {
        throw new Error(`GET ${url} → HTTP 404`);
      },
      async fetchBinary(url) {
        throw new Error(`GET ${url} → HTTP 404`);
      },
      async fetchText(url) {
        throw new Error(`GET ${url} → HTTP 404`);
      },
      async getJson() {
        return { reachable: false, error: "n/a" };
      },
    };
    const { fs } = fakeFs();
    const { exec } = fakeExec();
    await expect(
      downloadDaemon({
        http,
        exec,
        fs,
        version: "1.2.3",
        arch: "x86_64",
        destPath: TEST_DAEMON_DEST,
      }),
    ).rejects.toThrow(/published WITHOUT runner assets/);
  });

  it("does not stream the daemon binary when the signed manifest fetch fails", async () => {
    let fetchToFileCalled = false;
    const http: RunnerHttp = {
      async fetchToFile() {
        fetchToFileCalled = true;
        return { sha256: "unused" };
      },
      async fetchBinary(url) {
        throw new Error(`GET ${url} → HTTP 500`);
      },
      async fetchText(url) {
        throw new Error(`GET ${url} → HTTP 500`);
      },
      async getJson() {
        return { reachable: false, error: "n/a" };
      },
    };
    const { fs, removed } = fakeFs();
    const { exec } = fakeExec();
    await expect(
      downloadDaemon({
        http,
        exec,
        fs,
        version: "1.0.0",
        arch: "x86_64",
        destPath: TEST_DAEMON_DEST,
      }),
    ).rejects.toThrow();
    // The manifest is fetched first; its failure aborts before the ~70 MB
    // stream ever starts, so nothing is staged and nothing needs cleanup.
    expect(fetchToFileCalled).toBe(false);
    expect(removed).toEqual([]);
  });

  it("fails closed when minisign is not installed", async () => {
    const bytes = new Uint8Array([5, 5, 5]);
    const sha = sha256Hex(bytes);
    const http = fakeHttp({ binary: bytes, sha: `${sha}  appstrate-runner-x86_64` });
    const { fs } = fakeFs();
    // exitCode -1 = ENOENT (minisign not on PATH), matching runCommand's contract.
    const { exec } = fakeExec({
      minisign: () => ({ ok: false, exitCode: -1, stdout: "", stderr: "" }),
    });
    await expect(
      downloadDaemon({
        http,
        exec,
        fs,
        version: "1.0.0",
        arch: "x86_64",
        destPath: TEST_DAEMON_DEST,
      }),
    ).rejects.toThrow(/minisign is required/);
  });

  it("rejects a checksums manifest that fails signature verification", async () => {
    const bytes = new Uint8Array([7, 7, 7]);
    const sha = sha256Hex(bytes);
    const http = fakeHttp({ binary: bytes, sha: `${sha}  appstrate-runner-x86_64` });
    const { fs } = fakeFs();
    // `minisign -V …` returns non-zero → signature rejected. The probe
    // (`minisign -v`, args[0] === "-v") must still succeed, so key on the verb.
    const { exec, calls } = fakeExec({
      "minisign -V": () => ({ ok: false, exitCode: 1, stdout: "", stderr: "bad sig" }),
    });
    await expect(
      downloadDaemon({
        http,
        exec,
        fs,
        version: "1.0.0",
        arch: "x86_64",
        destPath: TEST_DAEMON_DEST,
      }),
    ).rejects.toThrow(/Signature verification FAILED/);
    // Same verification as `self-update`: the scratch copy against its
    // explicit `.minisig`, with the pinned release key.
    const verify = calls.find((c) => c[0] === "minisign" && c[1] === "-V")!;
    expect(verify.slice(1, 3)).toEqual(["-V", "-m"]);
    expect(verify[3]).toEndWith("/checksums.txt");
    expect(verify.slice(4)).toEqual([
      "-x",
      `${verify[3]}.minisig`,
      "-P",
      APPSTRATE_MINISIGN_PUBKEY,
    ]);
  });
});

// ─── version / arch ────────────────────────────────────────────────────────

describe("resolveDaemonVersion / resolveRunnerArch", () => {
  it("maps a dev CLI to `latest` and a release to its version", () => {
    expect(resolveDaemonVersion("0.0.0")).toBe("latest");
    expect(resolveDaemonVersion("1.4.2")).toBe("1.4.2");
  });
  it("maps node arch to release labels", () => {
    expect(resolveRunnerArch("x64")).toBe("x86_64");
    expect(resolveRunnerArch("arm64")).toBe("aarch64");
    expect(() => resolveRunnerArch("mips")).toThrow(/unsupported architecture/);
  });
});

// ─── update swap ──────────────────────────────────────────────────────────

describe("runnerUpdateCommand", () => {
  it("verifies, atomic-swaps the binary, and restarts the unit", async () => {
    const bytes = new Uint8Array([4, 2]);
    const sha = sha256Hex(bytes);
    const { fs, installed } = fakeFs();
    const { exec, calls } = fakeExec();
    // The daemon is verified against the signed checksums.txt line for the
    // runtime arch, so the manifest line must carry the resolved asset name.
    const asset = daemonAssetName(resolveRunnerArch());
    await runnerUpdateCommand({
      deps: {
        getuid: () => 0,
        fs,
        exec,
        http: fakeHttp({ binary: bytes, sha: `${sha}  ${asset}` }),
      },
    });
    expect(installed).toHaveLength(1);
    expect(installed[0]!.dest).toBe("/usr/local/bin/appstrate-runner");
    expect(installed[0]!.mode).toBe(0o755);
    expect(calls).toContainEqual(["systemctl", "restart", "appstrate-runner"]);
  });

  it("re-pins the artifacts version off the old release so the new daemon can boot", async () => {
    const bytes = new Uint8Array([4, 2]);
    const sha = sha256Hex(bytes);
    // A prior install pinned an OLD artifact release; the new daemon must not be
    // left pointing at it (a guest-protocol bump would fatally reject it).
    const { fs, files } = fakeFs({
      [RUNNER_ENV_PATH]: renderRunnerEnvFile({ ...config, artifactsVersion: "0.0.1-old" }),
    });
    const { exec } = fakeExec();
    const asset = daemonAssetName(resolveRunnerArch());
    await runnerUpdateCommand({
      deps: {
        getuid: () => 0,
        fs,
        exec,
        http: fakeHttp({ binary: bytes, sha: `${sha}  ${asset}` }),
      },
    });
    // The stale pin is gone (replaced with the new daemon version, or stripped
    // for a dev "latest" update) and the bearer token is untouched.
    expect(files[RUNNER_ENV_PATH]).not.toContain("0.0.1-old");
    expect(parseRunnerEnvFile(files[RUNNER_ENV_PATH]!).FIRECRACKER_RUNNER_TOKEN).toBe(config.token);
  });
});

// ─── enable + start ─────────────────────────────────────────────────────────

describe("enableService", () => {
  const deps = (exec: RunnerExec) => ({
    exec,
    fs: fakeFs().fs,
    http: fakeHttp({}),
    unixGetJson: async () => ({ reachable: false as const, error: "no fake socket" }),
    getuid: () => 0,
    preflight: async () => ({ ok: true, arch: "x86_64" as const, checks: [] }),
  });

  it("reloads, enables for persistence, then restarts (never `enable --now`)", async () => {
    const { exec, calls } = fakeExec();
    await enableService(deps(exec));
    expect(calls).toContainEqual(["systemctl", "daemon-reload"]);
    expect(calls).toContainEqual(["systemctl", "enable", "appstrate-runner"]);
    // `restart` is idempotent — it starts the NEW binary even when a stale
    // daemon is already active (the re-install bug `enable --now` masked).
    expect(calls).toContainEqual(["systemctl", "restart", "appstrate-runner"]);
    expect(calls).not.toContainEqual(["systemctl", "enable", "--now", "appstrate-runner"]);
  });

  it("throws with stderr when restart fails", async () => {
    const { exec } = fakeExec({
      "systemctl restart": () => ({ ok: false, exitCode: 1, stdout: "", stderr: "boom" }),
    });
    await expect(enableService(deps(exec))).rejects.toThrow(
      /restart appstrate-runner failed: boom/,
    );
  });
});

// ─── doctor assembly ───────────────────────────────────────────────────────

describe("runnerDoctor", () => {
  it("reports healthy when preflight + systemd + health + artifacts + jailer all pass", async () => {
    const envText = renderRunnerEnvFile(config);
    const marker = runnerDataPaths(config.dataDir).artifactsMarker;
    const { fs } = fakeFs({
      "/etc/appstrate-runner/env": envText,
      "/etc/systemd/system/appstrate-runner.service": "unit",
      [marker]: JSON.stringify({ version: "1.2.3", guest_protocol: 1 }),
      [runnerDataPaths(config.dataDir).jailerBin]: "<installed>",
    });
    const { exec } = fakeExec({
      "systemctl is-active": () => ({ ok: true, exitCode: 0, stdout: "active\n", stderr: "" }),
      "systemctl is-enabled": () => ({ ok: true, exitCode: 0, stdout: "enabled\n", stderr: "" }),
    });
    const report = await runnerDoctor({
      deps: {
        fs,
        exec,
        http: fakeHttp({ health: { status: 200, body: { protocol: 1, initialized: true } } }),
        preflight: async () => ({
          ok: true,
          arch: "x86_64",
          checks: [{ id: "os", label: "OS", ok: true, detail: "Linux" }],
        }),
      },
    });
    expect(report.ok).toBe(true);
    expect(report.service.active).toBe(true);
    expect(report.health.status).toBe(200);
    expect(report.artifacts.version).toBe("1.2.3");
    expect(report.artifacts.guestProtocol).toBe(1);
    expect(report.jailer.path).toBe(`${config.dataDir}/bin/jailer`);
    expect(report.jailer.installed).toBe(true);
  });

  it("reports NOT-ok when the jailer is required but missing (S-11)", async () => {
    // Everything else green — but FIRECRACKER_JAILER defaults to "on" and
    // the binary is absent: the daemon would refuse its next boot, so a
    // green doctor here would lie.
    const marker = runnerDataPaths(config.dataDir).artifactsMarker;
    const { fs } = fakeFs({
      "/etc/appstrate-runner/env": renderRunnerEnvFile(config),
      "/etc/systemd/system/appstrate-runner.service": "unit",
      [marker]: JSON.stringify({ version: "1.2.3", guest_protocol: 1 }),
    });
    const { exec } = fakeExec({
      "systemctl is-active": () => ({ ok: true, exitCode: 0, stdout: "active\n", stderr: "" }),
      "systemctl is-enabled": () => ({ ok: true, exitCode: 0, stdout: "enabled\n", stderr: "" }),
    });
    const report = await runnerDoctor({
      deps: {
        fs,
        exec,
        http: fakeHttp({ health: { status: 200, body: { protocol: 1, initialized: true } } }),
        preflight: async () => ({ ok: true, arch: "x86_64", checks: [] }),
      },
    });
    expect(report.jailer.installed).toBe(false);
    expect(report.ok).toBe(false);
  });

  // Operator settings live in a systemd drop-in; doctor reads them back
  // through `systemctl show`, overlaid by the env file (EnvironmentFile= wins).
  const doctorWithDropIn = (envText: string, shownEnvironment: string) => {
    const marker = runnerDataPaths(config.dataDir).artifactsMarker;
    const { fs } = fakeFs({
      "/etc/appstrate-runner/env": envText,
      "/etc/systemd/system/appstrate-runner.service": "unit",
      [marker]: JSON.stringify({ version: "1.2.3", guest_protocol: 1 }),
    });
    const { exec } = fakeExec({
      "systemctl is-active": () => ({ ok: true, exitCode: 0, stdout: "active\n", stderr: "" }),
      "systemctl is-enabled": () => ({ ok: true, exitCode: 0, stdout: "enabled\n", stderr: "" }),
      "systemctl show": () => ({ ok: true, exitCode: 0, stdout: shownEnvironment, stderr: "" }),
    });
    return runnerDoctor({
      deps: {
        fs,
        exec,
        http: fakeHttp({ health: { status: 200, body: { protocol: 1, initialized: true } } }),
        preflight: async () => ({ ok: true, arch: "x86_64", checks: [] }),
      },
    });
  };

  it("stays ok without the jailer when a drop-in sets FIRECRACKER_JAILER=off", async () => {
    const report = await doctorWithDropIn(
      renderRunnerEnvFile(config),
      "PATH=/usr/sbin:/usr/bin FIRECRACKER_JAILER=off\n",
    );
    expect(report.jailer.installed).toBe(false);
    expect(report.ok).toBe(true);
  });

  it("ignores `systemctl show` output when the call fails", async () => {
    const marker = runnerDataPaths(config.dataDir).artifactsMarker;
    const { fs } = fakeFs({
      "/etc/appstrate-runner/env": renderRunnerEnvFile(config),
      "/etc/systemd/system/appstrate-runner.service": "unit",
      [marker]: JSON.stringify({ version: "1.2.3", guest_protocol: 1 }),
    });
    const { exec } = fakeExec({
      "systemctl is-active": () => ({ ok: true, exitCode: 0, stdout: "active\n", stderr: "" }),
      "systemctl is-enabled": () => ({ ok: true, exitCode: 0, stdout: "enabled\n", stderr: "" }),
      "systemctl show": () => ({
        ok: false,
        exitCode: 1,
        stdout: "FIRECRACKER_JAILER=off\n",
        stderr: "",
      }),
    });
    const report = await runnerDoctor({
      deps: {
        fs,
        exec,
        http: fakeHttp({ health: { status: 200, body: { protocol: 1, initialized: true } } }),
        preflight: async () => ({ ok: true, arch: "x86_64", checks: [] }),
      },
    });
    // The jailer is absent; had the failed output been read, `off` would make this ok.
    expect(report.ok).toBe(false);
  });

  it("lets the env file win over a drop-in for the same key", async () => {
    const report = await doctorWithDropIn(
      `${renderRunnerEnvFile(config)}FIRECRACKER_JAILER=on\n`,
      "FIRECRACKER_JAILER=off\n",
    );
    expect(report.jailer.installed).toBe(false);
    expect(report.ok).toBe(false);
  });

  it("UDS install: probes /v1/health through the socket and reports it as the endpoint", async () => {
    const udsConfig: RunnerConfig = { ...config, socketPath: RUNNER_DEFAULT_SOCKET_PATH };
    const marker = runnerDataPaths(config.dataDir).artifactsMarker;
    const { fs } = fakeFs({
      "/etc/appstrate-runner/env": renderRunnerEnvFile(udsConfig),
      "/etc/systemd/system/appstrate-runner.service": "unit",
      [marker]: JSON.stringify({ version: "1.2.3", guest_protocol: 1 }),
      [runnerDataPaths(config.dataDir).jailerBin]: "<installed>",
    });
    const { exec } = fakeExec({
      "systemctl is-active": () => ({ ok: true, exitCode: 0, stdout: "active\n", stderr: "" }),
      "systemctl is-enabled": () => ({ ok: true, exitCode: 0, stdout: "enabled\n", stderr: "" }),
    });
    let tcpProbed = false;
    const unixCalls: Array<{ socketPath: string; path: string; token: string }> = [];
    const report = await runnerDoctor({
      deps: {
        fs,
        exec,
        http: {
          ...fakeHttp({}),
          async getJson() {
            tcpProbed = true;
            return { reachable: false, error: "should not be dialed" };
          },
        },
        unixGetJson: async (socketPath, path, token) => {
          unixCalls.push({ socketPath, path, token });
          return { reachable: true, status: 200, body: { protocol: 1, initialized: true } };
        },
        preflight: async () => ({ ok: true, arch: "x86_64", checks: [] }),
      },
    });
    expect(tcpProbed).toBe(false);
    expect(unixCalls).toEqual([
      { socketPath: RUNNER_DEFAULT_SOCKET_PATH, path: "/v1/health", token: config.token },
    ]);
    expect(report.ok).toBe(true);
    expect(report.health.status).toBe(200);
    // The report shows the socket path where a TCP install shows host:port.
    expect(report.health.endpoint).toBe(RUNNER_DEFAULT_SOCKET_PATH);
  });

  it("reports not-ok when the daemon is unreachable", async () => {
    const { fs } = fakeFs({ "/etc/appstrate-runner/env": renderRunnerEnvFile(config) });
    const { exec } = fakeExec({
      "systemctl is-active": () => ({ ok: false, exitCode: 3, stdout: "inactive\n", stderr: "" }),
    });
    const report = await runnerDoctor({
      deps: {
        fs,
        exec,
        http: fakeHttp({}),
        preflight: async () => ({ ok: true, arch: "x86_64", checks: [] }),
      },
    });
    expect(report.ok).toBe(false);
    expect(report.health.reachable).toBe(false);
  });
});

// ─── health poll (warming up vs crash-looped) ──────────────────────────────

describe("pollHealth", () => {
  const cfg = { port: 3100, token: "t".repeat(48) };

  it("returns true as soon as the daemon serves 200", async () => {
    const http = fakeHttp({ health: { status: 200, body: {} } });
    const { exec } = fakeExec();
    expect(await pollHealth(cfg, { exec, http }, 5000)).toBe(true);
  });

  it("bails early with the journal tail when the unit parked in `failed`", async () => {
    const http = fakeHttp({}); // getJson unreachable → never 200.
    const { exec } = fakeExec({
      "systemctl is-failed": () => ({ ok: true, exitCode: 0, stdout: "failed\n", stderr: "" }),
      journalctl: () => ({
        ok: true,
        exitCode: 0,
        stdout: "boot line\nFatalArtifactsError: rootfs sha mismatch\n",
        stderr: "",
      }),
    });
    await expect(pollHealth(cfg, { exec, http }, 5000)).rejects.toThrow(
      /did not stay running[\s\S]*FatalArtifactsError/,
    );
  });

  it("bails early when the unit is inactive (stopped)", async () => {
    const http = fakeHttp({});
    const { exec } = fakeExec({
      "systemctl is-active": () => ({ ok: false, exitCode: 3, stdout: "inactive\n", stderr: "" }),
    });
    await expect(pollHealth(cfg, { exec, http }, 5000)).rejects.toThrow(/inactive/);
  });

  it("returns false (still warming up) when the deadline elapses", async () => {
    const http = fakeHttp({}); // never 200.
    const { exec } = fakeExec();
    // timeoutMs 0 → the loop never enters; no 3s sleeps in the test.
    expect(await pollHealth(cfg, { exec, http }, 0)).toBe(false);
  });

  it("UDS install: probes through the unix socket, never the TCP seam", async () => {
    const unixCalls: Array<{ socketPath: string; path: string; token: string }> = [];
    let tcpProbed = false;
    const http: RunnerHttp = {
      ...fakeHttp({}),
      async getJson() {
        tcpProbed = true;
        return { reachable: false, error: "should not be dialed" };
      },
    };
    const { exec } = fakeExec();
    const ok = await pollHealth(
      { ...cfg, socketPath: RUNNER_DEFAULT_SOCKET_PATH },
      {
        exec,
        http,
        unixGetJson: async (socketPath, path, token) => {
          unixCalls.push({ socketPath, path, token });
          return { reachable: true, status: 200, body: {} };
        },
      },
      5000,
    );
    expect(ok).toBe(true);
    expect(tcpProbed).toBe(false);
    expect(unixCalls).toEqual([
      { socketPath: RUNNER_DEFAULT_SOCKET_PATH, path: "/v1/health", token: cfg.token },
    ]);
  });
});

// ─── uninstall ──────────────────────────────────────────────────────────────

describe("runnerUninstallCommand", () => {
  it("stops+disables the unit and removes binary, unit, drop-in, config, and data (--yes)", async () => {
    const { fs, removed } = fakeFs();
    const { exec, calls } = fakeExec();
    await runnerUninstallCommand({ yes: true, deps: { getuid: () => 0, fs, exec } });

    // systemctl lifecycle: stop → disable → daemon-reload → reset-failed.
    expect(calls).toContainEqual(["systemctl", "stop", "appstrate-runner"]);
    expect(calls).toContainEqual(["systemctl", "disable", "appstrate-runner"]);
    expect(calls).toContainEqual(["systemctl", "daemon-reload"]);
    expect(calls).toContainEqual(["systemctl", "reset-failed", "appstrate-runner"]);

    // Every install artefact is removed, including the drop-in dir and the
    // default state root.
    expect(removed).toContain(RUNNER_UNIT_PATH);
    expect(removed).toContain(`${RUNNER_UNIT_PATH}.d`);
    expect(removed).toContain(RUNNER_BIN_PATH);
    expect(removed).toContain(RUNNER_ETC_DIR);
    expect(removed).toContain(RUNNER_DATA_DIR);
  });

  it("preserves the state dir with --keep-data", async () => {
    const { fs, removed } = fakeFs();
    const { exec } = fakeExec();
    await runnerUninstallCommand({
      yes: true,
      keepData: true,
      deps: { getuid: () => 0, fs, exec },
    });

    expect(removed).toContain(RUNNER_BIN_PATH);
    expect(removed).toContain(RUNNER_ETC_DIR);
    // The state root (kernel/rootfs/runs) is intentionally kept.
    expect(removed).not.toContain(RUNNER_DATA_DIR);
  });

  it("recovers a non-default data dir from the env file (FIRECRACKER_KERNEL_PATH)", async () => {
    const { fs, removed } = fakeFs({
      [RUNNER_ENV_PATH]: "FIRECRACKER_KERNEL_PATH=/srv/runner/vmlinux\n",
    });
    const { exec } = fakeExec();
    await runnerUninstallCommand({ yes: true, deps: { getuid: () => 0, fs, exec } });

    expect(removed).toContain("/srv/runner");
    expect(removed).not.toContain(RUNNER_DATA_DIR);
  });

  it("is idempotent — removing an absent install never throws", async () => {
    const { fs, removed } = fakeFs(); // empty: nothing on disk
    const { exec } = fakeExec();
    await runnerUninstallCommand({ yes: true, deps: { getuid: () => 0, fs, exec } });
    // Still targets the canonical paths (remove is rm -rf → no-op on missing).
    expect(removed).toContain(RUNNER_BIN_PATH);
  });
});

// ─── uninstall data-dir guard ───────────────────────────────────────────────

describe("assertSaneDataDir", () => {
  it("accepts absolute paths at least two segments deep", () => {
    expect(assertSaneDataDir("/var/lib/appstrate-runner")).toBe("/var/lib/appstrate-runner");
    expect(assertSaneDataDir("/srv/runner")).toBe("/srv/runner");
    expect(assertSaneDataDir(RUNNER_DATA_DIR)).toBe(RUNNER_DATA_DIR);
    // Dot segments normalize before the depth check (trailing slash is kept).
    expect(assertSaneDataDir("/srv/./runner/")).toBe("/srv/runner/");
  });

  it("refuses relative paths", () => {
    expect(() => assertSaneDataDir("srv/runner")).toThrow(/Refusing to use/);
    expect(() => assertSaneDataDir("./data")).toThrow(/Refusing to use/);
  });

  it("refuses the filesystem root", () => {
    expect(() => assertSaneDataDir("/")).toThrow(/Refusing to use/);
    // `..` climbing must not sneak past the depth check either.
    expect(() => assertSaneDataDir("/srv/runner/../..")).toThrow(/Refusing to use/);
  });

  it("refuses single-segment paths", () => {
    expect(() => assertSaneDataDir("/srv")).toThrow(/Refusing to use/);
    expect(() => assertSaneDataDir("/vmlinux")).toThrow(/Refusing to use/);
  });
});

describe("resolveUninstallDataDir", () => {
  it("refuses an explicit --data-dir / (would rm -rf the filesystem root)", async () => {
    const { fs } = fakeFs();
    await expect(resolveUninstallDataDir("/", { fs })).rejects.toThrow(/Refusing to use/);
  });

  it("refuses a kernel pin at the root (FIRECRACKER_KERNEL_PATH=/vmlinux → dirname /)", async () => {
    const { fs } = fakeFs({ [RUNNER_ENV_PATH]: "FIRECRACKER_KERNEL_PATH=/vmlinux\n" });
    await expect(resolveUninstallDataDir(undefined, { fs })).rejects.toThrow(/Refusing to use/);
  });

  it("accepts a sane kernel pin and returns its directory", async () => {
    const { fs } = fakeFs({ [RUNNER_ENV_PATH]: "FIRECRACKER_KERNEL_PATH=/srv/runner/vmlinux\n" });
    expect(await resolveUninstallDataDir(undefined, { fs })).toBe("/srv/runner");
  });

  it("falls back to the compiled default (itself guard-checked)", async () => {
    const { fs } = fakeFs();
    expect(await resolveUninstallDataDir(undefined, { fs })).toBe(RUNNER_DATA_DIR);
  });
});

// ─── staged daemon promotion ────────────────────────────────────────────────

describe("promoteStagedDaemon", () => {
  const staged = "/usr/local/bin/.appstrate-runner-x86_64.download";

  it("promotes the staged binary onto the daemon path", async () => {
    const { fs, installed, removed } = fakeFs({ [staged]: "<staged>" });
    await promoteStagedDaemon({ fs }, staged);
    expect(installed).toEqual([{ dest: RUNNER_BIN_PATH, bytes: new Uint8Array(), mode: 0o755 }]);
    expect(removed).toEqual([]);
  });

  it("removes the staged file when promotion fails (no ~70 MB orphan)", async () => {
    const { fs, removed } = fakeFs({ [staged]: "<staged>" });
    fs.promoteFile = async () => {
      throw new Error("EACCES: chmod failed");
    };
    await expect(promoteStagedDaemon({ fs }, staged)).rejects.toThrow(/EACCES/);
    expect(removed).toEqual([staged]);
  });

  it("rethrows the promotion error even if the staged cleanup itself fails", async () => {
    const { fs } = fakeFs({ [staged]: "<staged>" });
    fs.promoteFile = async () => {
      throw new Error("rename failed");
    };
    fs.remove = async () => {
      throw new Error("rm failed");
    };
    await expect(promoteStagedDaemon({ fs }, staged)).rejects.toThrow(/rename failed/);
  });
});
