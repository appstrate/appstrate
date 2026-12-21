// SPDX-License-Identifier: Apache-2.0

/**
 * The run's files in a workspace reached through a port: placement of the
 * bundle's skills and integrations and of the input files, the `publish_file`
 * uploader, the end-of-run sweep of `outputs/` and its summary.
 */

import { describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { prepareBundleForPi } from "../src/bundle-extensions.ts";
import type { PublishedFile } from "../src/harness-tools.ts";
import {
  createPortFileUploader,
  inputFilePath,
  placeRunFiles,
  portOutputsSource,
  summarizeArtifacts,
  sweepOutputs,
  UploadError,
  type PublishFileBytes,
} from "../src/workspace-files.ts";
import { makeBundlePackage, makeTestBundle } from "./helpers.ts";
import { memoryWorkspace } from "./memory-workspace.ts";

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

function runBundle() {
  const root = makeBundlePackage("@acme/agent", "1.0.0", "agent", { "prompt.md": "root" });
  const skill = makeBundlePackage("@acme/writer", "1.0.0", "skill", {
    "SKILL.md": "---\nname: writer\ndescription: Writes.\n---\nBody",
    "refs/style.md": "style",
  });
  const integration = makeBundlePackage(
    "@acme/gmail",
    "1.0.0",
    "skill",
    { "INTEGRATION.md": "# Gmail", "server/index.js": "never placed" },
    { type: "integration" },
  );
  return makeTestBundle(root, [skill, integration]);
}

/** Every file under `dir`, relative and `/`-separated. */
async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    out.push(path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"));
  }
  return out.sort();
}

/** A publish sink recording what it received, answering as the platform does. */
function recordingPublish(): PublishFileBytes & {
  received: Array<{ name: string; bytes: Uint8Array }>;
} {
  const received: Array<{ name: string; bytes: Uint8Array }> = [];
  const publish = (async (file: {
    name: string;
    size: number;
    body: ReadableStream<Uint8Array>;
  }) => {
    const bytes = await new Response(file.body).bytes();
    received.push({ name: file.name, bytes });
    const doc: PublishedFile = {
      id: `file_${received.length}`,
      uri: `appfile://file_${received.length}`,
      name: file.name,
      mime: "application/octet-stream",
      size: bytes.byteLength,
      sha256: sha256(bytes),
    };
    return doc;
  }) as PublishFileBytes & { received: typeof received };
  publish.received = received;
  return publish;
}

describe("placeRunFiles", () => {
  it("places the bundle's skills where the local materialiser does, no integration, and the input files under files/", async () => {
    const bundle = runBundle();
    const port = memoryWorkspace();
    await placeRunFiles(port, {
      bundle,
      inputs: [{ workspaceName: "report.pdf", open: async () => new TextEncoder().encode("pdf") }],
    });

    const local = await mkdtemp(path.join(tmpdir(), "place-run-files-"));
    try {
      await prepareBundleForPi(bundle, { workspaceDir: local });
      const placed = [...port.files.keys()].sort();
      expect(placed.filter((p) => !p.startsWith("files/"))).toEqual(await filesUnder(local));
    } finally {
      await rm(local, { recursive: true, force: true });
    }
    expect(port.text(".pi/skills/@acme/writer/SKILL.md")).toContain("name: writer");
    expect(port.text(".pi/skills/@acme/writer/refs/style.md")).toBe("style");
    expect([...port.files.keys()].some((p) => p.startsWith(".pi/integrations/"))).toBe(false);
    expect(port.text("files/report.pdf")).toBe("pdf");
  });

  it("refuses an input file name that is not one path segment, before writing it", async () => {
    const port = memoryWorkspace();
    let opened = false;
    const open = async () => {
      opened = true;
      return new Uint8Array();
    };
    await expect(
      placeRunFiles(port, {
        bundle: makeTestBundle(makeBundlePackage("@acme/agent", "1.0.0", "agent")),
        inputs: [{ workspaceName: "../escape", open }],
      }),
    ).rejects.toThrow("Refusing unsafe file name");
    expect(opened).toBe(false);
    expect([...port.files.keys()]).toEqual([]);
  });

  it("places everything under the run's root when it has one, in the same layout", async () => {
    const port = memoryWorkspace();
    await placeRunFiles(port, {
      bundle: runBundle(),
      inputs: [{ workspaceName: "report.pdf", open: async () => new TextEncoder().encode("pdf") }],
      root: ".runs/run_a/",
    });
    expect([...port.files.keys()].sort()).toEqual([
      ".runs/run_a/.pi/skills/@acme/writer/SKILL.md",
      ".runs/run_a/.pi/skills/@acme/writer/refs/style.md",
      ".runs/run_a/files/report.pdf",
    ]);
    expect(inputFilePath("report.pdf", ".runs/run_a/")).toBe(".runs/run_a/files/report.pdf");
  });

  it("names an input file by one plain segment only", () => {
    expect(inputFilePath("a.txt")).toBe("files/a.txt");
    for (const bad of ["", ".", "..", "a/b", "a\\b", "/etc"]) expect(inputFilePath(bad)).toBeNull();
  });
});

describe("publish_file through a port", () => {
  const deps = (port: ReturnType<typeof memoryWorkspace>, publish = recordingPublish()) => ({
    port,
    publish,
    publishedKeys: new Set<string>(),
    publishedSourceHashes: new Map<string, string>(),
    maxFileBytes: 1024,
  });

  it("reads a present file through the port and records its identities", async () => {
    const port = memoryWorkspace({ "outputs/report.csv": "a,b\n1,2\n" });
    const d = deps(port);
    const doc = await createPortFileUploader(d)("./outputs/report.csv", "Report.csv");
    expect(doc.name).toBe("Report.csv");
    expect(new TextDecoder().decode(d.publish.received[0]!.bytes)).toBe("a,b\n1,2\n");
    expect(d.publishedSourceHashes.get("outputs/report.csv")).toBe(doc.sha256);
    expect(d.publishedKeys.has(`${doc.sha256}:Report.csv`)).toBe(true);
  });

  it("refuses an absent file without publishing anything", async () => {
    const port = memoryWorkspace();
    const d = deps(port);
    await expect(createPortFileUploader(d)("outputs/missing.txt")).rejects.toThrow(
      "is not a regular file",
    );
    expect(d.publish.received).toEqual([]);
  });

  it("refuses a file over the cap from its listed size, before reading it", async () => {
    const port = memoryWorkspace({ "big.bin": new Uint8Array(2048) });
    const err = await createPortFileUploader(deps(port))("big.bin").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect((err as UploadError).code).toBe("file_too_large");
    expect(port.reads).toEqual([]);
  });

  it("fails a file whose bytes run past the size it was listed with", async () => {
    const port = memoryWorkspace({ "grows.txt": "four" });
    const lying = {
      ...port,
      read: async () => new Blob([new Uint8Array(4096)]).stream(),
    };
    const publish = (async (file: { body: ReadableStream<Uint8Array> }) => {
      await new Response(file.body).bytes();
      throw new Error("unreachable");
    }) as PublishFileBytes;
    await expect(
      createPortFileUploader({ ...deps(port), port: lying, publish })("grows.txt"),
    ).rejects.toThrow("over the 4 bytes it announced");
  });
});

describe("sweepOutputs through a port", () => {
  it("publishes every visible file under outputs/, skipping hidden and oversized ones", async () => {
    const port = memoryWorkspace({
      "outputs/a.txt": "alpha",
      "outputs/deep/b.txt": "beta",
      "outputs/.env": "SECRET=1",
      "outputs/.git/config": "x",
      "outputs/huge.bin": new Uint8Array(64),
      "notes.txt": "outside outputs",
    });
    const publish = recordingPublish();
    const publishedKeys = new Set<string>();
    const publishedSourceHashes = new Map<string, string>();
    const uploader = createPortFileUploader({
      port,
      publish,
      publishedKeys,
      publishedSourceHashes,
      maxFileBytes: 32,
    });
    const emitted: unknown[] = [];
    const result = await sweepOutputs(portOutputsSource(port, { maxFileBytes: 32 }), {
      uploader,
      publishedKeys,
      publishedSourceHashes,
      maxFileBytes: 32,
      maxFiles: 200,
      emit: (e) => void emitted.push(e),
    });

    expect(result.published.map((p) => p.name).sort()).toEqual(["a.txt", "deep/b.txt"]);
    expect(result.skipped).toContainEqual({ name: ".env", reason: "hidden" });
    expect(result.skipped).toContainEqual({ name: ".git/config", reason: "hidden" });
    expect(result.skipped).toContainEqual({ name: "huge.bin", reason: "oversized" });
    expect(result.failed).toEqual([]);
    expect(port.reads).not.toContain("outputs/.env");
    expect(port.reads).not.toContain("outputs/huge.bin");
    expect(emitted).toHaveLength(2);
    expect(summarizeArtifacts(result)).toEqual({
      status: "partial",
      published: 2,
      failed: [{ name: "huge.bin", code: "file_too_large" }],
    });
  });

  it("does not publish again a file publish_file already published, unchanged", async () => {
    const port = memoryWorkspace({ "outputs/report.md": "# done", "outputs/other.md": "# more" });
    const publish = recordingPublish();
    const publishedKeys = new Set<string>();
    const publishedSourceHashes = new Map<string, string>();
    const uploader = createPortFileUploader({
      port,
      publish,
      publishedKeys,
      publishedSourceHashes,
      maxFileBytes: 1024,
    });
    // Published explicitly under another display name.
    await uploader("outputs/report.md", "Final report.md");

    const result = await sweepOutputs(portOutputsSource(port, { maxFileBytes: 1024 }), {
      uploader,
      publishedKeys,
      publishedSourceHashes,
      maxFileBytes: 1024,
      maxFiles: 200,
      emit: () => {},
    });
    expect(result.skipped).toContainEqual({ name: "report.md", reason: "already_published" });
    expect(result.published.map((p) => p.name)).toEqual(["other.md"]);
    expect(publish.received.map((r) => r.name)).toEqual(["Final report.md", "other.md"]);
  });

  it("does not publish again what a run sharing the workspace published, unless its bytes changed, nor count it", async () => {
    const port = memoryWorkspace({
      "outputs/kept.md": "kept",
      "outputs/edited.md": "v1",
      "outputs/mine.md": "mine",
    });
    const publish = recordingPublish();
    const sharers = { keys: new Set<string>(), sources: new Map<string, string>() };
    const sharer = createPortFileUploader({
      port,
      publish,
      publishedKeys: sharers.keys,
      publishedSourceHashes: sharers.sources,
      maxFileBytes: 1024,
    });
    await sharer("outputs/kept.md", "Renamed.md");
    await sharer("outputs/edited.md");
    await port.write("outputs/edited.md", new TextEncoder().encode("v2"));

    const publishedKeys = new Set<string>();
    const publishedSourceHashes = new Map<string, string>();
    const result = await sweepOutputs(portOutputsSource(port, { maxFileBytes: 1024 }), {
      uploader: createPortFileUploader({
        port,
        publish,
        publishedKeys,
        publishedSourceHashes,
        maxFileBytes: 1024,
      }),
      publishedKeys,
      publishedSourceHashes,
      sharers,
      maxFileBytes: 1024,
      maxFiles: 2,
      emit: () => {},
    });
    expect(result.published.map((p) => p.name).sort()).toEqual(["edited.md", "mine.md"]);
    expect(result.skipped).toEqual([{ name: "kept.md", reason: "already_published" }]);
  });

  it("publishes a file again once its bytes changed after publish_file", async () => {
    const port = memoryWorkspace({ "outputs/log.txt": "v1" });
    const publish = recordingPublish();
    const publishedKeys = new Set<string>();
    const publishedSourceHashes = new Map<string, string>();
    const uploader = createPortFileUploader({
      port,
      publish,
      publishedKeys,
      publishedSourceHashes,
      maxFileBytes: 1024,
    });
    await uploader("outputs/log.txt");
    await port.write("outputs/log.txt", new TextEncoder().encode("v2"));
    const result = await sweepOutputs(portOutputsSource(port, { maxFileBytes: 1024 }), {
      uploader,
      publishedKeys,
      publishedSourceHashes,
      maxFileBytes: 1024,
      maxFiles: 200,
      emit: () => {},
    });
    expect(result.published.map((p) => p.name)).toEqual(["log.txt"]);
  });

  it("reports a workspace with no outputs/ as an empty, complete sweep", async () => {
    const port = memoryWorkspace({ "notes.txt": "x" });
    const result = await sweepOutputs(portOutputsSource(port, { maxFileBytes: 10 }), {
      uploader: async () => {
        throw new Error("not called");
      },
      publishedKeys: new Set(),
      publishedSourceHashes: new Map(),
      maxFileBytes: 10,
      maxFiles: 200,
      emit: () => {},
    });
    expect(result).toEqual({
      published: [],
      skipped: [],
      failed: [],
      truncated: false,
      refused: 0,
    });
    expect(summarizeArtifacts(result).status).toBe("complete");
  });

  it("collects an upload failure with its code, without failing the sweep", async () => {
    const port = memoryWorkspace({ "outputs/a.txt": "alpha" });
    const result = await sweepOutputs(portOutputsSource(port, { maxFileBytes: 10 }), {
      uploader: async () => {
        throw new UploadError("quota_exceeded", "org storage quota");
      },
      publishedKeys: new Set(),
      publishedSourceHashes: new Map(),
      maxFileBytes: 10,
      maxFiles: 200,
      emit: () => {},
    });
    expect(result.failed).toEqual([
      { name: "a.txt", code: "quota_exceeded", message: "org storage quota" },
    ]);
  });
});
