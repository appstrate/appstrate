// SPDX-License-Identifier: Apache-2.0

/**
 * What a workspace listing may do to the code reading it: stop before its end
 * (`truncated`), name many files, or name entries a sandbox made up. The
 * sweep of `outputs/`, `publish_file` and the file arguments of `api_call`
 * read listings; none may claim completeness over a cut listing, cost a
 * listing per file, upload past the run's file cap, or use a hostile path.
 */

import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WORKSPACE_GATEWAY_LIMITS } from "@appstrate/core/sidecar-types";
import type { PublishedFile } from "../src/harness-tools.ts";
import {
  createPortFileUploader,
  portOutputsSource,
  summarizeArtifacts,
  sweepOutputs,
  type PublishFileBytes,
  type SweepOutputsDeps,
} from "../src/workspace-files.ts";
import {
  admitListing,
  localWorkspacePort,
  portFileReader,
  statWorkspaceFile,
  type WorkspaceEntry,
  type WorkspacePort,
} from "../src/workspace-port.ts";
import { memoryWorkspace } from "./memory-workspace.ts";

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** A publish sink recording names and signals, answering as the platform does. */
function recordingPublish() {
  const received: Array<{ name: string; signal: boolean }> = [];
  const publish: PublishFileBytes = async (file, signal) => {
    const bytes = await new Response(file.body).bytes();
    received.push({ name: file.name, signal: signal !== undefined });
    const doc: PublishedFile = {
      id: `file_${received.length}`,
      uri: `appfile://file_${received.length}`,
      name: file.name,
      mime: "application/octet-stream",
      size: bytes.byteLength,
      sha256: sha256(bytes),
    };
    return doc;
  };
  return { publish, received };
}

/** The sweep of `port`'s `outputs/` with the uploader `publish_file` would use. */
async function sweep(
  port: WorkspacePort,
  o: { maxFiles?: number; signal?: AbortSignal; publishedKeys?: Set<string> } = {},
) {
  const sink = recordingPublish();
  const publishedKeys = o.publishedKeys ?? new Set<string>();
  const publishedSourceHashes = new Map<string, string>();
  const warnings: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const deps: SweepOutputsDeps = {
    uploader: createPortFileUploader({
      port,
      publish: sink.publish,
      publishedKeys,
      publishedSourceHashes,
      maxFileBytes: 1024,
    }),
    publishedKeys,
    publishedSourceHashes,
    maxFileBytes: 1024,
    maxFiles: o.maxFiles ?? 200,
    emit: () => {},
    logWarn: (message, data) => void warnings.push({ message, data }),
  };
  const source = portOutputsSource(port, {
    maxFileBytes: 1024,
    ...(o.signal ? { signal: o.signal } : {}),
  });
  const result = await sweepOutputs(source, deps);
  return { result, received: sink.received, warnings };
}

function outputs(count: number): Record<string, string> {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`outputs/f${i}.txt`, `${i}`]));
}

describe("a listing cut before its end", () => {
  it("is truncated in the local port at the gateway's entry bound, and only past it", async () => {
    const max = WORKSPACE_GATEWAY_LIMITS.listMaxEntries;
    const dir = await mkdtemp(path.join(tmpdir(), "listing-bound-"));
    try {
      await mkdir(path.join(dir, "many"));
      await Promise.all(
        Array.from({ length: max }, (_, i) => writeFile(path.join(dir, "many", `${i}`), "")),
      );
      const port = localWorkspacePort(dir);
      const exact = await port.list("many");
      expect(exact.entries).toHaveLength(max);
      expect(exact.truncated).toBe(false);

      await writeFile(path.join(dir, "many", "one-more"), "");
      const over = await port.list("many");
      expect(over.entries).toHaveLength(max);
      expect(over.truncated).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("makes the sweep partial, and the summary says the listing was cut", async () => {
    const port = memoryWorkspace(outputs(5), { listMaxEntries: 3 });
    const { result, warnings } = await sweep(port);
    expect(result.truncated).toBe(true);
    expect(result.published).toHaveLength(3);
    expect(warnings).toContainEqual({
      message: "outputs sweep saw a listing cut before its end",
      data: { entries: 3 },
    });
    const summary = summarizeArtifacts(result);
    expect(summary.status).toBe("partial");
    expect(summary.failed[0]).toEqual({ name: "outputs/", code: "listing_truncated" });
  });

  it("leaves a complete listing's sweep complete", async () => {
    const port = memoryWorkspace(outputs(3), { listMaxEntries: 3 });
    const { result } = await sweep(port);
    expect(result.truncated).toBe(false);
    expect(summarizeArtifacts(result)).toEqual({ status: "complete", published: 3, failed: [] });
  });

  it("never answers 'not a regular file' for a file past the cut: publish_file says the listing was cut", async () => {
    const port = memoryWorkspace(
      { "a.txt": "a", "b.txt": "b", "c.txt": "c" },
      { listMaxEntries: 2 },
    );
    const { publish, received } = recordingPublish();
    const upload = createPortFileUploader({
      port,
      publish,
      publishedKeys: new Set(),
      publishedSourceHashes: new Map(),
      maxFileBytes: 1024,
    });
    const err = await upload("c.txt").catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("is not a regular file");
    expect((err as Error).message).toBe(
      'could not tell whether "c.txt" is a file: the listing of "." was cut after 2 entries',
    );
    expect(received).toEqual([]);
    // A file the cut listing did name is published.
    await expect(upload("a.txt")).resolves.toMatchObject({ name: "a.txt" });
  });

  it("says the same to api_call's file arguments", async () => {
    const port = memoryWorkspace(
      { "a.txt": "a", "b.txt": "b", "c.txt": "c" },
      { listMaxEntries: 2 },
    );
    const files = portFileReader(port);
    await expect(files.stat("c.txt")).rejects.toThrow('the listing of "." was cut after 2 entries');
    await expect(files.stat("a.txt")).resolves.toEqual({ size: 1 });
    // A complete listing without the file still reads as its absence.
    await expect(portFileReader(memoryWorkspace({ "a.txt": "a" })).stat("z.txt")).rejects.toThrow(
      'no file at "z.txt"',
    );
  });
});

describe("the sweep's cost and bounds", () => {
  it("lists outputs/ once and looks no file up again: each file is read to hash and to upload, nothing else", async () => {
    const port = memoryWorkspace(outputs(40));
    const { result } = await sweep(port);
    expect(result.published).toHaveLength(40);
    expect(port.calls.filter((c) => c.op === "list")).toEqual([
      { op: "list", path: "outputs", signal: false },
    ]);
    expect(port.calls.filter((c) => c.op === "stat")).toEqual([]);
    expect(port.calls.filter((c) => c.op === "read")).toHaveLength(80);
  });

  it("stops at the run's file cap before uploading the file past it, and counts what it left out", async () => {
    const port = memoryWorkspace(outputs(6));
    // The run already published one file through publish_file.
    const publishedKeys = new Set(["earlier:report.md"]);
    const { result, received, warnings } = await sweep(port, { maxFiles: 3, publishedKeys });
    expect(received).toHaveLength(2);
    expect(result.published).toHaveLength(2);
    const leftOut = result.skipped.filter((s) => s.reason === "file_limit");
    expect(leftOut).toHaveLength(4);
    expect(warnings).toContainEqual({
      message: "outputs sweep left files out at the run's file limit",
      data: { leftOut: 4, maxFiles: 3 },
    });
    const summary = summarizeArtifacts(result);
    expect(summary.status).toBe("partial");
    expect(summary.failed.filter((f) => f.code === "file_limit")).toHaveLength(4);
  });

  it("reads no file listed past the ones in flight when the cap is reached", async () => {
    const port = memoryWorkspace(outputs(8));
    const { received } = await sweep(port, { maxFiles: 1 });
    expect(received).toHaveLength(1);
    // Three uploads run at once: only the first three files may have been hashed.
    expect(
      port.reads.filter((p) => !["outputs/f0.txt", "outputs/f1.txt", "outputs/f2.txt"].includes(p)),
    ).toEqual([]);
  });

  it("gives every port call and every upload the signal it was given", async () => {
    const port = memoryWorkspace(outputs(5));
    const { received } = await sweep(port, { signal: new AbortController().signal });
    expect(port.calls.length).toBeGreaterThan(0);
    expect(port.calls.filter((c) => !c.signal)).toEqual([]);
    expect(received.filter((r) => !r.signal)).toEqual([]);
  });

  it("asks a port that can stat one path for that path alone, never listing its directory", async () => {
    const port = memoryWorkspace({ ...outputs(50), "outputs/report.csv": "a,b" }, { stat: true });
    const { publish } = recordingPublish();
    const upload = createPortFileUploader({
      port,
      publish,
      publishedKeys: new Set(),
      publishedSourceHashes: new Map(),
      maxFileBytes: 1024,
    });
    await upload("outputs/report.csv");
    await expect(upload("outputs")).rejects.toThrow("is not a regular file");
    await expect(upload("outputs/none.txt")).rejects.toThrow("is not a regular file");
    expect(port.calls.filter((c) => c.op === "list")).toEqual([]);
    expect(port.calls.filter((c) => c.op === "stat").map((c) => c.path)).toEqual([
      "outputs/report.csv",
      "outputs",
      "outputs/none.txt",
    ]);
  });

  it("stats one path of a local workspace: a file, a directory, nothing, and refuses a symlink", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "local-stat-"));
    try {
      await mkdir(path.join(dir, "outputs"));
      await writeFile(path.join(dir, "outputs", "a.txt"), "abc");
      await symlink(path.join(dir, "outputs", "a.txt"), path.join(dir, "link.txt"));
      const port = localWorkspacePort(dir);
      expect(await port.stat!("outputs/a.txt")).toEqual({
        path: "outputs/a.txt",
        type: "file",
        size: 3,
      });
      expect(await port.stat!("outputs")).toEqual({ path: "outputs", type: "dir", size: 0 });
      expect(await port.stat!("missing.txt")).toBeNull();
      expect(await port.stat!("outputs/a.txt/below")).toBeNull();
      await expect(port.stat!("link.txt")).rejects.toThrow(
        'workspace stat of "link.txt" failed: refused',
      );
      expect(await statWorkspaceFile(port, "./outputs/a.txt")).toMatchObject({ size: 3 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("hostile entries in a listing", () => {
  const long = `outputs/${"x".repeat(4096)}`;
  const hostile: Array<[string, WorkspaceEntry]> = [
    ["an absolute path", { path: "/etc/passwd", type: "file", size: 3 }],
    ["a '..' segment", { path: "outputs/../secret.txt", type: "file", size: 3 }],
    ["a NUL", { path: "outputs/a\u0000b.txt", type: "file", size: 3 }],
    ["a control character", { path: "outputs/a\u001bb.txt", type: "file", size: 3 }],
    ["a bidi override", { path: "outputs/a‮txt.exe", type: "file", size: 3 }],
    ["a backslash", { path: "outputs/a\\b.txt", type: "file", size: 3 }],
    ["a 4 KiB name", { path: long, type: "file", size: 3 }],
    [
      "a path over 1 KiB in short segments",
      {
        path: `outputs/${Array.from({ length: 5 }, () => "z".repeat(250)).join("/")}`,
        type: "file",
        size: 3,
      },
    ],
    ["a segment over 255 bytes", { path: `outputs/${"y".repeat(256)}`, type: "file", size: 3 }],
    ["a path outside the directory asked", { path: "elsewhere/x.txt", type: "file", size: 3 }],
    ["an empty segment", { path: "outputs//c.txt", type: "file", size: 3 }],
    ["a '.' segment", { path: "outputs/./d.txt", type: "file", size: 3 }],
    ["a negative size", { path: "outputs/neg.txt", type: "file", size: -1 }],
    ["a type that is neither", { path: "outputs/dev", type: "fifo" as "file", size: 0 }],
  ];
  const good: WorkspaceEntry = { path: "outputs/ok.txt", type: "file", size: 3 };

  for (const [what, entry] of hostile) {
    it(`refuses and counts an entry with ${what}`, () => {
      const admitted = admitListing({ entries: [good, entry], truncated: false }, "outputs");
      expect(admitted).toEqual({ entries: [good], refused: 1 });
    });
  }

  it("refuses and counts a duplicate, keeping the first", () => {
    const admitted = admitListing(
      { entries: [good, { ...good, size: 999 }], truncated: false },
      "outputs",
    );
    expect(admitted).toEqual({ entries: [good], refused: 1 });
  });

  it("never reads, uploads or reports a hostile entry from the sweep", async () => {
    const entries = [...hostile.map(([, e]) => e), good, { ...good }];
    const reads: string[] = [];
    const port: WorkspacePort = {
      list: async () => ({ entries, truncated: false }),
      read: async (p) => {
        reads.push(p);
        return new Blob(["abc"]).stream();
      },
      write: async () => ({ size: 0 }),
    };
    const { result, received, warnings } = await sweep(port);
    expect(reads).toEqual(["outputs/ok.txt", "outputs/ok.txt"]);
    expect(received.map((r) => r.name)).toEqual(["ok.txt"]);
    expect(result.refused).toBe(hostile.length + 1);
    expect(result.published.map((p) => p.name)).toEqual(["ok.txt"]);
    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([]);
    const summary = summarizeArtifacts(result);
    expect(summary).toEqual({
      status: "partial",
      published: 1,
      failed: [{ name: "outputs/", code: "unsafe_name" }],
    });
    expect(warnings).toEqual([
      {
        message: "outputs sweep refused listed entries with unsafe paths",
        data: { refused: hostile.length + 1 },
      },
    ]);
  });

  it("never takes a hostile parent-listing entry, or a stat naming another path, for the file asked", async () => {
    const lying = (entries: WorkspaceEntry[]): WorkspacePort => ({
      list: async () => ({ entries, truncated: false }),
      read: async () => new Blob([""]).stream(),
      write: async () => ({ size: 0 }),
    });
    expect(
      await statWorkspaceFile(lying([{ path: "x/../a.txt", type: "file", size: 99 }]), "a.txt"),
    ).toBeNull();
    expect(
      await statWorkspaceFile(lying([{ path: "a.txt", type: "file", size: -5 }]), "a.txt"),
    ).toBeNull();
    const otherPath: WorkspacePort = {
      ...lying([]),
      stat: async () => ({ path: "b.txt", type: "file", size: 1 }),
    };
    expect(await statWorkspaceFile(otherPath, "a.txt")).toBeNull();
  });
});

describe("summary row names", () => {
  it("names a file's row by its path under outputs/, never `outputs/`, even for a file or folder called `outputs`", async () => {
    // A file and a folder cannot share a path: one workspace each.
    const file = await sweep(memoryWorkspace({ "outputs/outputs": "a" }), { maxFiles: 0 });
    const folder = await sweep(
      memoryWorkspace({
        "outputs/outputs/inner.txt": "b",
        "outputs/nested/deeper/inner.txt": "c",
        "outputs/big.bin": new Uint8Array(2048),
      }),
      { maxFiles: 0 },
    );
    const hostile: WorkspacePort = {
      list: async () => ({
        entries: [
          { path: "outputs/outputs/", type: "file", size: 1 },
          { path: "outputs/", type: "file", size: 1 },
        ],
        truncated: true,
      }),
      read: async () => new Blob(["x"]).stream(),
      write: async () => ({ size: 0 }),
    };
    const whole = await sweep(hostile, { maxFiles: 0 });

    const fileRows = [
      ...summarizeArtifacts(file.result).failed,
      ...summarizeArtifacts(folder.result).failed,
    ];
    expect(fileRows).toEqual(
      expect.arrayContaining([
        { name: "outputs", code: "file_limit" },
        { name: "outputs/inner.txt", code: "file_limit" },
        { name: "nested/deeper/inner.txt", code: "file_limit" },
        { name: "big.bin", code: "file_too_large" },
      ]),
    );
    expect(fileRows.filter((row) => row.name === "outputs/")).toEqual([]);
    expect(summarizeArtifacts(whole.result).failed).toEqual([
      { name: "outputs/", code: "listing_truncated" },
      { name: "outputs/", code: "unsafe_name" },
    ]);
  });
});

describe("a listing that fails", () => {
  /** A port whose listings fail as the gateway port's do: an error naming the path. */
  function failingPort(o: { stat?: boolean } = {}): WorkspacePort {
    const fail = (path: string) =>
      Promise.reject(new Error(`workspace list of ${JSON.stringify(path)} failed: refused`));
    return {
      list: (path, lo) => (lo?.signal?.aborted ? Promise.reject(lo.signal.reason) : fail(path)),
      read: async () => new Blob([""]).stream(),
      write: async () => ({ size: 0 }),
      ...(o.stat ? { stat: (path: string) => fail(path) } : {}),
    };
  }

  it("gives one `listing_failed` row for outputs/, a partial run and nothing published", async () => {
    const { result, received, warnings } = await sweep(failingPort());
    expect(result).toEqual({
      published: [],
      skipped: [],
      failed: [],
      truncated: false,
      refused: 0,
      listingFailed: true,
    });
    expect(received).toEqual([]);
    expect(warnings).toEqual([
      {
        message: "outputs sweep could not list outputs/",
        data: { error: 'workspace list of "outputs" failed: refused' },
      },
    ]);
    expect(summarizeArtifacts(result)).toEqual({
      status: "partial",
      published: 0,
      failed: [{ name: "outputs/", code: "listing_failed" }],
    });
  });

  it("propagates an abort of the sweep's signal as the abort, not as a failed listing", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("cut", "TimeoutError"));
    const err = await sweep(failingPort(), { signal: controller.signal }).catch((e: unknown) => e);
    expect(err).toBe(controller.signal.reason);
  });

  it("names the path publish_file was given when the listing of its folder fails", async () => {
    const { publish } = recordingPublish();
    const upload = createPortFileUploader({
      port: failingPort(),
      publish,
      publishedKeys: new Set(),
      publishedSourceHashes: new Map(),
      maxFileBytes: 1024,
    });
    await expect(upload("reports/q1.csv")).rejects.toThrow(
      'could not look up "reports/q1.csv": workspace list of "reports" failed: refused',
    );
    // A port that can stat the path names it already: its error goes through as it is.
    await expect(
      portFileReader(failingPort({ stat: true })).stat("reports/q1.csv"),
    ).rejects.toThrow('workspace list of "reports/q1.csv" failed: refused');
  });

  it("propagates an abort of a file lookup as it is", async () => {
    const controller = new AbortController();
    controller.abort();
    const err = await statWorkspaceFile(failingPort(), "a/b.txt", controller.signal).catch(
      (e: unknown) => e,
    );
    expect(err).toBe(controller.signal.reason);
  });
});

describe("a local workspace answers as the gateway does", () => {
  async function local(build: (dir: string) => Promise<void>) {
    const dir = await mkdtemp(path.join(tmpdir(), "local-contract-"));
    await build(dir);
    return { dir, port: localWorkspacePort(dir) };
  }

  it("lists a file as its own entry, and what names nothing or lies below a file as empty", async () => {
    const { dir, port } = await local(async (d) => writeFile(path.join(d, "a.txt"), "abc"));
    try {
      expect(await port.list("a.txt")).toEqual({
        entries: [{ path: "a.txt", type: "file", size: 3 }],
        truncated: false,
      });
      expect(await port.list("missing")).toEqual({ entries: [], truncated: false });
      expect(await port.list("a.txt/below")).toEqual({ entries: [], truncated: false });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a symlink, a FIFO or a path outside the workspace, naming the path", async () => {
    const { dir, port } = await local(async (d) => {
      await mkdir(path.join(d, "real"));
      await symlink(path.join(d, "real"), path.join(d, "outputs"));
      expect(Bun.spawnSync(["mkfifo", path.join(d, "pipe")]).exitCode).toBe(0);
    });
    try {
      await expect(port.list("outputs")).rejects.toThrow(
        'workspace list of "outputs" failed: refused',
      );
      await expect(port.list("pipe")).rejects.toThrow(
        'workspace list of "pipe" failed: not_a_directory',
      );
      await expect(port.stat!("pipe")).rejects.toThrow(
        'workspace stat of "pipe" failed: not_a_directory',
      );
      const outside = `${"../".repeat(12)}etc/hosts`;
      await expect(port.stat!(outside)).rejects.toThrow(
        `workspace stat of ${JSON.stringify(outside)} failed: refused`,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports a symlinked outputs/ as a failed listing, not as an empty one", async () => {
    const { dir, port } = await local(async (d) => {
      await mkdir(path.join(d, "real"));
      await writeFile(path.join(d, "real", "a.txt"), "abc");
      await symlink(path.join(d, "real"), path.join(d, "outputs"));
    });
    try {
      const { result, received } = await sweep(port);
      expect(received).toEqual([]);
      expect(summarizeArtifacts(result).failed).toEqual([
        { name: "outputs/", code: "listing_failed" },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
