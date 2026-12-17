// SPDX-License-Identifier: Apache-2.0

/**
 * The workspace gateway: the one path rule, the `local` backend against a real directory (the
 * descriptor walk on Linux, the `lstat` walk elsewhere), the `docker-archive` backend against an
 * engine double that answers what the Docker engine answers, and the routes (ranges, caps,
 * listing bounds, the no-workspace refusal). The real engine is exercised by
 * `workspace-gateway-docker.e2e.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmod,
  chown,
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import {
  RUNNER_USER,
  SIDECAR_WORKSPACE_PIN_PATH,
  WORKSPACE_GATEWAY_LIMITS,
  workspaceGatewayFailureSchema,
  workspaceListResponseSchema,
  workspaceWriteResponseSchema,
} from "@appstrate/core/sidecar-types";
import {
  createDockerArchiveBackend,
  createLocalBackend,
  mountWorkspaceGateway,
  parseRange,
  resolveWorkspacePath,
  rootReachesWorkspacePin,
  workspaceBackendFor,
  type ReadOutcome,
  type WorkspaceBackend,
  type WriteBody,
} from "../workspace-gateway.ts";
import { buildUstar, ustarHeader, type UstarEntry } from "@appstrate/core/ustar";
import { paxRecords, TarStreamReader } from "../tar-reader.ts";
import { _setLogSinkForTesting } from "../logger.ts";

const LINUX = process.platform === "linux";
/** Entries in path order: a directory lists in whatever order the filesystem keeps. */
const sorted = <T extends { path: string }>(entries: T[]): T[] =>
  [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
const encode = (text: string) => new TextEncoder().encode(text);

/** A write body of `bytes`, its size declared. */
function body(bytes: Uint8Array | string): WriteBody {
  const raw = typeof bytes === "string" ? encode(bytes) : bytes;
  return { size: raw.length, stream: new Blob([raw]).stream() };
}

/**
 * A body sent without a length (chunked): `parts` one after the other, then the end, or an error
 * when `cut` (the client went away mid-body).
 */
function chunked(parts: readonly (Uint8Array | string)[], cut = false): WriteBody {
  const queue = parts.map((part) => (typeof part === "string" ? encode(part) : part));
  return {
    size: null,
    stream: new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = queue.shift();
        if (next !== undefined) controller.enqueue(next);
        else if (cut) controller.error(new Error("client went away"));
        else controller.close();
      },
    }),
  };
}

/** The spool directories the docker-archive backend left in the temporary directory. */
async function spools(): Promise<string[]> {
  return (await readdir(tmpdir())).filter((name) => name.startsWith("appstrate-workspace-spool-"));
}

/** The whole content of a read, or `false` when it was refused. */
async function readText(outcome: ReadOutcome): Promise<string | false> {
  return outcome.ok ? new Response(outcome.file.stream()).text() : false;
}

describe("resolveWorkspacePath — the one path rule", () => {
  const refused = (raw: unknown, allowRoot = false) => {
    const result = resolveWorkspacePath(raw, { allowRoot });
    expect(result.ok).toBe(false);
  };

  it("accepts a relative path and drops `.` and empty segments", () => {
    expect(resolveWorkspacePath("a/./b//c.txt", { allowRoot: false })).toEqual({
      ok: true,
      segments: ["a", "b", "c.txt"],
      relative: "a/b/c.txt",
    });
  });

  it("refuses `..` anywhere, even when it would stay inside", () => {
    refused("..");
    refused("../etc/passwd");
    refused("a/../b");
    refused("a/b/..");
  });

  it("refuses an absolute path", () => {
    refused("/etc/passwd");
    refused("//etc/passwd");
  });

  it("refuses NUL", () => {
    refused("a\0b");
    refused("a.txt\0.png");
  });

  it("refuses a missing or non-string path", () => {
    refused(undefined);
    refused(42);
  });

  it("refuses an over-long path, an over-long segment and an over-deep path", () => {
    refused("a/".repeat(WORKSPACE_GATEWAY_LIMITS.pathMaxBytes));
    refused("x".repeat(WORKSPACE_GATEWAY_LIMITS.segmentMaxBytes + 1));
    refused(Array.from({ length: WORKSPACE_GATEWAY_LIMITS.maxDepth + 1 }, () => "d").join("/"));
    // Bytes, not characters: 128 three-byte characters are 384 bytes.
    refused("€".repeat(128));
    expect(resolveWorkspacePath("x".repeat(255), { allowRoot: false }).ok).toBe(true);
  });

  it("names the root only where a listing asks for it", () => {
    refused("");
    refused(".");
    expect(resolveWorkspacePath("", { allowRoot: true })).toEqual({
      ok: true,
      segments: [],
      relative: "",
    });
  });
});

describe("parseRange", () => {
  it("reads a single bytes range, a suffix and an open end; refuses the rest", () => {
    expect(parseRange(undefined, 10)).toBeUndefined();
    expect(parseRange("bytes=2-4", 10)).toEqual({ start: 2, end: 4 });
    expect(parseRange("bytes=7-", 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange("bytes=8-100", 10)).toEqual({ start: 8, end: 9 });
    expect(parseRange("bytes=10-", 10)).toBeNull();
    // A start at or past the size is unsatisfiable whatever its end: never clamped back in.
    expect(parseRange("bytes=10-10", 10)).toBeNull();
    expect(parseRange("bytes=10-12", 10)).toBeNull();
    expect(parseRange("bytes=11-", 10)).toBeNull();
    expect(parseRange("bytes=0-1,4-5", 10)).toBeNull();
    expect(parseRange("items=0-1", 10)).toBeNull();
  });

  it("finds every range of an empty file unsatisfiable", () => {
    expect(parseRange("bytes=-5", 0)).toBeNull();
    expect(parseRange("bytes=0-", 0)).toBeNull();
    expect(parseRange("bytes=0-0", 0)).toBeNull();
    expect(parseRange(undefined, 0)).toBeUndefined();
  });
});

// ─── local backend ───────────────────────────────────────────────────────────

let base: string;
let root: string;
let outside: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "workspace-gateway-")));
  root = join(base, "workspace");
  outside = join(base, "outside");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "outside-secret");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/** Whether this host lets the test create a device node (root on Linux). */
const MKNOD = (() => {
  const probe = join(tmpdir(), `mknod-probe-${process.pid}`);
  const made = spawnSync("mknod", [probe, "c", "1", "3"]).status === 0;
  spawnSync("rm", ["-f", probe]);
  return made;
})();

const walks: { name: string; procfs: boolean }[] = [
  { name: "lstat walk", procfs: false },
  ...(LINUX ? [{ name: "descriptor walk (/proc/self/fd)", procfs: true }] : []),
];

for (const walk of walks) {
  describe(`local backend — ${walk.name}`, () => {
    const backend = () => createLocalBackend({ root }, { procfs: walk.procfs });

    it("writes, creating parents, reads back and lists", async () => {
      const b = backend();
      expect(await b.write(["d", "e", "f.txt"], body("hello"))).toEqual({ ok: true, size: 5 });
      expect(await readFile(join(root, "d/e/f.txt"), "utf8")).toBe("hello");
      expect(await readText(await b.read(["d", "e", "f.txt"]))).toBe("hello");
      const listed = await b.list([], true);
      expect(listed.ok && listed.listing.entries).toEqual([
        { path: "d", type: "dir", size: 0 },
        { path: "d/e", type: "dir", size: 0 },
        { path: "d/e/f.txt", type: "file", size: 5 },
      ]);
      const shallow = await b.list(["d"], false);
      expect(shallow.ok && shallow.listing.entries).toEqual([
        { path: "d/e", type: "dir", size: 0 },
      ]);
    });

    it("lists a path naming a file as that file's one entry", async () => {
      const b = backend();
      await b.write(["d", "f.txt"], body("hello"));
      for (const recursive of [false, true]) {
        expect(await b.list(["d", "f.txt"], recursive)).toEqual({
          ok: true,
          listing: { entries: [{ path: "d/f.txt", type: "file", size: 5 }] },
        });
      }
      expect(await b.list(["d", "missing.txt"], false)).toEqual({
        ok: false,
        failure: "not_found",
      });
    });

    it("refuses to read or overwrite through a final symlink leading out", async () => {
      await symlink(join(outside, "secret.txt"), join(root, "link.txt"));
      expect(await backend().read(["link.txt"])).toEqual({ ok: false, failure: "refused" });
      expect(await backend().write(["link.txt"], body("1"))).toEqual({
        ok: false,
        failure: "refused",
      });
      expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("outside-secret");
    });

    it("refuses a symlinked directory on the way, for read, write and list", async () => {
      await symlink(outside, join(root, "dir"));
      expect(await backend().read(["dir", "secret.txt"])).toEqual({
        ok: false,
        failure: "refused",
      });
      expect(await backend().write(["dir", "planted.txt"], body("1"))).toEqual({
        ok: false,
        failure: "refused",
      });
      expect((await backend().list(["dir"], false)).ok).toBe(false);
      expect(await Bun.file(join(outside, "planted.txt")).exists()).toBe(false);
    });

    it("lists a symlink as nothing and never descends into one", async () => {
      await symlink(outside, join(root, "dir"));
      await writeFile(join(root, "a.txt"), "a");
      const listed = await backend().list([], true);
      expect(listed.ok && listed.listing.entries).toEqual([
        { path: "a.txt", type: "file", size: 1 },
      ]);
    });

    it("refuses a file with a second hard link (a link to a file elsewhere)", async () => {
      await link(join(outside, "secret.txt"), join(root, "hard.txt"));
      expect(await backend().read(["hard.txt"])).toEqual({ ok: false, failure: "refused" });
      expect(await backend().write(["hard.txt"], body("1"))).toEqual({
        ok: false,
        failure: "refused",
      });
      expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("outside-secret");
    });

    // Root opens whatever the mode says: only another user meets the refusal.
    it.skipIf(process.getuid?.() === 0)(
      "refuses what it may not open: a private directory, anything below it, a private file",
      async () => {
        await mkdir(join(root, "private"));
        await writeFile(join(root, "private", "x"), "x");
        await writeFile(join(root, "locked.txt"), "l");
        await writeFile(join(root, "open.txt"), "o");
        await chmod(join(root, "private"), 0o000);
        await chmod(join(root, "locked.txt"), 0o000);
        try {
          const b = backend();
          const refusedOutcome = { ok: false as const, failure: "refused" as const };
          expect(await b.read(["private", "x"])).toEqual(refusedOutcome);
          expect(await b.write(["private", "x"], body("y"))).toEqual(refusedOutcome);
          expect(await b.write(["private", "new", "y.txt"], body("y"))).toEqual(refusedOutcome);
          expect(await b.read(["locked.txt"])).toEqual(refusedOutcome);
          expect(await b.write(["locked.txt"], body("y"))).toEqual(refusedOutcome);
          for (const recursive of [false, true]) {
            expect(await b.list(["private"], recursive)).toEqual(refusedOutcome);
            expect(await b.list(["private", "x"], recursive)).toEqual(refusedOutcome);
          }
          const listed = await b.list([], true);
          expect(listed.ok && listed.listing.truncated).toBe(true);
          expect(listed.ok && sorted(listed.listing.entries).map((e) => e.path)).toEqual([
            "locked.txt",
            "open.txt",
            "private",
          ]);
        } finally {
          await chmod(join(root, "private"), 0o755);
          await chmod(join(root, "locked.txt"), 0o644);
        }
        expect(await readFile(join(root, "locked.txt"), "utf8")).toBe("l");
      },
    );

    it("refuses a file over the cap without reading it", async () => {
      const limits = { ...WORKSPACE_GATEWAY_LIMITS, fileMaxBytes: 4 };
      await writeFile(join(root, "big.txt"), "12345");
      const b = createLocalBackend({ root }, { procfs: walk.procfs }, limits);
      expect(await b.read(["big.txt"])).toEqual({ ok: false, failure: "too_large" });
    });

    it("bounds a listing: entries past the cap set `truncated`, depth past the cap is not walked", async () => {
      for (let i = 0; i < 5; i++) await writeFile(join(root, `f${i}`), "x");
      const few = createLocalBackend(
        { root },
        { procfs: walk.procfs },
        { ...WORKSPACE_GATEWAY_LIMITS, listMaxEntries: 3 },
      );
      const listed = await few.list([], true);
      expect(listed.ok && listed.listing.entries.length).toBe(3);
      expect(listed.ok && listed.listing.truncated).toBe(true);

      await mkdir(join(root, "a/b/c"), { recursive: true });
      const shallow = createLocalBackend(
        { root },
        { procfs: walk.procfs },
        { ...WORKSPACE_GATEWAY_LIMITS, maxDepth: 2 },
      );
      // `a/b/c` is deeper than the gateway accepts: left out, the listing truncated.
      const deep = await shallow.list(["a"], true);
      expect(deep).toEqual({
        ok: true,
        listing: { entries: [{ path: "a/b", type: "dir", size: 0 }], truncated: true },
      });
    });

    it("refuses a FIFO for read and write without ever blocking on it", async () => {
      expect(spawnSync("mkfifo", [join(root, "pipe")]).status).toBe(0);
      expect(await backend().read(["pipe"])).toEqual({ ok: false, failure: "not_a_file" });
      expect(await backend().write(["pipe"], body("x"))).toEqual({
        ok: false,
        failure: "not_a_file",
      });
      // Twenty more at once: none waits for a writer or a reader.
      const many = await Promise.all(Array.from({ length: 20 }, () => backend().read(["pipe"])));
      expect(many.every((outcome) => !outcome.ok)).toBe(true);
    }, 5_000);

    it.skipIf(!MKNOD)("refuses a device node for read and write", async () => {
      expect(spawnSync("mknod", [join(root, "null"), "c", "1", "3"]).status).toBe(0);
      expect(await backend().read(["null"])).toEqual({ ok: false, failure: "not_a_file" });
      expect(await backend().write(["null"], body("x"))).toEqual({
        ok: false,
        failure: "not_a_file",
      });
    });

    it("a write leaves an existing directory as it was and an overwritten file its mode", async () => {
      await mkdir(join(root, "keep"));
      await chmod(join(root, "keep"), 0o700);
      await utimes(join(root, "keep"), 1_000_000, 1_000_000);
      await writeFile(join(root, "keep", "script.sh"), "old");
      await chmod(join(root, "keep", "script.sh"), 0o755);
      await utimes(join(root, "keep"), 1_000_000, 1_000_000);
      expect((await backend().write(["keep", "new.txt"], body("n"))).ok).toBe(true);
      expect((await backend().write(["keep", "script.sh"], body("new"))).ok).toBe(true);
      const dir = await stat(join(root, "keep"));
      expect(dir.mode & 0o777).toBe(0o700);
      expect((await stat(join(root, "keep", "script.sh"))).mode & 0o777).toBe(0o755);
      expect((await stat(join(root, "keep", "new.txt"))).mode & 0o777).toBe(0o660);
      expect(await readFile(join(root, "keep", "script.sh"), "utf8")).toBe("new");
    });

    it("what a write creates is the workspace group's at every depth (setgid root), whatever the umask", async () => {
      // The guest's layout: the root setgid, in a group the sidecar holds (here, the test's own).
      const gid = process.getgid!();
      await chown(root, process.getuid!(), gid);
      await chmod(root, 0o2770);
      const previous = process.umask(0o077);
      try {
        expect((await backend().write(["a", "b", "f.txt"], body("f"))).ok).toBe(true);
        expect((await backend().write(["a", "g.txt"], body("g"))).ok).toBe(true);
      } finally {
        process.umask(previous);
      }
      const modes = async (...path: string[]) => {
        const info = await stat(join(root, ...path));
        return [info.mode & 0o7777, info.gid];
      };
      expect(await modes()).toEqual([0o2770, gid]);
      expect(await modes("a")).toEqual([0o2770, gid]);
      expect(await modes("a", "b")).toEqual([0o2770, gid]);
      expect(await modes("a", "b", "f.txt")).toEqual([0o660, gid]);
      expect(await modes("a", "g.txt")).toEqual([0o660, gid]);
    });

    it("a body shorter than declared is refused: a file it created is removed, one it overwrote left empty", async () => {
      const short = (): WriteBody => ({ size: 10, stream: new Blob([encode("1234")]).stream() });
      expect(await backend().write(["cut.txt"], short())).toEqual({
        ok: false,
        failure: "incomplete_body",
      });
      expect(existsSync(join(root, "cut.txt"))).toBe(false);
      await writeFile(join(root, "old.txt"), "previous");
      expect(await backend().write(["old.txt"], short())).toEqual({
        ok: false,
        failure: "incomplete_body",
      });
      expect(await readFile(join(root, "old.txt"), "utf8")).toBe("");
    });

    it("a body without a length is written whole under the cap; past it, or cut, it leaves nothing", async () => {
      const capped = createLocalBackend(
        { root },
        { procfs: walk.procfs },
        { ...WORKSPACE_GATEWAY_LIMITS, fileMaxBytes: 8 },
      );
      expect(await capped.write(["d", "ok.txt"], chunked(["1234", "5678"]))).toEqual({
        ok: true,
        size: 8,
      });
      expect(await readFile(join(root, "d", "ok.txt"), "utf8")).toBe("12345678");
      expect(await capped.write(["d", "big.txt"], chunked(["1234", "56789"]))).toEqual({
        ok: false,
        failure: "too_large",
      });
      expect(await capped.write(["d", "cut.txt"], chunked(["12"], true))).toEqual({
        ok: false,
        failure: "incomplete_body",
      });
      expect((await readdir(join(root, "d"))).sort()).toEqual(["ok.txt"]);
    });

    it("answers not_found, not_a_file and conflict", async () => {
      await mkdir(join(root, "dir"));
      await writeFile(join(root, "file"), "x");
      expect(await backend().read(["missing"])).toEqual({ ok: false, failure: "not_found" });
      expect(await backend().read(["dir"])).toEqual({ ok: false, failure: "not_a_file" });
      expect(await backend().write(["file", "child"], body("1"))).toEqual({
        ok: false,
        failure: "conflict",
      });
    });
  });
}

describe.skipIf(!LINUX)("local backend — a directory swapped for a symlink mid-walk", () => {
  it("never follows the swap: every request resolves inside the root or is refused", async () => {
    // A racer flips `dir` between a real directory and a symlink to `outside` while the gateway
    // reads `dir/secret.txt` in a loop. With the descriptor walk no read may return the outside
    // file's bytes, whichever state each step observed, and a read that fails meets a symlink
    // (`refused`) or nothing (`not_found`): `dir` is never a file.
    await mkdir(join(root, "real"));
    await writeFile(join(root, "real", "secret.txt"), "inside");
    const backend = createLocalBackend({ root }, { procfs: true });
    let racing = true;
    const racer = (async () => {
      while (racing) {
        await rm(join(root, "dir"), { recursive: true, force: true });
        await symlink(outside, join(root, "dir")).catch(() => {});
        await rm(join(root, "dir"), { force: true });
        await symlink(join(root, "real"), join(root, "dir")).catch(() => {});
        await rm(join(root, "dir"), { force: true });
        await mkdir(join(root, "dir")).catch(() => {});
        await writeFile(join(root, "dir", "secret.txt"), "inside").catch(() => {});
      }
    })();
    const seen = new Set<string>();
    const failures = new Set<string>();
    try {
      for (let i = 0; i < 2_000; i++) {
        const read = await backend.read(["dir", "secret.txt"]);
        if (!read.ok) failures.add(read.failure);
        const text = await readText(read);
        if (text !== false) seen.add(text);
      }
    } finally {
      racing = false;
      await racer;
    }
    expect(seen.has("outside-secret")).toBe(false);
    expect([...failures].filter((f) => f !== "refused" && f !== "not_found")).toEqual([]);
  });
});

describe("local backend — the sidecar's workspace pin", () => {
  it("refuses a root that holds the pin or lies inside it, as given or as it resolves", async () => {
    for (const reaching of [
      "/",
      "/.",
      SIDECAR_WORKSPACE_PIN_PATH,
      `${SIDECAR_WORKSPACE_PIN_PATH}/`,
      `${SIDECAR_WORKSPACE_PIN_PATH}/sub`,
      "/tmp/..",
    ]) {
      expect(rootReachesWorkspacePin(reaching), reaching).toBe(true);
      expect(() => createLocalBackend({ root: reaching }), reaching).toThrow(
        SIDECAR_WORKSPACE_PIN_PATH,
      );
      expect(() => workspaceBackendFor({ kind: "local", root: reaching }), reaching).toThrow(
        SIDECAR_WORKSPACE_PIN_PATH,
      );
    }
    // A link to `/` is `/`.
    await symlink("/", join(base, "slash"));
    expect(() => createLocalBackend({ root: join(base, "slash") })).toThrow();
    expect(rootReachesWorkspacePin(root)).toBe(false);
    expect(rootReachesWorkspacePin(`${SIDECAR_WORKSPACE_PIN_PATH}-other`)).toBe(false);
  });
});

// ─── docker-archive backend, against an engine double ───────────────────────

interface EngineCall {
  path: string;
  method: string;
  body?: Uint8Array;
  signal?: AbortSignal;
}

/**
 * An engine that answers with `answer` and records every call. A streamed request body is read
 * whole before `answer` runs, unless `answer` reads it itself (`call.stream`).
 */
function engineDouble(
  answer: (call: EngineCall, stream?: ReadableStream<Uint8Array>) => Response | Promise<Response>,
  options: { readBody?: boolean } = {},
): {
  engine: (path: string, init?: RequestInit) => Promise<Response>;
  calls: EngineCall[];
} {
  const calls: EngineCall[] = [];
  return {
    calls,
    engine: async (path, init) => {
      const call: EngineCall = { path, method: init?.method ?? "GET" };
      if (init?.signal) call.signal = init.signal;
      calls.push(call);
      const stream = init?.body instanceof ReadableStream ? init.body : undefined;
      if (init?.body instanceof Uint8Array) call.body = init.body;
      if (stream && options.readBody !== false) {
        call.body = new Uint8Array(await new Response(stream).arrayBuffer());
        return answer(call);
      }
      return answer(call, stream);
    },
  };
}

/** What a `HEAD` on the archive API answers for an existing path of Go `os.FileMode` `mode`. */
function pathStat(mode: number): Response {
  const stat = btoa(JSON.stringify({ name: "x", size: 0, mode, mtime: "", linkTarget: "" }));
  return new Response(null, { status: 200, headers: { "x-docker-container-path-stat": stat } });
}
const GO_DIR = 2 ** 31 + 0o755;
const GO_SYMLINK = 2 ** 27 + 0o777;
const GO_FILE = 0o644;

/** The headers of an archive, as the engine would read them. */
function archiveHeaders(archive: Uint8Array) {
  const out: Array<{
    name: string;
    type: string;
    mode: number;
    uid: number;
    gid: number;
    size: number;
    mtime: number;
  }> = [];
  let offset = 0;
  const field = (block: Uint8Array, from: number, to: number) =>
    new TextDecoder().decode(block.subarray(from, to)).replace(/\0.*$/s, "").trim();
  while (offset + 512 <= archive.length) {
    const block = archive.subarray(offset, offset + 512);
    if (block.every((b) => b === 0)) break;
    const size = parseInt(field(block, 124, 136) || "0", 8);
    const type = String.fromCharCode(block[156]!);
    const body = archive.subarray(offset + 512, offset + 512 + size);
    out.push({
      name:
        type === "x"
          ? [...paxRecords(body)].map(([k, v]) => `${k}=${v}`).join(",")
          : field(block, 0, 100),
      type,
      mode: parseInt(field(block, 100, 108), 8),
      uid: parseInt(field(block, 108, 116), 8),
      gid: parseInt(field(block, 116, 124), 8),
      size,
      mtime: parseInt(field(block, 136, 148), 8),
    });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

/** A tar entry as the engine streams it: a file, a directory, or a link (`buildUstar` writes no links). */
type TarEntry =
  | { path: string; type: "file"; content?: Uint8Array; pax?: boolean }
  | { path: string; type: "directory"; pax?: boolean }
  | { path: string; type: "symlink" | "hardlink"; linkname: string };

/** Re-stamp a header block: typeflag (and linkname), then the checksum. */
function restamp(header: Uint8Array, typeflag: string, linkname?: string): void {
  header[156] = typeflag.charCodeAt(0);
  if (linkname !== undefined) header.set(encode(linkname), 157);
  header.fill(0x20, 148, 156);
  const sum = header.reduce((acc, byte) => acc + byte, 0);
  header.set(encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
}

/** One PAX record whose length counts its own bytes, as Go writes it. */
function paxRecord(key: string, value: string): Uint8Array {
  const rest = encode(` ${key}=${value}\n`).length;
  let length = rest + 1;
  while (String(length).length + rest !== length) length++;
  return encode(`${length} ${key}=${value}\n`);
}

const tarBytes = (entries: TarEntry[]) => {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const path = entry.path.replace(/\/$/, "");
    const ustar: UstarEntry =
      entry.type === "directory"
        ? { path, type: "directory", mode: 0o755, uid: 0, gid: 0 }
        : {
            path: "pax" in entry && entry.pax ? "placeholder" : path,
            type: "file",
            mode: 0o644,
            uid: 0,
            gid: 0,
            content: entry.type === "file" ? (entry.content ?? new Uint8Array()) : new Uint8Array(),
          };
    if ("pax" in entry && entry.pax) {
      // Go's archive/tar: a PAX `path` record for a name the USTAR fields cannot carry as is.
      const record = paxRecord("path", entry.type === "directory" ? `${path}/` : path);
      const pax = buildUstar([
        { path: "PaxHeaders/x", type: "file", mode: 0o644, uid: 0, gid: 0, content: record },
      ]);
      const paxHead = pax.subarray(0, pax.length - 1024);
      restamp(paxHead, "x");
      parts.push(paxHead);
      if (entry.type === "directory") ustar.path = "placeholder";
    }
    const one = buildUstar([ustar]);
    // Drop the two end-of-archive blocks; links get their header re-stamped.
    const block = one.subarray(0, one.length - 1024);
    if (entry.type === "symlink") restamp(block, "2", entry.linkname);
    if (entry.type === "hardlink") restamp(block, "1", entry.linkname);
    parts.push(block);
  }
  parts.push(new Uint8Array(1024));
  return parts;
};

const tar = (entries: TarEntry[]) =>
  new Response(new Blob(tarBytes(entries)), { headers: { "content-type": "application/x-tar" } });

/**
 * An archive holding one file of `size` bytes, made as it is pulled in `chunk`-byte pieces, and the
 * count of archive bytes pulled so far.
 */
function lazyArchive(path: string, size: number, chunk = 64 * 1024) {
  const head = ustarHeader({ path, type: "file", mode: 0o644, uid: 0, gid: 0 }, size);
  const total = head.length + Math.ceil(size / 512) * 512 + 1024;
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= total) return controller.close();
      const piece = new Uint8Array(Math.min(chunk, total - pulled));
      if (pulled < head.length) piece.set(head.subarray(pulled, pulled + piece.length));
      pulled += piece.length;
      controller.enqueue(piece);
    },
  });
  return { stream, pulled: () => pulled };
}

describe("docker-archive backend", () => {
  const holder = { container: "holder-1", root: "/workspace" };

  it("asks the engine for the path under the root, in the holder container", async () => {
    const { engine, calls } = engineDouble(() =>
      tar([{ path: "f.txt", type: "file", content: encode("hi") }]),
    );
    const read = await createDockerArchiveBackend(holder, engine).read(["a b", "f.txt"]);
    expect(await readText(read)).toBe("hi");
    expect(calls[0]!.path).toBe(
      `/containers/holder-1/archive?path=${encodeURIComponent("/workspace/a b/f.txt")}`,
    );
  });

  it("refuses a path the engine resolves to a symlink or a hard link", async () => {
    for (const entry of [
      { path: "l", type: "symlink", linkname: "/etc/passwd" },
      { path: "l", type: "hardlink", linkname: "other" },
    ] as TarEntry[]) {
      const { engine } = engineDouble(() => tar([entry]));
      expect(await createDockerArchiveBackend(holder, engine).read(["l"])).toEqual({
        ok: false,
        failure: "refused",
      });
    }
  });

  it("refuses a file over the cap from its header alone", async () => {
    const { engine } = engineDouble(() =>
      tar([{ path: "big", type: "file", content: new Uint8Array(10) }]),
    );
    const backend = createDockerArchiveBackend(holder, engine, {
      ...WORKSPACE_GATEWAY_LIMITS,
      fileMaxBytes: 4,
    });
    expect(await backend.read(["big"])).toEqual({ ok: false, failure: "too_large" });
  });

  it("streams a read: a range of a file at the cap pulls the archive only up to the range", async () => {
    const size = WORKSPACE_GATEWAY_LIMITS.fileMaxBytes;
    const archive = lazyArchive("big", size);
    const { engine } = engineDouble(() => new Response(archive.stream));
    const read = await createDockerArchiveBackend(holder, engine).read(["big"]);
    expect(read.ok && read.file.size).toBe(size);
    if (!read.ok) return;
    const part = await new Response(read.file.stream({ start: 1000, end: 1009 })).bytes();
    expect(part.length).toBe(10);
    expect(archive.pulled()).toBeLessThanOrEqual(3 * 64 * 1024);
  });

  it("streams a write: the engine receives the body while the client is still sending it", async () => {
    let engineSawFirst!: () => void;
    const sawFirst = new Promise<void>((resolve) => (engineSawFirst = resolve));
    const first = new Uint8Array(4096).fill(1);
    const second = new Uint8Array(4096).fill(2);
    let sent = 0;
    const clientBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent === 0) controller.enqueue(first);
        else if (sent === 1) {
          // The rest of the body leaves only once the engine has the first part.
          await sawFirst;
          controller.enqueue(second);
        } else controller.close();
        sent++;
      },
    });
    let received = new Uint8Array(0);
    const { engine } = engineDouble(
      async (call, stream) => {
        if (call.method === "HEAD") return new Response(null, { status: 200 });
        const reader = stream!.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const merged = new Uint8Array(received.length + value.length);
          merged.set(received);
          merged.set(value, received.length);
          received = merged;
          if (received.length >= 512 + first.length) engineSawFirst();
        }
        return new Response(null, { status: 200 });
      },
      { readBody: false },
    );
    const written = await createDockerArchiveBackend(holder, engine).write(["f.bin"], {
      size: 8192,
      stream: clientBody,
    });
    expect(written).toEqual({ ok: true, size: 8192 });
    expect(received.subarray(512, 512 + 4096)).toEqual(first);
    expect(received.subarray(512 + 4096, 512 + 8192)).toEqual(second);
  }, 5_000);

  it("writes one archive at the root: only the missing parents, runner-owned, dated now; never overwriting a non-directory", async () => {
    const existing = new Set(["/workspace/a"]);
    const { engine, calls } = engineDouble((call) => {
      if (call.method !== "HEAD") return new Response(null, { status: 200 });
      const path = decodeURIComponent(call.path.split("path=")[1]!);
      return existing.has(path) ? pathStat(GO_DIR) : new Response(null, { status: 404 });
    });
    const before = Math.floor(Date.now() / 1000);
    const written = await createDockerArchiveBackend(holder, engine).write(
      ["a", "b", "c", "f.txt"],
      body("abc"),
    );
    expect(written).toEqual({ ok: true, size: 3 });
    // From the top; the walk stops at the first parent missing.
    expect(calls.filter((c) => c.method === "HEAD").map((c) => decodeURIComponent(c.path))).toEqual(
      [
        "/containers/holder-1/archive?path=/workspace/a",
        "/containers/holder-1/archive?path=/workspace/a/b",
      ],
    );
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.path).toBe(
      `/containers/holder-1/archive?path=${encodeURIComponent("/workspace")}&noOverwriteDirNonDir=true`,
    );
    const headers = archiveHeaders(put.body!);
    expect(
      headers.map(({ name, type, mode, uid, gid }) => ({ name, type, mode, uid, gid })),
    ).toEqual([
      { name: "a/b/", type: "5", mode: 0o755, ...RUNNER_USER },
      { name: "a/b/c/", type: "5", mode: 0o755, ...RUNNER_USER },
      { name: "a/b/c/f.txt", type: "0", mode: 0o644, ...RUNNER_USER },
    ]);
    for (const header of headers) expect(header.mtime).toBeGreaterThanOrEqual(before);
  });

  it("refuses a parent that is a symlink and one that is not a directory, writing nothing", async () => {
    for (const [mode, failure] of [
      [GO_SYMLINK, "refused"],
      [GO_FILE, "conflict"],
    ] as const) {
      const { engine, calls } = engineDouble((call) =>
        call.method === "HEAD" ? pathStat(mode) : new Response(null, { status: 200 }),
      );
      expect(await createDockerArchiveBackend(holder, engine).write(["l", "f"], body("x"))).toEqual(
        { ok: false, failure },
      );
      expect(calls.map((c) => c.method)).toEqual(["HEAD"]);
    }
  });

  it("emits no directory at all when the parent exists", async () => {
    const { engine, calls } = engineDouble((call) =>
      call.method === "HEAD" ? pathStat(GO_DIR) : new Response(null, { status: 200 }),
    );
    await createDockerArchiveBackend(holder, engine).write(["keep", "script.sh"], body("x"));
    const put = calls.find((c) => c.method === "PUT")!;
    expect(archiveHeaders(put.body!).map((h) => h.name)).toEqual(["keep/script.sh"]);
  });

  it("maps the engine's refusals: 404, a non-directory conflict, a read-only root, a full workspace", async () => {
    const cases: [Response, string][] = [
      [new Response("no such file", { status: 404 }), "not_found"],
      [new Response("cannot overwrite non-directory with directory", { status: 400 }), "conflict"],
      [new Response("container rootfs is marked read-only", { status: 403 }), "refused"],
      [
        new Response("write /workspace/x: no space left on device", { status: 500 }),
        "workspace_full",
      ],
      [new Response("boom", { status: 500 }), "backend_error"],
    ];
    for (const [response, failure] of cases) {
      const { engine } = engineDouble(() => response);
      expect(await createDockerArchiveBackend(holder, engine).write(["x"], body(""))).toEqual({
        ok: false,
        failure: failure as never,
      });
    }
  });

  it("a body without a length is spooled, then sent with its size in the header; the spool is removed", async () => {
    const before = await spools();
    const { engine, calls } = engineDouble((call) =>
      call.method === "HEAD" ? pathStat(GO_DIR) : new Response(null, { status: 200 }),
    );
    const backend = createDockerArchiveBackend(holder, engine, {
      ...WORKSPACE_GATEWAY_LIMITS,
      fileMaxBytes: 8,
    });
    expect(await backend.write(["d", "f.bin"], chunked(["1234", "5678"]))).toEqual({
      ok: true,
      size: 8,
    });
    const put = calls.find((c) => c.method === "PUT")!;
    expect(archiveHeaders(put.body!).map((h) => [h.name, h.size])).toEqual([["d/f.bin", 8]]);
    expect(new TextDecoder().decode(put.body!.subarray(512, 520))).toBe("12345678");
    expect(await spools()).toEqual(before);
  });

  it("a body without a length past the cap, or cut, never reaches the engine and leaves no spool", async () => {
    const before = await spools();
    const { engine, calls } = engineDouble(() => pathStat(GO_DIR));
    const backend = createDockerArchiveBackend(holder, engine, {
      ...WORKSPACE_GATEWAY_LIMITS,
      fileMaxBytes: 8,
    });
    expect(await backend.write(["f.bin"], chunked(["1234", "56789"]))).toEqual({
      ok: false,
      failure: "too_large",
    });
    expect(await backend.write(["f.bin"], chunked(["12"], true))).toEqual({
      ok: false,
      failure: "incomplete_body",
    });
    expect(calls).toEqual([]);
    expect(await spools()).toEqual(before);
  });

  it("a full workspace: the file the engine cut at the cap is emptied", async () => {
    const { engine, calls } = engineDouble((call) =>
      call.method === "HEAD"
        ? pathStat(GO_DIR)
        : calls.filter((c) => c.method === "PUT").length === 1
          ? new Response("write /workspace/d/big: no space left on device", { status: 500 })
          : new Response(null, { status: 200 }),
    );
    const written = await createDockerArchiveBackend(holder, engine).write(
      ["d", "big"],
      body(new Uint8Array(4096)),
    );
    expect(written).toEqual({ ok: false, failure: "workspace_full" });
    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts).toHaveLength(2);
    expect(archiveHeaders(puts[1]!.body!).map(({ name, size }) => ({ name, size }))).toEqual([
      { name: "d/big", size: 0 },
    ]);
  });

  it("a body shorter than declared is refused and the file emptied", async () => {
    const { engine, calls } = engineDouble(
      async (call, stream) => {
        if (call.method === "HEAD") return new Response(null, { status: 200 });
        if (stream) await new Response(stream).arrayBuffer();
        return new Response(null, { status: 200 });
      },
      { readBody: false },
    );
    const short: WriteBody = { size: 10, stream: new Blob([encode("1234")]).stream() };
    expect(await createDockerArchiveBackend(holder, engine).write(["f"], short)).toEqual({
      ok: false,
      failure: "incomplete_body",
    });
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2);
  });

  it("a body cut while the engine read it is incomplete, and the file emptied, whatever the engine answered", async () => {
    const { engine, calls } = engineDouble(
      async (call, stream) => {
        if (call.method === "HEAD") return new Response(null, { status: 200 });
        if (!stream) return new Response(null, { status: 200 });
        // The engine extracts what it read, then answers its own error on the short archive.
        await new Response(stream).arrayBuffer().catch(() => {});
        return new Response("unexpected EOF", { status: 500 });
      },
      { readBody: false },
    );
    const short: WriteBody = { size: 10, stream: new Blob([encode("1234")]).stream() };
    expect(await createDockerArchiveBackend(holder, engine).write(["f"], short)).toEqual({
      ok: false,
      failure: "incomplete_body",
    });
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2);
  });

  /** The backend listing `root` (the sidecar's mount of the volume), its engine recording calls. */
  const listing = (
    limits: Parameters<typeof mountWorkspaceGateway>[2] = WORKSPACE_GATEWAY_LIMITS,
  ) => {
    const { engine, calls } = engineDouble(() => new Response(null, { status: 500 }));
    return {
      backend: createDockerArchiveBackend(holder, engine, limits, { root, procfs: LINUX }),
      calls,
    };
  };

  it("lists through the volume's mount, never asking the engine: links skipped, depth as asked", async () => {
    await writeFile(join(root, "a.txt"), "abc");
    await mkdir(join(root, "d"));
    await writeFile(join(root, "d", "b.txt"), "b");
    await symlink("/etc", join(root, "l"));
    const { backend, calls } = listing();
    const shallow = await backend.list([], false);
    expect(shallow.ok && sorted(shallow.listing.entries)).toEqual([
      { path: "a.txt", type: "file", size: 3 },
      { path: "d", type: "dir", size: 0 },
    ]);
    const deep = await backend.list([], true);
    expect(deep.ok && sorted(deep.listing.entries).map((e) => e.path)).toEqual([
      "a.txt",
      "d",
      "d/b.txt",
    ]);
    expect(calls).toEqual([]);
  });

  it("lists a path naming a file as that file's one entry; a link or a FIFO there is no directory", async () => {
    await mkdir(join(root, "d"));
    await writeFile(join(root, "d", "f.txt"), "1234567");
    await symlink(outside, join(root, "lnk"));
    expect(spawnSync("mkfifo", [join(root, "fifo")]).status).toBe(0);
    const { backend } = listing();
    for (const recursive of [false, true]) {
      expect(await backend.list(["d", "f.txt"], recursive)).toEqual({
        ok: true,
        listing: { entries: [{ path: "d/f.txt", type: "file", size: 7 }] },
      });
    }
    for (const name of ["lnk", "fifo"]) {
      expect(await backend.list([name], false)).toEqual({ ok: false, failure: "not_a_directory" });
    }
    expect(await backend.list(["missing"], false)).toEqual({ ok: false, failure: "not_found" });
  });

  it("a file's size costs nothing: a huge sparse file hides no entry beside it", async () => {
    await mkdir(join(root, "a"));
    const huge = await open(join(root, "a", "huge-sparse"), "w");
    await huge.truncate(600 * 1024 * 1024);
    await huge.close();
    await writeFile(join(root, "z-visible"), "z");
    const { backend } = listing();
    const started = performance.now();
    const listed = await backend.list([], true);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(listed.ok && listed.listing).toEqual({
      entries: expect.arrayContaining([
        { path: "a", type: "dir", size: 0 },
        { path: "a/huge-sparse", type: "file", size: 600 * 1024 * 1024 },
        { path: "z-visible", type: "file", size: 1 },
      ]),
    });
  });

  it("lists multi-byte names at every depth, short and long", async () => {
    const long = `${"é".repeat(60)}.txt`;
    await writeFile(join(root, "é.txt"), "e");
    await mkdir(join(root, "dé", "日本"), { recursive: true });
    await writeFile(join(root, "dé", "ü.txt"), "uu");
    await writeFile(join(root, "dé", "日本", long), "l");
    const listed = await listing().backend.list([], true);
    expect(listed.ok && sorted(listed.listing.entries)).toEqual(
      sorted([
        { path: "é.txt", type: "file", size: 1 },
        { path: "dé", type: "dir", size: 0 },
        { path: "dé/ü.txt", type: "file", size: 2 },
        { path: "dé/日本", type: "dir", size: 0 },
        { path: `dé/日本/${long}`, type: "file", size: 1 },
      ]),
    );
  });

  it("stops a listing at the entry cap, at its time bound and when the request goes away", async () => {
    for (let i = 0; i < 10; i++) await writeFile(join(root, `f${i}`), "x");
    const capped = await listing({ ...WORKSPACE_GATEWAY_LIMITS, listMaxEntries: 4 }).backend.list(
      [],
      false,
    );
    expect(capped.ok && capped.listing.truncated).toBe(true);
    expect(capped.ok && capped.listing.entries.length).toBe(4);
    const timed = await listing({ ...WORKSPACE_GATEWAY_LIMITS, listMaxMillis: 0 }).backend.list(
      [],
      true,
    );
    expect(timed).toEqual({ ok: true, listing: { entries: [], truncated: true } });
    const gone = await listing().backend.list([], true, AbortSignal.abort());
    expect(gone).toEqual({ ok: true, listing: { entries: [], truncated: true } });
  });

  it("stops a listing at its byte bound, counting the bytes JSON escapes", async () => {
    // Each name is 200 control characters: 1 200 bytes once JSON escapes them.
    await writeFile(join(root, "\u0001".repeat(200)), "x");
    await writeFile(join(root, "\u0002".repeat(200)), "x");
    const limits = { ...WORKSPACE_GATEWAY_LIMITS, listMaxBytes: 1_500 };
    const listed = await listing(limits).backend.list([], false);
    expect(listed.ok && listed.listing.truncated).toBe(true);
    expect(listed.ok && listed.listing.entries.length).toBe(1);
    expect(
      listed.ok && new TextEncoder().encode(JSON.stringify(listed.listing.entries)).byteLength,
    ).toBeLessThanOrEqual(limits.listMaxBytes);
  });

  it("leaves out, truncated, a path longer than the gateway accepts, and lists the rest", async () => {
    const long = "d".repeat(200);
    await mkdir(join(root, long, long, long), { recursive: true });
    await writeFile(join(root, "short"), "s");
    const limits = { ...WORKSPACE_GATEWAY_LIMITS, pathMaxBytes: 450 };
    const listed = await listing(limits).backend.list([], true);
    expect(listed.ok && listed.listing.truncated).toBe(true);
    expect(listed.ok && sorted(listed.listing.entries).map((e) => e.path)).toEqual([
      long,
      `${long}/${long}`,
      "short",
    ]);
  });

  it.skipIf(process.getuid?.() === 0)(
    "marks a listing truncated past a directory it may not read; refuses it and what is below it",
    async () => {
      await mkdir(join(root, "private"));
      await writeFile(join(root, "private", "x"), "x");
      await writeFile(join(root, "open.txt"), "o");
      await chmod(join(root, "private"), 0o000);
      try {
        const { backend } = listing();
        const listed = await backend.list([], true);
        expect(listed.ok && listed.listing.truncated).toBe(true);
        expect(listed.ok && sorted(listed.listing.entries).map((e) => e.path)).toEqual([
          "open.txt",
          "private",
        ]);
        for (const path of [["private"], ["private", "x"]]) {
          expect(await backend.list(path, false)).toEqual({ ok: false, failure: "refused" });
        }
      } finally {
        await chmod(join(root, "private"), 0o755);
      }
    },
  );

  it("answers a listing whose volume mount is missing with backend_error", async () => {
    const { engine } = engineDouble(() => new Response(null, { status: 500 }));
    const backend = createDockerArchiveBackend(holder, engine, WORKSPACE_GATEWAY_LIMITS, {
      root: join(base, "not-mounted"),
    });
    expect(await backend.list([], false)).toEqual({ ok: false, failure: "backend_error" });
  });

  it("reads back the PAX path the writer emits for a long multi-byte name", async () => {
    const path = `${"ü".repeat(40)}/${"日本".repeat(30)}.txt`;
    const head = ustarHeader({ path, type: "file", mode: 0o644, uid: 0, gid: 0 }, 0, {
      longPaths: "pax",
    });
    const reader = new TarStreamReader(new Blob([head, new Uint8Array(1024)]).stream());
    expect(await reader.next()).toEqual({ path, type: "file", size: 0 });
    expect(paxRecords(paxRecord("path", "é"))).toEqual(new Map([["path", "é"]]));
    // A record after a multi-byte one starts where the bytes say, not the characters.
    const records = new Uint8Array([
      ...paxRecord("path", "日本/é.txt"),
      ...paxRecord("mtime", "1"),
    ]);
    expect(paxRecords(records)).toEqual(
      new Map([
        ["path", "日本/é.txt"],
        ["mtime", "1"],
      ]),
    );
  });
});

// ─── routes ──────────────────────────────────────────────────────────────────

function gateway(
  backend: WorkspaceBackend | null,
  limits: Parameters<typeof mountWorkspaceGateway>[2] = WORKSPACE_GATEWAY_LIMITS,
): Hono {
  const app = new Hono();
  mountWorkspaceGateway(app, backend, limits);
  return app;
}

describe("workspace gateway routes", () => {
  it("answers every body in the shape the core schemas describe", async () => {
    await mkdir(join(root, "d"));
    await writeFile(join(root, "d", "f"), "0123456789");
    await symlink("/etc", join(root, "lnk"));
    const app = gateway(createLocalBackend({ root }));
    type Schema = { safeParse(body: unknown): { success: boolean } };
    const answers: Array<[string, RequestInit, number, Schema]> = [
      ["/workspace/list?recursive=true", {}, 200, workspaceListResponseSchema],
      ["/workspace/list?path=d/f", {}, 200, workspaceListResponseSchema],
      [
        "/workspace/file?path=d/g",
        { method: "PUT", body: "g", headers: { "content-length": "1" } },
        200,
        workspaceWriteResponseSchema,
      ],
      ["/workspace/list?path=missing", {}, 404, workspaceGatewayFailureSchema],
      ["/workspace/list?path=d/f/x", {}, 409, workspaceGatewayFailureSchema],
      ["/workspace/list?path=lnk/x", {}, 403, workspaceGatewayFailureSchema],
      ["/workspace/file?path=d", {}, 404, workspaceGatewayFailureSchema],
      ["/workspace/file?path=../x", {}, 400, workspaceGatewayFailureSchema],
      ["/workspace/list?recursive=maybe", {}, 400, workspaceGatewayFailureSchema],
      [
        "/workspace/file?path=d/h",
        { method: "PUT", body: "h", headers: { "content-length": "x" } },
        411,
        workspaceGatewayFailureSchema,
      ],
    ];
    for (const [path, init, status, schema] of answers) {
      const res = await app.request(path, init);
      expect([path, res.status]).toEqual([path, status]);
      const parsed = schema.safeParse(await res.json());
      expect([path, parsed.success]).toEqual([path, true]);
    }
    const none = await gateway(null).request("/workspace/list");
    expect(workspaceGatewayFailureSchema.safeParse(await none.json()).success).toBe(true);
  });

  it("answers 409 no_workspace on every route of a run without one", async () => {
    const app = gateway(null);
    for (const [path, method] of [
      ["/workspace/file?path=a", "GET"],
      ["/workspace/file?path=a", "PUT"],
      ["/workspace/list", "GET"],
    ] as const) {
      const res = await app.request(path, { method, ...(method === "PUT" ? { body: "x" } : {}) });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "no_workspace" });
    }
  });

  it("refuses a bad path with 400 before the backend sees it", async () => {
    let seen = 0;
    const counting: WorkspaceBackend = {
      read: async () => (seen++, { ok: false, failure: "not_found" }),
      write: async () => (seen++, { ok: true, size: 0 }),
      list: async () => (seen++, { ok: true, listing: { entries: [] } }),
    };
    const app = gateway(counting);
    for (const raw of ["../x", "/etc/passwd", "a%00b", ""]) {
      expect((await app.request(`/workspace/file?path=${raw}`)).status).toBe(400);
      expect(
        (await app.request(`/workspace/file?path=${raw}`, { method: "PUT", body: "x" })).status,
      ).toBe(400);
    }
    expect((await app.request("/workspace/list?path=..")).status).toBe(400);
    expect(seen).toBe(0);
  });

  it("hands every backend call the request's signal", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const recording: WorkspaceBackend = {
      read: async (_s, signal) => (signals.push(signal), { ok: false, failure: "not_found" }),
      write: async (_s, written, signal) => {
        signals.push(signal);
        await written.stream.cancel();
        return { ok: true, size: 0 };
      },
      list: async (_s, _r, signal) => (
        signals.push(signal),
        { ok: true, listing: { entries: [] } }
      ),
    };
    const app = gateway(recording);
    const controller = new AbortController();
    const init = { signal: controller.signal };
    await app.request("/workspace/file?path=a", init);
    await app.request("/workspace/file?path=a", {
      ...init,
      method: "PUT",
      body: "x",
      headers: { "content-length": "1" },
    });
    await app.request("/workspace/list", init);
    expect(signals).toHaveLength(3);
    controller.abort();
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
  });

  it("the docker-archive backend passes the signal to every engine call", async () => {
    const { engine, calls } = engineDouble(
      async (call, stream) => {
        if (stream) await new Response(stream).arrayBuffer();
        if (call.method === "HEAD") return new Response(null, { status: 404 });
        if (call.method === "PUT") return new Response(null, { status: 200 });
        return tar([{ path: "workspace/", type: "directory" }]);
      },
      { readBody: false },
    );
    const app = gateway(createDockerArchiveBackend({ container: "h", root: "/workspace" }, engine));
    const controller = new AbortController();
    await app.request("/workspace/file?path=d/a", { signal: controller.signal });
    await app.request("/workspace/file?path=d/a", {
      signal: controller.signal,
      method: "PUT",
      body: "x",
      headers: { "content-length": "1" },
    });
    expect(calls.map((c) => c.method)).toEqual(["GET", "HEAD", "PUT"]);
    controller.abort();
    expect(calls.every((c) => c.signal?.aborted)).toBe(true);
  });

  it("answers 507 workspace_full, and a Content-Length that is not a count 411", async () => {
    const { engine } = engineDouble((call) =>
      call.method === "PUT"
        ? new Response("write /workspace/big: no space left on device", { status: 500 })
        : new Response(null, { status: 200 }),
    );
    const app = gateway(createDockerArchiveBackend({ container: "h", root: "/workspace" }, engine));
    const full = await app.request("/workspace/file?path=big", {
      method: "PUT",
      body: "12",
      headers: { "content-length": "2" },
    });
    expect(full.status).toBe(507);
    expect(await full.json()).toEqual({ error: "workspace_full" });
    const malformed = await app.request("/workspace/file?path=big", {
      method: "PUT",
      body: "12",
      headers: { "content-length": "two" },
    });
    expect(malformed.status).toBe(411);
  });

  it("takes a body without a length, 413 past the cap; a cut one is answered 400 and logged", async () => {
    const limits = { ...WORKSPACE_GATEWAY_LIMITS, fileMaxBytes: 8 };
    const app = gateway(createLocalBackend({ root }, {}, limits), limits);
    const put = (stream: ReadableStream<Uint8Array>) =>
      app.request("/workspace/file?path=f", {
        method: "PUT",
        body: stream,
        duplex: "half",
      } as RequestInit);
    const ok = await put(chunked(["1234", "5678"]).stream);
    expect([ok.status, await ok.json()]).toEqual([200, { size: 8 }]);
    expect(await readFile(join(root, "f"), "utf8")).toBe("12345678");
    const big = await put(chunked(["1234", "56789"]).stream);
    expect([big.status, await big.json()]).toEqual([413, { error: "too_large" }]);
    const lines: string[] = [];
    const previousLevel = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "warn";
    _setLogSinkForTesting((_level, line) => lines.push(line));
    try {
      const cut = await put(chunked(["12"], true).stream);
      expect([cut.status, await cut.json()]).toEqual([400, { error: "incomplete_body" }]);
    } finally {
      _setLogSinkForTesting(null);
      if (previousLevel === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = previousLevel;
    }
    expect(lines.some((line) => line.includes("write body ended early"))).toBe(true);
    expect(await readFile(join(root, "f"), "utf8")).toBe("");
  });

  it("holds at most transfersMax file transfers in flight; one more is 503 workspace_busy", async () => {
    await writeFile(join(root, "f"), "0123456789");
    const app = gateway(createLocalBackend({ root }));
    const get = () => app.request("/workspace/file?path=f");
    const put = () =>
      app.request("/workspace/file?path=g", {
        method: "PUT",
        body: "x",
        headers: { "content-length": "1" },
      });
    // Two reads whose bodies are not sent yet hold both slots.
    const held = await Promise.all(
      Array.from({ length: WORKSPACE_GATEWAY_LIMITS.transfersMax }, get),
    );
    expect(held.map((r) => r.status)).toEqual(held.map(() => 200));
    for (const refused of [await get(), await put()]) {
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBe("1");
      expect(await refused.json()).toMatchObject({ error: "workspace_busy" });
    }
    // A body sent in full frees its slot; so does one dropped.
    expect(await held[0]!.text()).toBe("0123456789");
    expect((await put()).status).toBe(200);
    const third = await get();
    expect(third.status).toBe(200);
    await held[1]!.body!.cancel();
    const fourth = await get();
    expect(fourth.status).toBe(200);
    expect([await third.text(), await fourth.text()]).toEqual(["0123456789", "0123456789"]);
  });

  it("holds at most listsMax listings in flight, apart from the transfers; one more is 503 workspace_busy", async () => {
    const pending: Array<() => void> = [];
    const held: WorkspaceBackend = {
      ...createLocalBackend({ root }),
      list: () =>
        new Promise((resolve) =>
          pending.push(() => resolve({ ok: true, listing: { entries: [] } })),
        ),
    };
    await writeFile(join(root, "f"), "0123456789");
    const app = gateway(held);
    const lists = Array.from({ length: WORKSPACE_GATEWAY_LIMITS.listsMax }, () =>
      app.request("/workspace/list"),
    );
    await Bun.sleep(0);
    const refused = await app.request("/workspace/list");
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("1");
    expect(await refused.json()).toMatchObject({ error: "workspace_busy" });
    // The transfers' slots are their own.
    expect(await (await app.request("/workspace/file?path=f")).text()).toBe("0123456789");
    for (const release of pending.splice(0)) release();
    expect((await Promise.all(lists)).map((r) => r.status)).toEqual(lists.map(() => 200));
    const next = app.request("/workspace/list");
    await Bun.sleep(0);
    pending.splice(0).forEach((release) => release());
    expect((await next).status).toBe(200);
  });

  it("answers 416 to any range of an empty file", async () => {
    await writeFile(join(root, "empty"), "");
    const app = gateway(createLocalBackend({ root }));
    const res = await app.request("/workspace/file?path=empty", { headers: { range: "bytes=-5" } });
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */0");
    const whole = await app.request("/workspace/file?path=empty");
    expect(whole.status).toBe(200);
    expect(await whole.text()).toBe("");
  });

  it("serves a file whole, a range with 206, and an unsatisfiable range with 416", async () => {
    await writeFile(join(root, "f.txt"), "0123456789");
    const app = gateway(createLocalBackend({ root }));
    const whole = await app.request("/workspace/file?path=f.txt");
    expect(whole.status).toBe(200);
    expect(await whole.text()).toBe("0123456789");
    const part = await app.request("/workspace/file?path=f.txt", {
      headers: { range: "bytes=2-4" },
    });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-4/10");
    expect(await part.text()).toBe("234");
    const none = await app.request("/workspace/file?path=f.txt", {
      headers: { range: "bytes=20-" },
    });
    expect(none.status).toBe(416);
    expect((await app.request("/workspace/file?path=missing")).status).toBe(404);
  });

  it("answers 416 to a range starting at the size, and frees the transfer slot", async () => {
    await writeFile(join(root, "f.txt"), "0123456789");
    const limits = { ...WORKSPACE_GATEWAY_LIMITS, transfersMax: 1 };
    const app = gateway(createLocalBackend({ root }, {}, limits), limits);
    for (const range of ["bytes=10-", "bytes=10-12", "bytes=10-10"]) {
      const res = await app.request("/workspace/file?path=f.txt", { headers: { range } });
      expect(res.status, range).toBe(416);
      expect(res.headers.get("content-range")).toBe("bytes */10");
    }
    // The one slot came back each time: a whole read still goes through.
    expect(await (await app.request("/workspace/file?path=f.txt")).text()).toBe("0123456789");
  });

  it("writes a raw body and answers its size; over the cap is 413 and writes nothing", async () => {
    const limits = { ...WORKSPACE_GATEWAY_LIMITS, fileMaxBytes: 8 };
    const app = gateway(createLocalBackend({ root }, {}, limits), limits);
    const ok = await app.request("/workspace/file?path=d/new.txt", {
      method: "PUT",
      body: "1234",
      headers: { "content-length": "4" },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ size: 4 });
    expect(await readFile(join(root, "d/new.txt"), "utf8")).toBe("1234");

    const declared = await app.request("/workspace/file?path=big.txt", {
      method: "PUT",
      body: "123456789",
      headers: { "content-length": "9" },
    });
    expect(declared.status).toBe(413);
    expect(await Bun.file(join(root, "big.txt")).exists()).toBe(false);
  });

  it("lists with `recursive`, refusing any other value", async () => {
    await mkdir(join(root, "d"));
    await writeFile(join(root, "d/a"), "a");
    const app = gateway(createLocalBackend({ root }));
    const flat = await app.request("/workspace/list");
    expect(await flat.json()).toEqual({ entries: [{ path: "d", type: "dir", size: 0 }] });
    const deep = await app.request("/workspace/list?recursive=true");
    expect(await deep.json()).toEqual({
      entries: [
        { path: "d", type: "dir", size: 0 },
        { path: "d/a", type: "file", size: 1 },
      ],
    });
    expect((await app.request("/workspace/list?recursive=yes")).status).toBe(400);
  });
});
