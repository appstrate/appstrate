// SPDX-License-Identifier: Apache-2.0

/**
 * Docker adapter — credential delivery into the runner container.
 *
 * Two things the runner receives at `docker create` time carry live credential
 * material: the 0600 `--env-file` (`delivery.env`) and the `delivery.files`
 * mounts (AFPS §7.6, CC-5). Both are exercised here through the REAL
 * `adapter.spawn()`, with `Bun.spawn` stubbed so no docker daemon is involved:
 * `dockerExec` resolves the CLI through `globalThis.Bun.spawn` and
 * `SubprocessTransport` only spawns on `start()`, which spawn() never calls.
 *
 * Runs fully in-process — no Docker.
 */

import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import {
  createDockerIntegrationRuntimeAdapter,
  runnerLimitFlags,
  stageFileMountsOnHost,
  writeSecretEnvFile,
} from "../integration-runtime-adapter-docker.ts";
import {
  selectIntegrationRuntimeAdapter,
  type RuntimeEgressContext,
} from "../integration-runtime-adapter.ts";
import { runnerKeyOf } from "../runner-peers.ts";

const CONN_A = { id: "conn-a", label: "work", accountId: null };

const FAKE_CONTAINER_ID = "c0ffee1234567890";

interface DockerCall {
  args: string[];
  env: Record<string, string>;
  /** Contents of the `--env-file` at the moment docker was invoked, if any. */
  envFileBody?: string;
  /** Bytes streamed on stdin (`docker cp -`). */
  stdinBytes?: Uint8Array;
}

/**
 * Replace `Bun.spawn` with a fake `docker` for the duration of `body`.
 * Restored in a `finally` — `bun test` runs every file in one process, so a
 * leaked stub would poison unrelated suites.
 */
/**
 * Minimal USTAR reader — just enough to assert what the adapter streamed.
 * Deliberately independent of the writer under test: a reader that shared the
 * writer's code could not catch a header the writer got wrong.
 */
function parseUstar(
  bytes: Uint8Array,
): Map<string, { content: Uint8Array; mode: number; uid: number; gid: number }> {
  const out = new Map<string, { content: Uint8Array; mode: number; uid: number; gid: number }>();
  const dec = new TextDecoder();
  const field = (off: number, at: number, len: number) =>
    dec
      .decode(bytes.subarray(off + at, off + at + len))
      .replace(/\0.*$/, "")
      .trim();

  for (let off = 0; off + 512 <= bytes.length;) {
    const name = field(off, 0, 100);
    if (name === "") break; // EOF blocks
    const mode = parseInt(field(off, 100, 8) || "0", 8);
    const uid = parseInt(field(off, 108, 8) || "0", 8);
    const gid = parseInt(field(off, 116, 8) || "0", 8);
    const size = parseInt(field(off, 124, 12) || "0", 8);
    const typeflag = field(off, 156, 1);
    const body = bytes.subarray(off + 512, off + 512 + size);
    if (typeflag !== "5") out.set(name, { content: body, mode, uid, gid });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

async function withFakeDocker<T>(
  body: (calls: DockerCall[]) => Promise<T>,
  /** Stdout for a call other than `create` (default: empty). */
  respond: (args: string[]) => string = () => "",
): Promise<T> {
  const calls: DockerCall[] = [];
  const globalBun = globalThis as unknown as { Bun: { spawn: unknown } };
  const original = globalBun.Bun.spawn;
  globalBun.Bun.spawn = (cmd: string[], opts: { env: Record<string, string>; stdin?: unknown }) => {
    const args = cmd.slice(1);
    const call: DockerCall = { args, env: opts.env };
    // `docker cp -` carries the staged tree as a USTAR archive on stdin; it is
    // the only place the delivered bytes appear, so capture it here.
    if (opts.stdin instanceof Uint8Array) {
      call.stdinBytes = opts.stdin;
    }
    // `docker create` reads the env-file synchronously and the adapter deletes
    // it the moment create returns — capture it here or never.
    const envFileIdx = args.indexOf("--env-file");
    if (envFileIdx !== -1 && args[envFileIdx + 1]) {
      call.envFileBody = readFileSync(args[envFileIdx + 1]!, "utf8");
    }
    calls.push(call);
    const stdout = args[0] === "create" ? FAKE_CONTAINER_ID : respond(args);
    return {
      stdout: new Response(stdout).body!,
      stderr: new Response("").body!,
      exited: Promise.resolve(0),
      kill: () => {},
    };
  };
  try {
    return await body(calls);
  } finally {
    globalBun.Bun.spawn = original;
  }
}

function spec(overrides: Partial<IntegrationSpawnSpec> = {}): IntegrationSpawnSpec {
  return {
    integrationId: "@tractr/gmail",
    namespace: "gmail",
    connection: CONN_A,
    sourceKind: "local",
    manifest: {
      name: "@tractr/gmail",
      version: "1.0.0",
      server: { type: "node", entry_point: "./server.js" },
    },
    spawnEnv: {},
    ...overrides,
  } as IntegrationSpawnSpec;
}

function dockerAdapter() {
  return selectIntegrationRuntimeAdapter({
    INTEGRATION_RUNTIME_ADAPTER: "docker",
  } as NodeJS.ProcessEnv);
}

/** Set `RUN_ID` (the sidecar's per-run network) for the duration of `body`. */
async function withRunId<T>(runId: string | undefined, body: () => Promise<T>): Promise<T> {
  const previous = process.env.RUN_ID;
  if (runId === undefined) delete process.env.RUN_ID;
  else process.env.RUN_ID = runId;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env.RUN_ID;
    else process.env.RUN_ID = previous;
  }
}

/** A docker adapter prepared on run `runId`'s network, as `bootIntegrations` leaves it. */
async function preparedDockerAdapter(
  runId = "run-123456789",
): Promise<ReturnType<typeof dockerAdapter>> {
  const adapter = dockerAdapter();
  await withRunId(runId, () => adapter.prepare(runId));
  return adapter;
}

async function spawnWith(
  calls: DockerCall[],
  s: IntegrationSpawnSpec,
): Promise<ReturnType<typeof dockerAdapter>> {
  const adapter = await preparedDockerAdapter();
  await adapter.spawn({
    runId: "run-123456789",
    spec: s,
    bundleRoot: "/tmp/bundle-does-not-need-to-exist",
    egress: null,
    workspaceHandle: null,
    onStderrLine: () => {},
  });
  expect(calls.some((c) => c.args[0] === "create")).toBe(true);
  return adapter;
}

describe("writeSecretEnvFile — docker --env-file line containment", () => {
  it("writes one KEY=VALUE line per entry", async () => {
    const { path } = await writeSecretEnvFile({ A: "1", B: "two" });
    expect(await readFile(path, "utf8")).toBe("A=1\nB=two");
    // 0600 so only the sidecar uid can read the decrypted values.
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("refuses a value containing a newline", async () => {
    // A GCP service-account `private_key`, an SSH key, or a token pasted with
    // a trailing newline all reach `delivery.env` this way. Docker resolves a
    // line with no `=` against its OWN environment, so the injected line below
    // would have copied the sidecar's RUN_TOKEN into the runner.
    await expect(
      writeSecretEnvFile({ GCP_KEY: "-----BEGIN PRIVATE KEY-----\nRUN_TOKEN" }),
    ).rejects.toThrow(/GCP_KEY/);
  });

  it("refuses an EMBEDDED carriage return", async () => {
    // Docker's scanner (`bufio.ScanLines`) strips a trailing `\r` but leaves a
    // lone interior one attached to the value; other readers treat it as a
    // line break. The embedded case stays closed.
    await expect(writeSecretEnvFile({ K: "a\rb" })).rejects.toThrow(/"K"/);
    await expect(writeSecretEnvFile({ K: "a\r\nRUN_TOKEN" })).rejects.toThrow(/"K"/);
  });

  it("accepts a value that merely ENDS with a newline", async () => {
    // The motivating case in this function's own docstring: a token pasted
    // with a trailing newline. Entries are joined with `\n`, so a trailing
    // newline produces an EMPTY line, which docker's parser skips (`len(line)
    // > 0` guard) — no bare-name line, no environ resolution. Refusing it
    // turned a working integration into `ok:false` and aborted the run, and
    // diverged by tier (process/Firecracker pass env directly and kept
    // working).
    const { path } = await writeSecretEnvFile({ TOKEN: "tok-123\n", B: "x\r\n" });
    expect(await readFile(path, "utf8")).toBe("TOKEN=tok-123\nB=x");
  });

  it("refuses a key that is not a portable env-var name", async () => {
    // An empty key emits `=<value>` and docker answers `no variable name on
    // line '=<value>'` — echoing the DECRYPTED credential into `failed[].error`
    // on the unauthenticated boot report. A key containing `=` silently sets a
    // different variable (docker splits on the first `=`).
    await expect(writeSecretEnvFile({ "": "s3cr3t-value" })).rejects.toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining("s3cr3t-value") as unknown as string,
      }),
    );
    await expect(writeSecretEnvFile({ "A=B": "v" })).rejects.toThrow(/"A=B"/);
    await expect(writeSecretEnvFile({ "#K": "v" })).rejects.toThrow(/"#K"/);
    await expect(writeSecretEnvFile({ "K\nINJECTED": "v" })).rejects.toThrow(/INJECTED/);
    await expect(writeSecretEnvFile({ "1BAD": "v" })).rejects.toThrow(/"1BAD"/);
    await expect(writeSecretEnvFile({ "HAS SPACE": "v" })).rejects.toThrow(/"HAS SPACE"/);
  });

  it("accepts a value starting with '#' or '='", async () => {
    // Neither is a docker parse hazard: a `#` comment is only recognised at
    // LINE start and the value never is, and `SplitN(line, "=", 2)` gives the
    // whole remainder to the value. Refusing them broke passwords.
    const { path } = await writeSecretEnvFile({ P: "#hash-first", Q: "=equals-first" });
    expect(await readFile(path, "utf8")).toBe("P=#hash-first\nQ==equals-first");
  });

  it("never names the value in the rejection", async () => {
    const secret = "ya29.SUPER-SECRET-VALUE";
    await expect(writeSecretEnvFile({ TOKEN: `${secret}\nRUN_TOKEN` })).rejects.toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining("SUPER-SECRET-VALUE") as unknown as string,
      }),
    );
  });
});

describe("docker adapter spawn — credential env delivery", () => {
  it("rejects the spawn before creating a container when a value would break its line", async () => {
    await withFakeDocker(async (calls) => {
      const adapter = await preparedDockerAdapter();
      await expect(
        adapter.spawn({
          runId: "run-123456789",
          spec: spec({ spawnEnv: { GCP_KEY: "line1\nPROXY_URL" } }),
          bundleRoot: "/tmp/bundle-does-not-need-to-exist",
          egress: null,
          workspaceHandle: null,
          onStderrLine: () => {},
        }),
      ).rejects.toThrow(/GCP_KEY/);
      expect(calls.some((c) => c.args[0] === "create")).toBe(false);
    });
  });

  it("passes the docker CLI an explicit minimal env, never the sidecar's own", async () => {
    // Defence in depth for the same defect: docker resolves an `=`-less
    // env-file line from the CLI process's environment, and `Bun.spawn`
    // defaults that to `process.env` — the sidecar's whole environ.
    const previous = process.env.RUN_TOKEN;
    process.env.RUN_TOKEN = "rt-must-not-leak";
    try {
      await withFakeDocker(async (calls) => {
        await spawnWith(calls, spec({ spawnEnv: { OK: "value" } }));
        for (const call of calls) {
          expect(
            Object.keys(call.env).every((k) => ["PATH", "HOME", "DOCKER_HOST"].includes(k)),
          ).toBe(true);
          expect(call.env.RUN_TOKEN).toBeUndefined();
        }
      });
    } finally {
      if (previous === undefined) delete process.env.RUN_TOKEN;
      else process.env.RUN_TOKEN = previous;
    }
  });

  it("never hands the runner the sidecar's own control-port token", async () => {
    // The defect this whole boundary exists for: the runner sits on the SAME
    // per-run Docker network as the sidecar and resolves it by name, so the
    // only thing keeping it off the control port is not holding SIDECAR_AUTH_TOKEN.
    // The adapter builds runner env from the integration spec alone (env-file)
    // plus the proxy / CA / workspace routing block — never from its own
    // environ — and this pins that.
    const previous = process.env.SIDECAR_AUTH_TOKEN;
    process.env.SIDECAR_AUTH_TOKEN = "sat-must-not-leak";
    try {
      await withFakeDocker(async (calls) => {
        await spawnWith(calls, spec({ spawnEnv: { OK: "value" } }));
        const create = calls.find((c) => c.args[0] === "create")!;
        // Not on argv, not in the docker CLI's own environ, not in the
        // 0600 env-file docker bakes into the container config.
        expect(create.args.join(" ")).not.toContain("sat-must-not-leak");
        expect(create.env.SIDECAR_AUTH_TOKEN).toBeUndefined();
        expect(create.envFileBody ?? "").not.toContain("sat-must-not-leak");
        // Positive control: the env-file IS the delivery channel and it did
        // carry this spawn's own value, so the three assertions above are
        // about the token and not about an empty container config.
        expect(create.envFileBody).toBe("OK=value");
      });
    } finally {
      if (previous === undefined) delete process.env.SIDECAR_AUTH_TOKEN;
      else process.env.SIDECAR_AUTH_TOKEN = previous;
    }
  });

  it("still delivers a well-formed env-file off the command line", async () => {
    await withFakeDocker(async (calls) => {
      await spawnWith(calls, spec({ spawnEnv: { API_TOKEN: "tok-123" } }));
      const create = calls.find((c) => c.args[0] === "create")!;
      expect(create.envFileBody).toBe("API_TOKEN=tok-123");
      // Secrets must never ride argv (`/proc/<pid>/cmdline` is world-readable).
      expect(create.args.join(" ")).not.toContain("tok-123");
    });
  });
});

describe("stageFileMountsOnHost — delivery.files (AFPS §7.6, CC-5)", () => {
  it("stages two entries as two distinct host files", async () => {
    // The regression: the host filename was `f-${hostTempFiles.length}` off a
    // counter pushed to once BEFORE the loop, so every entry wrote to `f-1`.
    // Iteration 1 chmod'ed it 0400 and iteration 2's writeFile died with
    // EACCES (the sidecar is `nobody:nobody`, no CAP_DAC_OVERRIDE), so no
    // integration with two `delivery.files` entries could boot.
    const dir = await stageFileMountsOnHost({
      "/run/creds/client.pem": {
        content_b64: Buffer.from("CERT").toString("base64"),
        mode: "0400",
      },
      "/run/creds/client.key": { content_b64: Buffer.from("KEY").toString("base64"), mode: "0400" },
    });
    expect(await readFile(join(dir, "run/creds/client.pem"), "utf8")).toBe("CERT");
    expect(await readFile(join(dir, "run/creds/client.key"), "utf8")).toBe("KEY");
    expect((await stat(join(dir, "run/creds/client.pem"))).mode & 0o777).toBe(0o400);
  });

  it("mirrors the container path so one `docker cp` carries the nesting", async () => {
    const dir = await stageFileMountsOnHost({
      "/etc/appstrate/certs/deep/ca.pem": {
        content_b64: Buffer.from("CA").toString("base64"),
        mode: "0444",
      },
    });
    expect(await readFile(join(dir, "etc/appstrate/certs/deep/ca.pem"), "utf8")).toBe("CA");
    // Staged parents are 0755, not 0777. Every one of them maps onto a REAL
    // runner directory (`/etc`, `/run`, `/usr/local/bin`), so if the archive's
    // directory mode is applied on extraction, 0777 world-writes them.
    expect((await stat(join(dir, "etc"))).mode & 0o777).toBe(0o755);
    expect((await stat(join(dir, "etc/appstrate"))).mode & 0o777).toBe(0o755);
  });

  it("stages the sticky dirs sticky and the root traversable", async () => {
    // The root entry is shipped as `docker cp <root>/. <id>:/`, whose tar
    // carries a `./` header. `mkdtemp` leaves it 0700: if directory modes are
    // applied on extraction, `/` becomes 0700 and every runner image (all five
    // run `USER runner:runner`, uid 1001) fails to traverse it.
    const dir = await stageFileMountsOnHost({
      "/tmp/session/cookie.txt": { content_b64: Buffer.from("C").toString("base64"), mode: "0400" },
      "/run/creds/k.pem": { content_b64: Buffer.from("K").toString("base64"), mode: "0400" },
    });
    expect((await stat(dir)).mode & 0o7777).toBe(0o755);
    // `/tmp` is 1777 in every base image; narrowing it to 0755 would break
    // every runtime that writes there.
    expect((await stat(join(dir, "tmp"))).mode & 0o7777).toBe(0o1777);
    expect((await stat(join(dir, "tmp/session"))).mode & 0o7777).toBe(0o755);
    expect((await stat(join(dir, "run"))).mode & 0o7777).toBe(0o755);
  });

  it("refuses a mount under /usr or /workspace", async () => {
    // Both are real runner directories whose mode and ownership a staged
    // parent would carry: `/workspace` is the per-run volume SHARED with every
    // runner of the run (chowned 1001:1001 at create time), and `/usr` is the
    // image's own tree. Neither is a credential destination.
    for (const bad of ["/usr/local/bin/creds", "/workspace/token.json", "/workspace"]) {
      await expect(
        stageFileMountsOnHost({
          [bad]: { content_b64: Buffer.from("x").toString("base64"), mode: "0400" },
        }),
      ).rejects.toThrow(/unsafe container path/);
    }
  });

  it("decodes binary content losslessly", async () => {
    const bytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) bytes[i] = i;
    const dir = await stageFileMountsOnHost({
      "/run/creds/blob.bin": { content_b64: Buffer.from(bytes).toString("base64"), mode: "0400" },
    });
    const onDisk = await readFile(join(dir, "run/creds/blob.bin"));
    expect(onDisk.length).toBe(256);
    for (let i = 0; i < 256; i++) expect(onDisk[i]).toBe(i);
  });

  it("refuses an unsafe container path", async () => {
    await expect(
      stageFileMountsOnHost({
        "/etc/passwd": { content_b64: Buffer.from("x").toString("base64"), mode: "0400" },
      }),
    ).rejects.toThrow(/unsafe container path/);
  });

  it("refuses a path that would escape the staging root on the host", async () => {
    // The platform-side resolver strips `..`, but the mirror is the first
    // scheme where a `..` that got through would write outside os.tmpdir().
    //
    // Which floor catches it MOVED, and the message says so: the container
    // path is canonicalized before it is judged now, so `/../../etc/cron.d/pwn`
    // clamps to `/etc/cron.d/pwn` and the safe-path floor refuses it one check
    // earlier, for naming a cron drop-in. That is the point of canonicalizing
    // — a spelling no longer decides a verdict — and it leaves the containment
    // check below as a third floor that nothing currently reaches. Keep it:
    // it is the only thing standing between a future non-canonical input and
    // a write outside the staging root.
    await expect(
      stageFileMountsOnHost({
        "/../../etc/cron.d/pwn": { content_b64: Buffer.from("x").toString("base64"), mode: "0400" },
      }),
    ).rejects.toThrow(/unsafe container path/);
  });
});

describe("docker adapter spawn — delivery.files copy", () => {
  it("ships every entry in ONE `docker cp` of the staged mirror into /", async () => {
    await withFakeDocker(async (calls) => {
      const adapter = await spawnWith(
        calls,
        spec({
          fileMounts: {
            "/run/creds/client.pem": {
              content_b64: Buffer.from("CERT").toString("base64"),
              mode: "0400",
            },
            "/run/creds/client.key": {
              content_b64: Buffer.from("KEY").toString("base64"),
              mode: "0400",
            },
          },
        }),
      );
      // No `docker exec` at all: the container is still in `Created` state at
      // this point, and the daemon answers 409 to exec against one that was
      // never started — the `mkdir -p` pre-create could never have run.
      expect(calls.some((c) => c.args[0] === "exec")).toBe(false);
      const mountCps = calls.filter(
        (c) => c.args[0] === "cp" && c.args[2] === `${FAKE_CONTAINER_ID}:/`,
      );
      expect(mountCps).toHaveLength(1);
      // The mirror rides stdin as a USTAR archive rather than a host path, so
      // the entries can be re-owned to the runner uid — `docker cp <hostdir>`
      // stamped them with the SIDECAR's uid, and an owner-only 0400 mode then
      // locked the runner (uid 1001) out of its own credential.
      expect(mountCps[0]!.args[1]).toBe("-");
      const archive = parseUstar(mountCps[0]!.stdinBytes!);

      const pem = archive.get("run/creds/client.pem");
      const key = archive.get("run/creds/client.key");
      expect(new TextDecoder().decode(pem!.content)).toBe("CERT");
      expect(new TextDecoder().decode(key!.content)).toBe("KEY");

      // The mode stays exactly what the manifest asked for: the bug was
      // ownership, and widening 0400 would have been a workaround, not a fix.
      expect(pem!.mode).toBe(0o400);
      expect(key!.mode).toBe(0o400);
      for (const entry of archive.values()) {
        expect(entry.uid).toBe(1001);
        expect(entry.gid).toBe(1001);
      }
      await adapter.shutdown();
    });
  });
});

describe("docker adapter — runner peer attribution (#1458)", () => {
  /** A peer at `address`; the docker attribution ignores everything else. */
  const at = (address: string) => ({
    address,
    port: 40000,
    listener: { address: "172.18.0.10", port: 8080 },
  });

  it("attributes a spawned runner's address on the run network to its connection", async () => {
    let members: Record<string, { Name: string; IPv4Address: string }> = {};
    const respond = (args: string[]) =>
      args[0] === "network" ? JSON.stringify([{ Containers: members }]) : "";
    await withRunId("run-peers-1", () =>
      withFakeDocker(async (calls) => {
        const adapter = dockerAdapter();
        await adapter.prepare("run-peers-1");
        await adapter.spawn({
          runId: "run-peers-1",
          spec: spec(),
          bundleRoot: "/tmp/bundle-does-not-need-to-exist",
          egress: null,
          workspaceHandle: null,
          onStderrLine: () => {},
        });
        const create = calls.find((c) => c.args[0] === "create")!;
        const name = create.args[create.args.indexOf("--name") + 1]!;
        members = {
          a: { Name: name, IPv4Address: "172.18.0.3/16" },
          b: { Name: "appstrate-agent", IPv4Address: "172.18.0.2/16" },
        };

        const attribute = adapter.peerAttribution();
        expect(await attribute(at("172.18.0.3"))).toBe(runnerKeyOf(spec()));
        expect(await attribute(at("172.18.0.3"))).not.toBe("@tractr/gmail");
        expect(await attribute(at("172.18.0.2"))).toBeNull();
        expect(await attribute(at("172.18.0.9"))).toBeNull();
        expect(calls.find((c) => c.args[0] === "network")!.args).toEqual([
          "network",
          "inspect",
          "appstrate-exec-run-peers-1",
        ]);
        await adapter.shutdown();
      }, respond),
    );
  });
});

describe("docker adapter — per-run network is mandatory (#1819)", () => {
  it("refuses to prepare without RUN_ID, touching no docker state", async () => {
    await withRunId(undefined, () =>
      withFakeDocker(async (calls) => {
        await expect(dockerAdapter().prepare("run-no-network")).rejects.toThrow(
          /RUN_ID is not set/,
        );
        expect(calls).toEqual([]);
      }),
    );
  });

  it("refuses to spawn a runner before prepare(), creating no container", async () => {
    await withFakeDocker(async (calls) => {
      await expect(
        dockerAdapter().spawn({
          runId: "run-123456789",
          spec: spec(),
          bundleRoot: "/tmp/bundle-does-not-need-to-exist",
          egress: null,
          workspaceHandle: null,
          onStderrLine: () => {},
        }),
      ).rejects.toThrow(/before prepare/);
      expect(calls).toEqual([]);
    });
  });

  it("joins every runner to the run's network and routes it to the sidecar alias", async () => {
    await withFakeDocker(async (calls) => {
      const adapter = dockerAdapter();
      const ctx = await withRunId("run-net-1", () => adapter.prepare("run-net-1"));
      expect(ctx.listenerBindHost).toBe("0.0.0.0");
      expect(ctx.proxyUrlFor(8443)).toBe("http://sidecar:8443");
      await adapter.spawn({
        runId: "run-net-1",
        spec: spec(),
        bundleRoot: "/tmp/bundle-does-not-need-to-exist",
        egress: null,
        workspaceHandle: null,
        onStderrLine: () => {},
      });
      const create = calls.find((c) => c.args[0] === "create")!;
      expect(create.args[create.args.indexOf("--network") + 1]).toBe("appstrate-exec-run-net-1");
      await adapter.shutdown();
    });
  });
});

describe("DockerRuntimeAdapter.spawn — run size and working directory", () => {
  const workspace = { mount: "/workspace", access: "rw" } as const;
  const handle = { kind: "volume", name: "appstrate-ws-run-1" } as const;

  async function createArgs(
    s: IntegrationSpawnSpec,
    resources?: { memoryBytes: number; nanoCpus: number },
    hostCpus = "8",
  ) {
    return withFakeDocker(
      async (calls) => {
        const adapter = await preparedDockerAdapter();
        await adapter.spawn({
          runId: "run-123456789",
          spec: s,
          bundleRoot: "/tmp/bundle-does-not-need-to-exist",
          egress: null,
          workspaceHandle: handle,
          onStderrLine: () => {},
          ...(resources ? { resources } : {}),
        });
        await adapter.shutdown();
        return calls.find((c) => c.args[0] === "create")!.args;
      },
      (args) => (args[0] === "info" ? hostCpus : ""),
    );
  }

  const flag = (args: string[], name: string) =>
    args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

  it("gives the sized runner the run size and the workspace as working directory", async () => {
    const args = await createArgs(spec({ workspaceMount: workspace, sized: true }), {
      memoryBytes: 2147483648,
      nanoCpus: 1_500_000_000,
    });
    expect(flag(args, "--memory")).toBe("2147483648");
    expect(flag(args, "--memory-swap")).toBe("2147483648");
    expect(flag(args, "--cpus")).toBe("1.500");
    expect(flag(args, "--pids-limit")).toBe("256");
    expect(flag(args, "--workdir")).toBe("/workspace");
  });

  it("bounds the sized runner's CPUs by the engine's own CPU count", async () => {
    const args = await createArgs(
      spec({ workspaceMount: workspace, sized: true }),
      { memoryBytes: 2147483648, nanoCpus: 6_000_000_000 },
      "4\n",
    );
    expect(flag(args, "--cpus")).toBe("4.000");
  });

  it("keeps every other runner at the default limits, in its bundle directory", async () => {
    const args = await createArgs(spec({ workspaceMount: workspace }));
    expect(flag(args, "--memory")).toBe("256m");
    expect(args).not.toContain("--cpus");
    expect(args).not.toContain("--workdir");
  });

  it("states the limits in one place: the sized runner gets the run's memory without swap, its CPUs, and the agent's process cap", () => {
    expect(runnerLimitFlags(undefined)).toEqual(["--memory", "256m", "--pids-limit", "128"]);
    const size = (nanoCpus: number) => ({
      resources: { memoryBytes: 1073741824, nanoCpus },
      hostCpus: 8,
    });
    expect(runnerLimitFlags(size(1e9))).toEqual([
      "--memory",
      "1073741824",
      "--memory-swap",
      "1073741824",
      "--cpus",
      "1.000",
      "--pids-limit",
      "256",
    ]);
    // Under the engine's floor (0.01): raised to it, never rounded to "0.000" (no limit at all).
    expect(flag(runnerLimitFlags(size(4_000_000)), "--cpus")).toBe("0.010");
    expect(flag(runnerLimitFlags(size(1)), "--cpus")).toBe("0.010");
    // Past the engine's CPU count (which it refuses): lowered to it.
    expect(flag(runnerLimitFlags(size(16e9)), "--cpus")).toBe("8.000");
  });
});

describe("docker create — the runner's confinement", () => {
  const handle = { kind: "volume", name: "appstrate-ws-run-1" } as const;
  const size = { memoryBytes: 1073741824, nanoCpus: 2_000_000_000 };
  const proxied = {
    proxyUrl: "http://sidecar:39001",
    caCertHostPath: null,
    policy: { authorizedUris: [], allowAllUris: true },
  } as unknown as RuntimeEgressContext;

  async function createArgs(
    s: IntegrationSpawnSpec,
    options: { resources?: typeof size; egress?: RuntimeEgressContext } = {},
  ): Promise<string[]> {
    return withFakeDocker(
      async (calls) => {
        const adapter = await preparedDockerAdapter();
        await adapter.spawn({
          runId: "run-123456789",
          spec: s,
          bundleRoot: "/tmp/bundle-does-not-need-to-exist",
          egress: options.egress ?? null,
          workspaceHandle: handle,
          onStderrLine: () => {},
          ...(options.resources ? { resources: options.resources } : {}),
        });
        await adapter.shutdown();
        return calls.find((c) => c.args[0] === "create")!.args;
      },
      (args) => (args[0] === "info" ? "8" : ""),
    );
  }

  /** The create args, the container name (it carries a clock) and the image left out. */
  const shape = (args: string[]) => {
    const named = args.indexOf("--name");
    return [...args.slice(0, named), ...args.slice(named + 2, -2)];
  };

  const LABELS = [
    "--label",
    "appstrate.run=run-123456789",
    "--label",
    "appstrate.managed=true",
    "--label",
    "appstrate.adapter=integration",
    "--label",
    "appstrate.integration=@tractr/gmail",
  ];

  it("drops every capability, forbids new privileges, runs as the runner user, mounts read-only", async () => {
    const args = await createArgs(spec({ workspaceMount: { mount: "/workspace", access: "ro" } }));
    expect(shape(args)).toEqual([
      "create",
      "--rm",
      "-i",
      "--security-opt",
      "no-new-privileges",
      "--cap-drop",
      "ALL",
      "--user",
      "1001:1001",
      "--memory",
      "256m",
      "--pids-limit",
      "128",
      "--network",
      "appstrate-exec-run-123456789",
      "-v",
      "appstrate-ws-run-1:/workspace:ro",
      ...LABELS,
      "-e",
      "APPSTRATE_WORKSPACE=/workspace",
    ]);
    expect(args.at(-1)).toBe("/bundle/server.js");
  });

  it("gives the run size to the sized runner only, whatever the caller passes", async () => {
    const unsized = await createArgs(
      spec({ workspaceMount: { mount: "/workspace", access: "rw" } }),
      {
        resources: size,
      },
    );
    expect(shape(unsized)).toContain("256m");
    expect(unsized).not.toContain("--cpus");
    expect(unsized).not.toContain("--workdir");
    const sized = await createArgs(
      spec({ workspaceMount: { mount: "/workspace", access: "rw" }, sized: true }),
      { resources: size },
    );
    expect(shape(sized)).toEqual([
      "create",
      "--rm",
      "-i",
      "--security-opt",
      "no-new-privileges",
      "--cap-drop",
      "ALL",
      "--user",
      "1001:1001",
      "--memory",
      "1073741824",
      "--memory-swap",
      "1073741824",
      "--cpus",
      "2.000",
      "--pids-limit",
      "256",
      "--network",
      "appstrate-exec-run-123456789",
      "-v",
      "appstrate-ws-run-1:/workspace",
      "--workdir",
      "/workspace",
      ...LABELS,
      "-e",
      "APPSTRATE_WORKSPACE=/workspace",
    ]);
  });

  it("routes a runner through its proxy only when it has one", async () => {
    const without = await createArgs(spec());
    expect(without.some((a) => /^(HTTPS?_PROXY|https?_proxy)=/.test(a))).toBe(false);
    const withProxy = await createArgs(spec(), { egress: proxied });
    const env = withProxy.filter((_, i) => withProxy[i - 1] === "-e");
    expect(env).toEqual(
      expect.arrayContaining([
        "HTTPS_PROXY=http://sidecar:39001",
        "HTTP_PROXY=http://sidecar:39001",
        "NO_PROXY=127.0.0.1,localhost",
      ]),
    );
    // A blind tunnel: no run CA to trust.
    expect(env.some((e) => e.startsWith("NODE_EXTRA_CA_CERTS="))).toBe(false);
  });

  it("mounts no engine socket and no host path, and grants nothing back", async () => {
    for (const args of [
      await createArgs(
        spec({ workspaceMount: { mount: "/workspace", access: "rw" }, sized: true }),
        {
          resources: size,
          egress: proxied,
        },
      ),
      await createArgs(spec()),
    ]) {
      const mounts = args.filter((_, i) => args[i - 1] === "-v");
      for (const mount of mounts) {
        expect(mount.startsWith("/")).toBe(false);
        expect(mount).not.toContain("docker.sock");
      }
      for (const flag of [
        "--privileged",
        "--cap-add",
        "--device",
        "--mount",
        "--volumes-from",
        "--pid",
        "--ipc",
        "--userns",
        "--security-opt=seccomp=unconfined",
      ]) {
        expect(args).not.toContain(flag);
      }
      expect(args.filter((a) => a === "--security-opt")).toHaveLength(1);
    }
  });

  it("refuses a workspace mount over a path it writes into the runner, creating nothing", async () => {
    for (const [mount, files] of [
      ["/tmp", {}],
      ["/bundle", {}],
      ["/srv/acme", { "/srv/acme/token": { content_b64: "eA==", mode: "0400" } }],
    ] as const) {
      await withFakeDocker(async (calls) => {
        const adapter = await preparedDockerAdapter();
        await expect(
          adapter.spawn({
            runId: "run-123456789",
            spec: spec({ workspaceMount: { mount, access: "rw" }, fileMounts: { ...files } }),
            bundleRoot: "/tmp/bundle-does-not-need-to-exist",
            egress: null,
            workspaceHandle: handle,
            onStderrLine: () => {},
          }),
        ).rejects.toThrow(`workspace mount "${mount}" overlaps`);
        expect(calls.some((c) => c.args[0] === "create" || c.args[0] === "cp")).toBe(false);
        await adapter.shutdown();
      });
    }
  });
});

describe("docker adapter — a runner's DNS (`--dns` to the sidecar's responder)", () => {
  const forwardProxy = {
    proxyUrl: "http://sidecar:39001",
    caCertHostPath: null,
    policy: { authorizedUris: [], allowAllUris: false },
  } as unknown as RuntimeEgressContext;

  /** The `docker create` args of one runner, the transparent plane up (127.0.0.1) or down. */
  async function createArgs(
    s: IntegrationSpawnSpec,
    egress: RuntimeEgressContext | null,
    plane: "up" | "down",
  ): Promise<string[]> {
    return withFakeDocker(
      async (calls) => {
        const adapter =
          plane === "up"
            ? createDockerIntegrationRuntimeAdapter({
                transparentPlane: { ports: { dns: 0, tls: 0, http: 0 } },
              })
            : dockerAdapter();
        await withRunId("run-dns-1", () => adapter.prepare("run-dns-1"));
        try {
          await adapter.spawn({
            runId: "run-dns-1",
            spec: s,
            bundleRoot: "/tmp/bundle-does-not-need-to-exist",
            egress,
            workspaceHandle: null,
            onStderrLine: () => {},
          });
          return calls.find((c) => c.args[0] === "create")!.args;
        } finally {
          await adapter.shutdown();
        }
      },
      // `inspect` of the sidecar itself: its address on the run network.
      (args) => (args[0] === "inspect" && plane === "up" ? "127.0.0.1" : ""),
    );
  }
  const dnsOf = (args: string[]) =>
    args.includes("--dns") ? args[args.indexOf("--dns") + 1] : null;

  it("points a closed runner at the responder, whatever its listener", async () => {
    expect(dnsOf(await createArgs(spec({ network: "closed" }), forwardProxy, "up"))).toBe(
      "127.0.0.1",
    );
    expect(dnsOf(await createArgs(spec({ network: "closed" }), null, "up"))).toBe("127.0.0.1");
  });

  it("points an open forward-proxy runner at the responder, as every plain-CONNECT runner", async () => {
    expect(dnsOf(await createArgs(spec({ network: "proxy" }), forwardProxy, "up"))).toBe(
      "127.0.0.1",
    );
  });

  it("refuses a closed runner when the responder is down, creating no container", async () => {
    await withFakeDocker(async (calls) => {
      const adapter = dockerAdapter();
      await withRunId("run-dns-2", () => adapter.prepare("run-dns-2"));
      await expect(
        adapter.spawn({
          runId: "run-dns-2",
          spec: spec({ network: "closed" }),
          bundleRoot: "/tmp/bundle-does-not-need-to-exist",
          egress: forwardProxy,
          workspaceHandle: null,
          onStderrLine: () => {},
        }),
      ).rejects.toThrow(/no Internet access/);
      expect(calls.some((c) => c.args[0] === "create")).toBe(false);
      await adapter.shutdown();
    });
  });

  it("leaves an open runner on Docker's DNS when the responder is down", async () => {
    expect(dnsOf(await createArgs(spec({ network: "proxy" }), forwardProxy, "down"))).toBeNull();
  });
});
