// SPDX-License-Identifier: Apache-2.0

/**
 * Docker-backed integration runtime adapter.
 *
 * One runner container per bound connection, on the per-run user-defined
 * bridge network (`appstrate-exec-<runId>`, created by the docker sandbox
 * backend with the sidecar joined under the `sidecar` DNS alias).
 * MITM listeners bind 0.0.0.0 so the runner reaches them via
 * `http://sidecar:<port>`. CA cert is `docker cp`'d into the runner
 * at {@link RUNNER_CA_PATH}.
 */

import { mkdtemp, mkdir, writeFile, chmod, rm, readdir, readFile, lstat } from "node:fs/promises";
import { buildUstar, type UstarEntry } from "@appstrate/core/ustar";
import { tmpdir, hostname } from "node:os";
import { posix, join, dirname, relative, resolve, sep } from "node:path";

import { SubprocessTransport } from "@appstrate/mcp-transport";
import {
  isMcpServerRuntime,
  RUNNER_BUNDLE_PATH,
  RUNNER_CA_PATH,
  type McpServerRuntime,
} from "@appstrate/core/mcp-server";
import { RUNNER_USER, type SidecarRunnerResources } from "@appstrate/core/sidecar-types";

import { logger } from "./logger.ts";
import { scrubSecretMaterial, truncateForScrub } from "@appstrate/mcp-transport";
import type { RunnerEgressPolicy } from "./helpers.ts";
import type { IntegrationSpawnSpec } from "./integrations-boot.ts";
import {
  startTransparentEgressPlane,
  type TransparentEgressPlane,
  type TransparentEgressPlaneOptions,
} from "./integration-transparent-listener.ts";
import {
  createRunnerPeers,
  noRunnerPeers,
  policyForRunnerPeer,
  runnerKeyOf,
  type RunnerPeers,
} from "./runner-peers.ts";
import {
  buildProxyEnvBlock,
  buildCaEnvBlock,
  isPathSafeForMount,
  normalizeMountPath,
  refuseWorkspaceOverlap,
  registerIntegrationRuntimeAdapter,
  resolveBundleEntry,
  WORKSPACE_ENV_VAR,
  type IntegrationRuntimeAdapter,
  type RuntimeAdapterRunContext,
  type SpawnIntegrationOptions,
  type SpawnedIntegration,
} from "./integration-runtime-adapter.ts";

/**
 * Map MCPB-compatible `server.type` to the *default* Appstrate runner
 * image. The runner image carries the language interpreter; the
 * sidecar's own image carries none. Adding a new runtime is one map
 * entry here + one `sandbox/runners/{name}/Dockerfile`.
 *
 * These bare `:latest` tags only resolve on a host that ran
 * `bun run docker:build:runners` (local dev / OSS). Production overrides
 * each entry with a versioned GHCR ref via the `RUNNER_IMAGE_*` env vars
 * below — see `resolveRunnerImage`.
 */
const DEFAULT_RUNNER_IMAGE_BY_TYPE: Record<McpServerRuntime, string> = {
  node: "appstrate-mcp-runner-node:latest",
  // In process mode `bun` runs as a host subprocess; in docker mode it gets
  // its own container here, like every other runtime — keeps tier-3's
  // cgroup/cap-drop/network isolation. The sidecar holds the Docker socket
  // and every integration's decrypted credentials in its own environment
  // (it runs UNPRIVILEGED, as `nobody:nobody` — see the image's `USER`
  // line — but that is not an isolation boundary against code sharing its
  // process), so third-party bun code must never share it.
  bun: "appstrate-mcp-runner-bun:latest",
  // Bun with the Pi coding-agent SDK at the platform's pin, `ripgrep` and `fd`: the image of the
  // runner that is the run's machine (`@appstrate/sandbox`). Its entrypoint is `bun --no-install`.
  pi: "appstrate-mcp-runner-pi:latest",
  python: "appstrate-mcp-runner-python:latest",
  // MCPB 0.4 / AFPS §3.4 — `uv` runs Python through Astral's `uv`
  // resolver. Dedicated image built on `ghcr.io/astral-sh/uv:python3.12-alpine`
  // so `uv run` is on PATH and can materialise per-bundle venvs from
  // pyproject.toml / requirements.txt / PEP-723 inline metadata.
  uv: "appstrate-mcp-runner-uv:latest",
  binary: "appstrate-mcp-runner-binary:latest",
};

/**
 * Operator env var carrying the resolved image ref per runtime. In
 * production these point at versioned GHCR images
 * (`ghcr.io/appstrate/appstrate-mcp-runner-<type>:<version>`), forwarded
 * from the API host into the sidecar container via `pickOperatorSidecarEnv`
 * (`SIDECAR_OPERATOR_ENV_KEYS` in `@appstrate/runner-pi`). Absent → the
 * bare `:latest` default, which only resolves on a host that pre-built the
 * runner images. Runner images are consumed *here* inside the sidecar, so they
 * ride the operator-env forwarding channel rather than the API's own `getEnv()`;
 * `RUNNER_IMAGE_PI` is the exception: the platform reads it itself (it pre-pulls
 * that image) and hands it to the sidecar.
 */
const RUNNER_IMAGE_ENV_BY_TYPE: Record<McpServerRuntime, string> = {
  node: "RUNNER_IMAGE_NODE",
  bun: "RUNNER_IMAGE_BUN",
  pi: "RUNNER_IMAGE_PI",
  python: "RUNNER_IMAGE_PYTHON",
  uv: "RUNNER_IMAGE_UV",
  binary: "RUNNER_IMAGE_BINARY",
};

/**
 * Resolve the runner image for an MCPB `server.type`: operator
 * `RUNNER_IMAGE_*` override if set + non-empty, else the compiled bare-tag
 * default. Returns undefined for an unknown type so the caller emits the
 * supported-types error.
 */
function resolveRunnerImage(type: string): string | undefined {
  if (!isMcpServerRuntime(type)) return undefined;
  const envKey = RUNNER_IMAGE_ENV_BY_TYPE[type];
  const override = envKey ? process.env[envKey] : undefined;
  if (override !== undefined && override !== "") return override;
  return DEFAULT_RUNNER_IMAGE_BY_TYPE[type];
}

interface ContainerPlan {
  image: string;
  /** Path inside the runner the entrypoint executes (passed as CMD). */
  containerEntry: string;
}

interface DockerExecSubprocess {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
}

type DockerExecSpawn = (
  cmd: string[],
  opts: {
    stdin: "ignore";
    stdout: "pipe";
    stderr: "pipe";
    env: Record<string, string>;
  },
) => DockerExecSubprocess & { kill: (signal?: number | string) => void };

/**
 * `Bun.spawn` as used by {@link dockerCpArchive}, which feeds the child an
 * in-memory buffer on stdin. Kept separate from {@link DockerExecSpawn} rather
 * than widening it: every other docker call this module makes depends on
 * `stdin: "ignore"`, and that guarantee should stay stated in the type.
 */
type DockerCpSpawn = (
  cmd: string[],
  opts: {
    stdin: Uint8Array;
    stdout: "pipe";
    stderr: "pipe";
    env: Record<string, string>;
  },
) => DockerExecSubprocess & { kill: (signal?: number | string) => void };

/**
 * The ONLY host env the `docker` CLI is ever given.
 *
 * `Bun.spawn` defaults `env` to `process.env`, which for the sidecar means the
 * run token, the proxy URL (with basic-auth) and `INTEGRATIONS_TO_SPAWN_JSON`
 * (every integration's decrypted credentials). The CLI needs none of that — it
 * only has to find the daemon socket. Handing it the minimum closes a whole
 * class of leaks rather than one instance: docker's `--env-file` parser resolves
 * a line with NO `=` against its own environment, so anything present here is
 * reachable from an env-file line. (`writeSecretEnvFile` refuses to emit such a
 * line in the first place; this is the second floor.)
 *
 * Shared with the `docker start -ai` transport below so the two spawn paths
 * cannot drift (that one lands a superset — see there).
 *
 * The scope is deliberately "find the socket", not "configure the client".
 * `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH`, `DOCKER_CONTEXT` and `DOCKER_CONFIG`
 * do not reach the CLI. That is a non-event for the documented deployment — a plaintext
 * socket-proxy on `DOCKER_HOST` — and it BREAKS a TLS-secured or
 * context-selected remote daemon, which would be contacted unverified or
 * not found. Widening the list is the fix if that setup ever ships; each added
 * name also becomes reachable from an `=`-less `--env-file` line, so add only
 * names that carry no secret.
 */
const DOCKER_CLI_ENV_KEYS = ["PATH", "HOME", "DOCKER_HOST"] as const;

function dockerCliEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of DOCKER_CLI_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0) out[key] = value;
  }
  return out;
}

/**
 * Upper bound on any single `docker` CLI invocation. A wedged docker daemon
 * would otherwise hang integration boot unbounded (no timeout on
 * `proc.exited`), leaking the subprocess. 60s is generous: `docker cp` of a
 * large bundle is legitimately slow, but a healthy daemon answers create/
 * exec/cp well within this. On expiry we kill the subprocess and reject so
 * the per-spec try/catch in `integrations-boot.ts` records it in `failed[]`.
 */
const DOCKER_EXEC_TIMEOUT_MS = 60_000;
/**
 * Cap on the docker diagnostic folded into the thrown error, applied BEFORE
 * the scrub.
 *
 * `docker`'s stdout/stderr are unbounded and third-party-influenced (a failing
 * `docker run` relays the image's own output), and `scrubSecretMaterial` is a
 * pass of global regexes whose cost is linear in the input — so scrubbing the
 * whole stream to produce a one-line error message hands a subprocess a lever
 * on this single-threaded sidecar's event loop. Slicing first is the same
 * ordering `scrubStderrLine` uses; the message this feeds is a diagnostic, and
 * 2 KB of it is already more than any reader needs.
 */
const DOCKER_EXEC_DETAIL_MAX_CHARS = 2_000;

async function dockerExec(args: string[]): Promise<string> {
  const bunSpawn = (globalThis as unknown as { Bun?: { spawn?: DockerExecSpawn } }).Bun?.spawn;
  if (!bunSpawn) throw new Error("integration-runtime-adapter-docker: Bun.spawn unavailable");
  const proc = bunSpawn(["docker", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: dockerCliEnv(),
  });
  // Race `proc.exited` against a timer. On expiry, kill the subprocess and
  // reject; on the normal path, clear the timer so it doesn't keep the
  // process alive.
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      proc.kill();
      reject(
        new Error(
          `docker ${args[0]} timed out after ${DOCKER_EXEC_TIMEOUT_MS}ms (daemon unresponsive)`,
        ),
      );
    }, DOCKER_EXEC_TIMEOUT_MS);
  });
  try {
    const [stdout, stderr, code] = await Promise.race([
      Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]),
      timeout,
    ]);
    if (code !== 0) {
      // Docker's diagnostics quote back what it was given — an `--env-file`
      // parse error names the offending line, a `cp` error names paths. This
      // message travels into the integration's `failed` error on `GET /integrations`,
      // which the platform relays into the run's log and to the model, so
      // scrub credential shapes out of it here, at the point the third-party
      // text enters our own error string.
      // `truncateForScrub` rather than a bare `.slice`: the cap can land inside
      // a `scheme://user:pass@host` and the userinfo rule needs the `@` it just
      // removed, so the cut masks what it left unterminated. The cost of covering
      // it is one call, and the leak it prevents is a whole password.
      const detail = scrubSecretMaterial(
        truncateForScrub(stderr.trim() || stdout.trim(), DOCKER_EXEC_DETAIL_MAX_CHARS),
      );
      throw new Error(`docker ${args[0]} failed (exit ${code}): ${detail}`);
    }
    return stdout.trim();
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

function planContainer(spec: IntegrationSpawnSpec, bundleRoot: string): ContainerPlan {
  const server = spec.manifest.server;
  if (!server) {
    throw new Error("integration-runtime-adapter-docker: spec has no server to spawn");
  }
  const t = server.type;
  if (!t) {
    throw new Error(
      "integration-runtime-adapter-docker: server.type required for local-source spawn",
    );
  }
  const image = resolveRunnerImage(t);
  if (!image) {
    throw new Error(
      `integration-runtime-adapter-docker: server.type "${t}" has no runner image. ` +
        `Supported types: ${Object.keys(DEFAULT_RUNNER_IMAGE_BY_TYPE).join(", ")}`,
    );
  }
  const entry = server.entry_point;
  if (!entry) {
    throw new Error(
      `integration-runtime-adapter-docker: server.entry_point required for server.type="${t}"`,
    );
  }
  // Path-traversal guard on the host-side path. We still re-derive the
  // container-side path below — this check exists so a malformed
  // manifest can't trick us into docker-cp'ing outside the bundle root.
  resolveBundleEntry(bundleRoot, entry);
  const rel = entry.replace(/^\.?\/+/, "");
  const containerEntry = posix.join(RUNNER_BUNDLE_PATH, rel);
  return { image, containerEntry };
}

async function killContainer(containerId: string): Promise<void> {
  // `rm -f` instead of `kill`: a container that crashed between
  // `docker create` and `docker start -ai` (e.g. `docker cp` failed
  // while staging the bundle) is in the `created` state with no PID 1,
  // so `docker kill` returns an error and `--rm` never fires (it only
  // triggers on container *exit*). `rm -f` works on any state and
  // collapses the kill+remove into one call. Errors stay swallowed —
  // the orphan reaper (label `appstrate.managed=true`) is the safety
  // net for sidecar crashes.
  await dockerExec(["rm", "-f", containerId]).catch(() => {});
  // `rm -f` loses a race it cannot see: closing the MCP client ends the
  // container's attach stdio, its own `--rm` starts removing it, and a
  // concurrent `rm -f` fails at once with "removal … already in progress"
  // while the container is still listed. Wait for the daemon to finish, so
  // shutdown returns with the run's containers gone rather than going.
  const deadline = Date.now() + CONTAINER_REMOVAL_WAIT_MS;
  while (Date.now() < deadline) {
    const listed = await dockerExec(["ps", "-aq", "--filter", `id=${containerId}`]).catch(() => "");
    if (!listed.trim()) return;
    await Bun.sleep(CONTAINER_REMOVAL_POLL_MS);
  }
}

/** Bound on waiting for a container's removal at shutdown; the orphan reaper covers the rest. */
const CONTAINER_REMOVAL_WAIT_MS = 10_000;
const CONTAINER_REMOVAL_POLL_MS = 100;

/**
 * R8a — reject container destination paths that escape the runner's safe
 * writable area. The platform-side resolver (`isSafeDeliveryFilePath`)
 * already rejects relative + `..` traversal + NUL bytes + pure root, so by
 * the time we get here `containerPath` is structurally a safe absolute
 * POSIX path. The extra check below adds a second floor: top-level system
 * directories the runner has no business mutating from credential mounts.
 *
 * Rejected, and by whom:
 *   - SHARED FLOOR ({@link isPathSafeForMount}, every adapter): kernel-managed
 *     trees (`/dev/`, `/proc/`, `/sys/`); everything the system reads on its
 *     own initiative — the PATH and loader search directories (`/usr/`,
 *     `/bin/`, `/sbin/`, `/lib`, `/lib64`), the loader/shell/cron/auth files and
 *     drop-in subtrees, root's home, the system trust store, and the
 *     passwd/shadow/sudoers/group families; and `/workspace/`. None of those
 *     hazards is container-specific — they are WORSE on the process adapter,
 *     which has fewer containment layers — and `/workspace` is the per-run
 *     volume SHARED with every runner of the run and chowned to the runner uid at
 *     create time, so clobbering it reaches beyond this runner. `/usr/` and
 *     `/workspace/` were passed here as this adapter's extras until the floor
 *     absorbed them.
 *   - DOCKER-ONLY: `/.docker/` (prefix) and `/.dockerenv` (file). They exist
 *     inside a runner container and mean nothing on a host filesystem.
 *
 * Still SUPPORTED, and the reason `/etc` is refused file-by-file rather than
 * wholesale: `delivery.files` exists for certs, keys and service-account JSON,
 * which belong under `/run/`, `/etc/<vendor>/` or `/tmp/`.
 */
export function isContainerPathSafeForMount(containerPath: string): boolean {
  return isPathSafeForMount(containerPath, {
    extraForbiddenPrefixes: ["/.docker/"],
    extraForbiddenFiles: ["/.dockerenv"],
  });
}

/**
 * AFPS §7.6 (CC-5) — stage every `delivery.files` entry into a host-side
 * MIRROR of the runner's filesystem: an entry declared at
 * `/run/creds/cert.pem` is written to `<tempDir>/run/creds/cert.pem`. The
 * caller ships the whole mirror with a single `docker cp <tempDir>/. <id>:/`.
 *
 * Why a mirror rather than one flat file per `docker cp`: `docker cp` does not
 * create parent directories on the destination side, and at this point in the
 * spawn the container is still in `Created` state — the daemon answers 409 to
 * `docker exec` against a container that was never started, so the
 * `mkdir -p` pre-create this code used to attempt could never have run. The
 * mirror puts the directory entries in the tar instead, which is the only
 * mechanism available before `docker start`.
 *
 * Naming: the host filename IS the container-relative path. The previous flat
 * `f-<n>` scheme derived `<n>` from a counter pushed to exactly once, before
 * the loop — so EVERY entry wrote to `f-1`. The first iteration chmod'ed it to
 * the manifest mode (typically 0400) and the second iteration's `writeFile`
 * died with `EACCES`: the sidecar runs as `nobody:nobody` (see the image's
 * `USER` line) with no `CAP_DAC_OVERRIDE` to ignore its own file's mode. Any
 * integration declaring two or more `delivery.files` entries could not boot.
 *
 * Security:
 *   - The container path is manifest-declared. The platform-side resolver
 *     (`isSafeDeliveryFilePath`) rejects relative paths, `..` segments and NUL
 *     bytes; `isContainerPathSafeForMount` adds the kernel-managed /
 *     privilege-escalation floor. The containment check below is a third floor
 *     and the one the mirror specifically needs: a `..` that got past the first
 *     two would now escape `tempDir` on the HOST, which the flat scheme could
 *     not do.
 *   - The staging tree lives on the SIDECAR's own filesystem, is owned by the
 *     sidecar uid, and is removed on shutdown. Mirroring puts a manifest PATH
 *     there (it is not secret — it is in the manifest); the credential BYTES
 *     keep the manifest-declared mode (typically 0400), which is what actually
 *     protects them, at both ends of the copy.
 *
 * Directory modes, and the mechanism they depend on. The mirror ships as a tar
 * (`docker cp <root>/. <id>:/`) whose DIRECTORY entries carry a mode, and the
 * `./` entry for the root itself maps onto the container's `/`. Whether an
 * extractor merging into an existing tree APPLIES an archive directory's mode
 * to a destination directory that already exists is the open question, and it
 * was not settled here against a live daemon. So every staged mode below is
 * chosen to be correct under BOTH answers: if modes are applied, each one
 * equals what the runner image already has; if they are not, nothing was
 * riding on them either way. Do not "simplify" one of them back on the
 * assumption that modes are ignored without settling the question first.
 *
 *   - The root is 0755, not the 0700 `mkdtemp` hands out. 0700 applied to `/`
 *     would leave every runner image unable to traverse its own root — all
 *     five run `USER runner:runner` (uid 1001), not root.
 *   - Staged parents are 0755, the mode `/etc` and `/run` already carry. They
 *     were 0777, on the reasoning that widening is the safe direction; it is
 *     not, because these are REAL runner directories and 0777 makes them
 *     world-writable inside the container.
 *   - {@link STICKY_STAGED_DIRS} are the exception: `/tmp` and `/var/tmp` are
 *     1777 in every base image, and 0755 there would break every runtime that
 *     writes to them, so they are staged 1777, sticky bit included.
 *
 * Throws (after wiping the partial staging directory) on an unsafe path or an
 * I/O failure, so the per-spec try/catch in `integrations-boot.ts` records it.
 */
export async function stageFileMountsOnHost(
  fileMounts: Record<string, { content_b64: string; mode: string }>,
): Promise<string> {
  const tempDir = await mkdtemp(join(tmpdir(), "appstrate-files-"));
  const root = resolve(tempDir);
  try {
    // The root rides the tar as `./` and lands on the container's `/`; see the
    // directory-modes section above for why `mkdtemp`'s 0700 cannot stay.
    await chmod(root, 0o755);
    for (const [declaredPath, entry] of Object.entries(fileMounts)) {
      // Canonicalize ONCE, then check and stage the same spelling. `resolve()`
      // below always normalized while the check did not, so `/./usr/local/bin/gh`
      // passed the check and then staged at `<root>/usr/local/bin/gh` — landing
      // inside the container on exactly the PATH the check exists to refuse.
      const containerPath = normalizeMountPath(declaredPath);
      // R8a — refuse paths into kernel-managed / privilege-escalation /
      // auto-consumed surfaces. The platform-side validator already strips
      // `..` / relative paths; this is the second floor.
      if (!isContainerPathSafeForMount(containerPath)) {
        throw new Error(
          `integration-runtime-adapter-docker: refused to mount credential file at unsafe container path ${declaredPath}`,
        );
      }
      const hostFile = resolve(root, containerPath.replace(/^\/+/, ""));
      if (hostFile === root || !hostFile.startsWith(root + sep)) {
        throw new Error(
          `integration-runtime-adapter-docker: delivery.files path escapes the staging root: ${containerPath}`,
        );
      }
      await mkdirStagedParents(dirname(hostFile), root);
      // Decode bytes from the base64 wire form.
      await writeFile(hostFile, Buffer.from(entry.content_b64, "base64"));
      // chmod on the host side so the runner reads the file with the
      // requested mode after `docker cp` (cp preserves perms from source).
      const modeOctal = parseInt(entry.mode, 8);
      if (!Number.isNaN(modeOctal)) {
        await chmod(hostFile, modeOctal);
      }
    }
  } catch (err) {
    // The staging dir holds decoded (decrypted) credential bytes on the host
    // fs. It is not registered with the caller's collector yet, so wipe it
    // here before re-throwing — otherwise those bytes leak on disk for good.
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  return tempDir;
}

/**
 * Container directories that are sticky-world-writable in every base image and
 * must be staged that way — see {@link stageFileMountsOnHost}. Keyed by the
 * CONTAINER path, which is what the staged directory maps onto.
 */
/**
 * uid/gid the runner images run as ({@link RUNNER_USER}). The credential files we hand them must be
 * owned by that uid or an owner-only mode (`0400`, the `delivery.files` default) locks the runner
 * out of its own secret.
 */
const RUNNER_UID = RUNNER_USER.uid;
const RUNNER_GID = RUNNER_USER.gid;

/**
 * Pack a staged tree into a USTAR archive, re-owning every entry to the runner
 * uid while preserving the staged modes.
 *
 * `docker cp <hostdir> <container>:/` copies each entry with the ownership of
 * the HOST-side file, which is whatever uid the sidecar process runs as — never
 * 1001. A `0400` credential therefore landed unreadable: `-r-------- 1 <host
 * uid>` against a process running as 1001. Chowning the staged file first is
 * not available (it needs privileges the sidecar does not have, and macOS
 * refuses it outright), but a tar built in-process can simply state the
 * ownership it wants, and `docker cp -` honours it.
 *
 * The staged MODES are carried through untouched — the fix is ownership, not
 * permission widening. Relaxing `0400` to world-readable would have made the
 * symptom go away by discarding the protection the mode exists to provide.
 */
async function archiveStagedTree(root: string): Promise<Uint8Array> {
  const entries: UstarEntry[] = [];

  async function walk(dir: string, prefix: string): Promise<void> {
    // Sorted so the archive is byte-identical for identical input; `readdir`
    // order differs between filesystems.
    const names = (await readdir(dir)).sort();
    for (const name of names) {
      const full = join(dir, name);
      const archivePath = prefix === "" ? name : `${prefix}/${name}`;
      const info = await lstat(full);
      if (info.isDirectory()) {
        entries.push({
          path: archivePath,
          mode: info.mode & 0o7777,
          uid: RUNNER_UID,
          gid: RUNNER_GID,
          type: "directory",
        });
        await walk(full, archivePath);
      } else if (info.isFile()) {
        entries.push({
          path: archivePath,
          mode: info.mode & 0o7777,
          uid: RUNNER_UID,
          gid: RUNNER_GID,
          content: new Uint8Array(await readFile(full)),
          type: "file",
        });
      }
      // Anything else (symlink, socket, device) is not something the staging
      // step produces; skipping is safer than inventing a representation.
    }
  }

  await walk(root, "");
  return buildUstar(entries);
}

/**
 * `docker cp - <container>:/`, fed the archive on stdin.
 *
 * Kept separate from {@link dockerExec} because that helper pins
 * `stdin: "ignore"`, which every other docker call it serves relies on.
 */
async function dockerCpArchive(containerId: string, archive: Uint8Array): Promise<void> {
  const bunSpawn = (globalThis as unknown as { Bun?: { spawn?: DockerCpSpawn } }).Bun?.spawn;
  if (!bunSpawn) throw new Error("integration-runtime-adapter-docker: Bun.spawn unavailable");
  const proc = bunSpawn(["docker", "cp", "-", `${containerId}:/`], {
    stdin: archive,
    stdout: "pipe",
    stderr: "pipe",
    env: dockerCliEnv(),
  });
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      proc.kill();
      reject(new Error(`docker cp - timed out after ${DOCKER_EXEC_TIMEOUT_MS}ms`));
    }, DOCKER_EXEC_TIMEOUT_MS);
  });
  try {
    const [stderr, code] = await Promise.race([
      Promise.all([new Response(proc.stderr).text(), proc.exited]),
      timeout,
    ]);
    if (code !== 0) {
      throw new Error(`docker cp - failed (exit ${code}): ${stderr.trim()}`);
    }
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

const STICKY_STAGED_DIRS = new Set(["/tmp", "/var/tmp"]);

/**
 * `mkdir -p` from `root` down to `dir`, setting each level to the mode the
 * container directory it maps onto already has: 0755, or 1777 for a
 * {@link STICKY_STAGED_DIRS} entry. The explicit chmod is required because
 * `mkdir`'s `mode` is masked by the process umask; why these modes and not
 * others is explained on {@link stageFileMountsOnHost}.
 */
async function mkdirStagedParents(dir: string, root: string): Promise<void> {
  if (dir === root) return;
  await mkdir(dir, { recursive: true });
  let current = root;
  let containerPath = "";
  for (const segment of relative(root, dir).split(sep)) {
    current = join(current, segment);
    containerPath += `/${segment}`;
    await chmod(current, STICKY_STAGED_DIRS.has(containerPath) ? 0o1777 : 0o755);
  }
}

/**
 * A portable POSIX environment-variable name. Docker's env-file parser is
 * looser, but nothing looser is usable by a runtime, and this one shape closes
 * three separate hazards at once:
 *
 *   - an EMPTY key emits `=<value>` and docker answers
 *     `no variable name on line '=<value>'` — quoting the whole line, i.e. the
 *     DECRYPTED credential, into the integration's `failed` error on
 *     `GET /integrations` — relayed verbatim into the run's org-visible
 *     transcript, and readable by a prompt-injectable model;
 *   - a key containing `=` silently sets a DIFFERENT variable, because docker
 *     splits each line on its first `=`;
 *   - a key containing `\n`, a leading `#` or leading whitespace re-opens the
 *     line-escape / comment-swallow cases {@link envFileLine} exists for.
 */
const PORTABLE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Render one `KEY=VALUE` line for a `docker --env-file`, refusing anything
 * that would let the entry break out of that line.
 *
 * This is not a formatting nicety. Docker parses the file line by line
 * (`bufio.Scanner`) and, for a line with NO `=`, resolves the bare name
 * against the **docker CLI process's own environment** (`os.LookupEnv`). So a
 * newline in the MIDDLE of a credential value — routine in a GCP
 * service-account `private_key` or an SSH key, both of which reach us through
 * `delivery.env` — makes docker copy a variable of the attacker's choosing out
 * of the sidecar's environment and into a third-party container that has
 * network egress. Quoting is NOT a fix: docker does not unquote env-file
 * values, so `KEY="a\nB"` still ends the line at the newline.
 *
 * A TRAILING newline is a different case and is NOT an escape: entries are
 * joined with `\n`, so a value ending in one produces an EMPTY line, which
 * docker's parser skips outright (`len(line) > 0` guard) — no bare-name line,
 * nothing resolved. Refusing it would reject a token pasted with a trailing
 * newline, which is exactly the input the process and Firecracker adapters
 * keep working (they hand env straight to the child), so the docker adapter
 * would fail the run on a tier-specific technicality. It is stripped instead.
 * The same goes for a trailing `\r`, which `bufio.ScanLines` strips itself;
 * an INTERIOR lone `\r` stays refused, because docker leaves it attached to
 * the value and other readers treat it as a line break.
 *
 * Nothing else about the VALUE is constrained. A leading `#` only starts a
 * comment at LINE start, and a value never is; a leading `=` just rides along,
 * since `SplitN(line, "=", 2)` hands the whole remainder to the value. Both
 * are legal password bytes, and refusing them broke working integrations.
 *
 * The thrown message names the KEY only. The value is the credential.
 */
function envFileLine(key: string, value: string): string {
  if (!PORTABLE_ENV_NAME_RE.test(key)) {
    throw new Error(
      `integration-runtime-adapter-docker: refusing to deliver env var "${key}" — a delivery.env ` +
        `name must match ${PORTABLE_ENV_NAME_RE.source}; anything else either escapes its own ` +
        `line in docker's --env-file format or silently names a different variable`,
    );
  }
  const trimmed = value.replace(/[\r\n]+$/, "");
  if (/[\r\n]/.test(trimmed)) {
    throw new Error(
      `integration-runtime-adapter-docker: refusing to deliver env var "${key}" — its value ` +
        `contains an embedded line break, which docker's --env-file format cannot represent ` +
        `without letting the entry escape its own line`,
    );
  }
  return `${key}=${trimmed}`;
}

/**
 * Write integration credentials to a private, 0600 `docker --env-file` on the
 * host, returning the file path plus its containing temp dir (for cleanup).
 *
 * Why a file rather than `-e KEY=VALUE`: command-line args are world-readable
 * via `/proc/<pid>/cmdline`, so passing secrets on the docker CLI's argv leaks
 * the plaintext to any local process for the duration of `docker create`. An
 * env-file keeps the values off argv; the caller reads it once (create bakes
 * the env into the container config) and deletes it immediately after.
 *
 * The file uses docker's `KEY=VALUE`-per-line format, one line per entry, each
 * rendered by {@link envFileLine} — see there for why an embedded newline is an
 * exfiltration primitive rather than a formatting nuisance, and why a trailing
 * one is not. Created with mode 0600 (+ explicit chmod, defeating a permissive
 * umask) so only the sidecar uid can read it.
 */
export async function writeSecretEnvFile(
  env: Record<string, string>,
): Promise<{ path: string; dir: string }> {
  // Render (and thereby validate) BEFORE mkdtemp so a rejected spec leaves
  // nothing on disk.
  const body = Object.entries(env)
    .map(([k, v]) => envFileLine(k, v))
    .join("\n");
  const dir = await mkdtemp(join(tmpdir(), "appstrate-env-"));
  const path = join(dir, "integration.env");
  await writeFile(path, body, { mode: 0o600 });
  // Explicit chmod in case the process umask stripped bits at create time.
  await chmod(path, 0o600);
  return { path, dir };
}

/**
 * The sidecar's own IPv4 on the per-run network, where the transparent egress
 * plane binds. Binding to that specific IP (not 0.0.0.0) keeps
 * :53/:443/:80 off the sidecar's other interfaces (the shared egress network) —
 * only this run's containers can reach them. Low-port binds require the
 * platform to have granted `net.ipv4.ip_unprivileged_port_start=0` on the
 * sidecar container (it does whenever the run declares integrations).
 */
async function sidecarIpOn(runNetwork: string): Promise<string> {
  // `hostname()` inside a container is the container ID — inspect self.
  const ip = await dockerExec([
    "inspect",
    "--format",
    `{{(index .NetworkSettings.Networks "${runNetwork}").IPAddress}}`,
    hostname(),
  ]);
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    throw new Error(`could not resolve sidecar IP on ${runNetwork} (got '${ip}')`);
  }
  return ip;
}

/** The engine's smallest `--cpus` (0.01): below it the CFS quota is under the kernel's 1 ms floor. */
const MIN_NANO_CPUS = 10_000_000;

/**
 * Memory, CPU and process limits of a runner: the run size for the sized runner, the default
 * runner limits for every other. The sized runner gets the run's memory with no swap on top, the
 * run's process cap, and the run's CPUs held inside what the engine accepts: raised
 * to 0.01 below it (a smaller value would print as `0.000`, which is no limit at all) and lowered
 * to `hostCpus`, the engine's own CPU count, above it (the engine refuses more). Values come from
 * the platform's launch spec only.
 */
export function runnerLimitFlags(
  size: { resources: SidecarRunnerResources; hostCpus: number } | undefined,
): string[] {
  if (!size) return ["--memory", "256m", "--pids-limit", "128"];
  const { resources, hostCpus } = size;
  const nanoCpus = Math.min(Math.max(resources.nanoCpus, MIN_NANO_CPUS), hostCpus * 1e9);
  const memory = String(resources.memoryBytes);
  return [
    "--memory",
    memory,
    "--memory-swap",
    memory,
    "--cpus",
    (nanoCpus / 1e9).toFixed(3),
    "--pids-limit",
    "256",
  ];
}

/** The engine's CPU count (`docker info`): the most `--cpus` it accepts. */
async function engineCpuCount(): Promise<number> {
  const raw = (await dockerExec(["info", "--format", "{{.NCPU}}"])).trim();
  const count = Number(raw);
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error(`docker info reported no CPU count (got '${raw.slice(0, 40)}')`);
  }
  return count;
}

export function createDockerIntegrationRuntimeAdapter({
  transparentPlane = {},
}: {
  /** Transparent plane ports and splicer stubs; tests cannot bind 53/443/80. */
  transparentPlane?: Pick<TransparentEgressPlaneOptions, "ports" | "splicer">;
} = {}): IntegrationRuntimeAdapter {
  const containerIds: string[] = [];
  /** Per-spawn host temp directories holding decoded fileMounts bytes. */
  const hostTempDirsByContainer: Map<string, string[]> = new Map();
  let runNetwork: string | null = null;
  /**
   * `null` when the setup failed: spawn() then omits
   * `--dns` and the runner degrades to the proxy-env-only contract.
   */
  let transparentEgress: TransparentEgressPlane | null = null;
  let peers: RunnerPeers | null = null;
  const transparentPolicies = new Map<string, RunnerEgressPolicy>();

  return {
    id: "docker",

    async prepare(runId: string): Promise<RuntimeAdapterRunContext> {
      // The per-run docker network is created by the docker sandbox backend
      // (`appstrate-exec-<runId>`) with the sidecar attached under the
      // `sidecar` DNS alias. The runner joins the same network so its
      // HTTPS_PROXY resolves via Docker's embedded DNS. Without RUN_ID there is
      // none, and the default bridge would bypass the egress policy: refuse.
      const envRunId = process.env.RUN_ID;
      if (!envRunId) {
        throw new Error(
          "docker integration adapter: RUN_ID is not set, so there is no per-run network to attach runners to. " +
            "Only the docker sandbox backend (SANDBOX_ADAPTER=docker) launches a sidecar that can spawn docker runners.",
        );
      }
      const network = `appstrate-exec-${envRunId}`;
      runNetwork = network;
      peers = createRunnerPeers({
        network,
        inspect: (name) => dockerExec(["network", "inspect", name]),
      });
      // Transparent egress plane for proxy-unaware HTTP clients.
      transparentEgress = await startTransparentEgressPlane({
        ipv4: () => sidecarIpOn(network),
        policyForPeer: policyForRunnerPeer(peers.runnerOf, transparentPolicies),
        ...transparentPlane,
      });
      logger.info("docker integration adapter ready", { runId, runNetwork });
      return {
        listenerBindHost: "0.0.0.0",
        proxyUrlFor: (port: number) => `http://sidecar:${port}`,
      };
    },

    async spawn(options: SpawnIntegrationOptions): Promise<SpawnedIntegration> {
      const { runId, spec, bundleRoot, egress, workspaceHandle, onStderrLine, resources } = options;
      if (!runNetwork || !peers) {
        throw new Error("docker integration adapter: spawn() called before prepare()");
      }
      const plan = planContainer(spec, bundleRoot);
      if (spec.workspaceMount && workspaceHandle?.kind === "volume") {
        refuseWorkspaceOverlap(
          spec,
          { path: spec.workspaceMount.mount, kind: "declared" },
          Object.keys(spec.fileMounts ?? {}),
        );
      }
      const safeNs = spec.namespace.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
      // Every connection of one integration shares `namespace`; its uuid prefix does not.
      const safeConn = spec.connection ? `${spec.connection.id.slice(0, 8)}-` : "";
      const containerName = `appstrate-integ-${safeNs}-${safeConn}${runId.slice(0, 8)}-${Date.now()}`;

      // Only NON-secret routing env rides `-e` on the command line. The
      // integration credentials (`spec.spawnEnv`) are delivered via a 0600
      // `--env-file` instead — see `writeSecretEnvFile` and the create call
      // below. Passing them as `-e KEY=VALUE` would expose the plaintext in
      // the docker CLI's argv (`/proc/<pid>/cmdline`, world-readable) for the
      // create's lifetime.
      const envFlags: string[] = [];
      if (egress) {
        // Proxy routing for BOTH listener kinds (MITM + plain CONNECT).
        // The proxy URL is `http://sidecar:<port>` (non-secret routing info).
        for (const [k, v] of Object.entries(buildProxyEnvBlock(egress.proxyUrl))) {
          envFlags.push("-e", `${k}=${v}`);
        }
        // CA trust ONLY for a TLS-terminating MITM listener; a plain CONNECT
        // egress listener has a null caCertHostPath → no CA env, no cert mint.
        // The CA env values are container file paths (non-secret).
        if (egress.caCertHostPath !== null) {
          for (const [k, v] of Object.entries(buildCaEnvBlock(RUNNER_CA_PATH))) {
            envFlags.push("-e", `${k}=${v}`);
          }
        }
      }

      // Per-run shared workspace mount. Wired ONLY when the spec's
      // integration opted in via _meta.workspace AND the
      // sandbox backend carried a workspace handle of the right
      // shape (volume for docker). A volume mismatch (spec says yes,
      // handle says no / wrong-kind) is logged as a warning and the
      // runner spawns without workspace access rather than aborting
      // the run.
      const volumeFlags: string[] = [];
      if (spec.workspaceMount) {
        if (workspaceHandle?.kind === "volume") {
          const roSuffix = spec.workspaceMount.access === "ro" ? ":ro" : "";
          volumeFlags.push("-v", `${workspaceHandle.name}:${spec.workspaceMount.mount}${roSuffix}`);
          envFlags.push("-e", `${WORKSPACE_ENV_VAR}=${spec.workspaceMount.mount}`);
          // The runner that is the run's machine works in the workspace.
          if (spec.sized) volumeFlags.push("--workdir", spec.workspaceMount.mount);
        } else {
          // ERROR-level (not warn): the server author explicitly
          // opted into a shared workspace via `_meta.workspace` AND
          // the platform's MCP Roots advertisement will tell its
          // protocol client the path is available — but the actual
          // bind is missing. A SOTA local server that caches roots/list
          // would then issue write calls against an unmounted path,
          // failing in ways that look like server bugs rather than
          // misconfig. Surface loudly so operators see it on the
          // first run, not the tenth.
          logger.error(
            "spec declares workspaceMount but the sandbox backend carried no volume handle; runner spawned WITHOUT workspace — opt-in local server tools will fail",
            {
              integrationId: spec.integrationId,
              haveHandle: workspaceHandle?.kind ?? "none",
              declaredMount: spec.workspaceMount.mount,
              declaredAccess: spec.workspaceMount.access,
            },
          );
        }
      }

      const labelFlags: string[] = [
        "--label",
        `appstrate.run=${runId}`,
        "--label",
        "appstrate.managed=true",
        "--label",
        "appstrate.adapter=integration",
        "--label",
        `appstrate.integration=${spec.integrationId}`,
      ];

      const networkFlags = ["--network", runNetwork];

      // Transparent egress for plain-CONNECT egress runners
      // (`caCertHostPath === null`). `--dns` points the embedded DNS
      // forwarder (127.0.0.11) at the sidecar's responder, so external names
      // resolve to the sidecar's SNI-passthrough splicer and proxy-unaware
      // HTTP clients (undici/fetch, axios) get egress without cooperating.
      // Network aliases (`sidecar`) keep resolving locally in the embedded
      // DNS — only external lookups are forwarded. MITM-delivery runners are
      // deliberately excluded: splicing their traffic would silently bypass
      // credential injection; their contract stays proxy-env + CA trust.
      // A forward-proxy runner (`network`) has a null CA path too: the
      // splicers refuse it (its policy allows nothing) and its proxy resolves
      // names sidecar-side, so an open runner loses nothing. A closed runner
      // always gets it, whatever its listener: it is what keeps Docker's
      // embedded DNS (≥ 27, even on an `internal` network) from forwarding
      // its lookups out, so without it the runner is refused.
      const closed = spec.network === "closed";
      const dnsFlags: string[] =
        transparentEgress && (closed || (egress && egress.caCertHostPath === null))
          ? ["--dns", transparentEgress.ipv4]
          : [];
      if (closed && dnsFlags.length === 0) {
        throw new Error(
          `${spec.integrationId}: refusing to spawn — this run has no Internet access, and the ` +
            "sidecar's DNS responder is not up to keep the runner's lookups inside the run " +
            "(see the earlier 'transparent egress unavailable' warning)",
        );
      }

      // Deliver integration credentials off-argv via a 0600 env-file. `docker
      // create` reads the file synchronously and bakes the values into the
      // container config, so we can (and do) delete it immediately after —
      // minimising how long the decrypted secrets sit on the host fs. The
      // container sees exactly the same env vars as before.
      const envFileFlags: string[] = [];
      let secretEnvDir: string | null = null;
      if (Object.keys(spec.spawnEnv).length > 0) {
        const written = await writeSecretEnvFile(spec.spawnEnv);
        secretEnvDir = written.dir;
        envFileFlags.push("--env-file", written.path);
      }

      let containerId: string;
      try {
        containerId = await dockerExec([
          "create",
          "--rm",
          "-i",
          "--name",
          containerName,
          "--security-opt",
          "no-new-privileges",
          "--cap-drop",
          "ALL",
          // The image names the same user; stating it here keeps a runner off root whatever the
          // image says, on the uid the delivered credential files are owned by.
          "--user",
          `${RUNNER_UID}:${RUNNER_GID}`,
          // The run size is the sized runner's alone: every other runner keeps the default.
          ...runnerLimitFlags(
            resources && spec.sized ? { resources, hostCpus: await engineCpuCount() } : undefined,
          ),
          ...networkFlags,
          ...dnsFlags,
          ...volumeFlags,
          ...labelFlags,
          ...envFileFlags,
          ...envFlags,
          plan.image,
          plan.containerEntry,
        ]);
      } finally {
        // Wipe the decrypted-secret env-file whether create succeeded or not.
        if (secretEnvDir) {
          await rm(secretEnvDir, { recursive: true, force: true }).catch(() => {});
        }
      }
      containerIds.push(containerId);
      peers.register(containerName, runnerKeyOf(spec));
      if (egress && egress.caCertHostPath === null) {
        transparentPolicies.set(runnerKeyOf(spec), egress.policy);
      }

      // docker cp <src>/. <id>:/<dst>/  — the trailing `/.` semantics
      // copy the directory's *contents* into /bundle (already exists in
      // the runner image as the WORKDIR), so the runner's entrypoint
      // sees `/bundle/server/index.js` at the path the manifest declared.
      // Deliver the run CA only for a TLS-terminating MITM listener. A plain
      // CONNECT egress listener does not terminate TLS, so the runner needs no
      // extra CA (null caCertHostPath). The two copies write disjoint paths and
      // are each a CLI process plus a daemon round trip, so they overlap.
      await Promise.all([
        dockerExec(["cp", `${bundleRoot}/.`, `${containerId}:${RUNNER_BUNDLE_PATH}/`]),
        ...(egress && egress.caCertHostPath !== null
          ? [dockerExec(["cp", egress.caCertHostPath, `${containerId}:${RUNNER_CA_PATH}`])]
          : []),
      ]);

      // AFPS §7.6 (CC-5) — materialise `delivery.files` entries into the
      // runner container BEFORE `docker start -ai` so the entrypoint observes
      // them at boot. Staged host-side as a mirror of the runner's filesystem
      // and shipped in ONE `docker cp`, whose tar carries the parent
      // directories (see `stageFileMountsOnHost`). The staging dir is
      // registered for cleanup BEFORE the copy, so `shutdown()` reclaims the
      // decrypted bytes even when the copy throws.
      if (spec.fileMounts && Object.keys(spec.fileMounts).length > 0) {
        const stagedDir = await stageFileMountsOnHost(spec.fileMounts);
        hostTempDirsByContainer.set(containerId, [stagedDir]);
        await dockerCpArchive(containerId, await archiveStagedTree(stagedDir));
      }

      // `docker start -ai <id>` starts the entrypoint AND attaches stdio.
      // SubprocessTransport spawns this as a child, pipes the JSON-RPC
      // line stream through, and tears the whole thing down on close().
      // Auto-rm on the container side handles cleanup if we crash without
      // a graceful close.
      const transport = new SubprocessTransport({
        command: "docker",
        args: ["start", "-ai", containerId],
        // `env` is NOT passed to the docker CLI — credentials were baked
        // into the container at create-time via the (now-deleted) 0600
        // `--env-file`. The CLI only needs the daemon-socket lookup vars, so
        // it gets the same {@link DOCKER_CLI_ENV_KEYS} constant `dockerExec`
        // uses. What lands is a SUPERSET, not the same set: the transport
        // unions this list with its own `DEFAULT_ENV_PASSTHROUGH`, which adds
        // `LANG`/`LC_ALL` (`PATH`/`HOME` overlap). Neither carries anything
        // this boundary is protecting.
        envPassthrough: [...DOCKER_CLI_ENV_KEYS],
        onStderrLine,
      });

      return { transport, diagnosticId: containerId.slice(0, 12) };
    },

    peerAttribution() {
      // Before prepare() no runner exists, so no peer is a runner.
      return peers ? peers.runnerOf : noRunnerPeers;
    },

    async shutdown(): Promise<void> {
      // Container kill is best-effort — `--rm` will clean up after
      // SubprocessTransport closes the docker-attach stdio anyway. This
      // belt-and-suspenders kill covers servers that ignore stdin EOF.
      for (const id of containerIds) {
        await killContainer(id);
      }
      containerIds.length = 0;
      // AFPS §7.6 (CC-5) — clean up host-side temp files holding
      // decoded `delivery.files` bytes. Best-effort: if the dir is gone
      // (already cleaned, container's own --rm removed it, …) we skip.
      for (const dirs of hostTempDirsByContainer.values()) {
        for (const dir of dirs) {
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      }
      hostTempDirsByContainer.clear();
      // Tear down the transparent egress plane (DNS responder +
      // SNI-passthrough splicers). Idempotent: close() resolves even when
      // the underlying socket already died.
      await transparentEgress?.close();
      transparentEgress = null;
      transparentPolicies.clear();
    },
  };
}

registerIntegrationRuntimeAdapter({
  id: "docker",
  create: createDockerIntegrationRuntimeAdapter,
});
