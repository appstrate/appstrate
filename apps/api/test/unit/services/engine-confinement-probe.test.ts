// SPDX-License-Identifier: Apache-2.0

/**
 * The engine confinement probe against a fake engine (its engine calls are a
 * parameter): "confines" only on positive evidence (the write succeeded, its
 * file is at the volume's root, nothing changed outside the mount point), an
 * escape on a change outside it, "unproven" for anything else, a probe that
 * cannot run throws naming the engine check, and its holder and volume are
 * removed in every case. `docker-sandbox-backend.test.ts` covers what the
 * backend does with the outcome; real engines are measured outside the suite.
 */

import { describe, expect, it } from "bun:test";
import type { ArchivePathStat } from "@appstrate/core/ustar";
import {
  probeArchiveConfinement,
  type ConfinementProbeEngine,
} from "../../../src/services/orchestrator/engine-confinement-probe.ts";

/** What the fake engine does with the write through the link. */
type Write =
  /** Resolves the link against the volume: the file lands at its root. */
  | "confined"
  /** Follows the link out of the volume. */
  | "escapes"
  /** Answers an error and writes nothing (29.7.0, or a full disk). */
  | "refused"
  /** Answers success and writes nothing anywhere. */
  | "lost"
  /** Answers success and writes the file at the volume's root, with other bytes. */
  | "truncated";

interface FakeOptions {
  write?: Write;
  /** The changes the holder shows before any archive. */
  baseline?: string[];
  /** The engine call that fails, and how. */
  failing?: keyof ConfinementProbeEngine;
  /** What the planted link reads back as. */
  link?: ArchivePathStat | null;
}

const stat = (
  kind: ArchivePathStat["kind"],
  extra: Partial<ArchivePathStat> = {},
): ArchivePathStat => ({
  name: "x",
  size: 0,
  mode: 0,
  linkTarget: "",
  kind,
  ...extra,
});

function fakeEngine(options: FakeOptions = {}) {
  const write = options.write ?? "confined";
  const calls: string[] = [];
  const archives: Uint8Array[] = [];
  const files = new Map<string, ArchivePathStat>();
  let changes = [...(options.baseline ?? [])];
  const step = <T>(name: keyof ConfinementProbeEngine, answer: () => T): Promise<T> => {
    calls.push(name);
    if (options.failing === name) return Promise.reject(new Error(`engine: ${name} failed`));
    return Promise.resolve(answer());
  };
  const engine: ConfinementProbeEngine = {
    readVersion: () => step("readVersion", () => "29.10.2"),
    createVolume: () => step("createVolume", () => undefined),
    createHolder: () => step("createHolder", () => "holder-id"),
    putArchive: (_id, _path, archive) => {
      archives.push(archive);
      if (archives.length === 1) {
        return step("putArchive", () => {
          changes = [...changes, "/workspace"];
          files.set("/workspace/appstrate-engine-probe", stat("symlink", { linkTarget: "/" }));
        });
      }
      calls.push("putArchive");
      if (write === "refused") {
        return Promise.reject(new Error("openat: path escapes from parent"));
      }
      if (write === "escapes") changes = [...changes, "/appstrate-engine-probe.txt"];
      if (write === "confined" || write === "truncated") {
        files.set(
          "/workspace/appstrate-engine-probe.txt",
          stat("file", { size: write === "confined" ? 6 : 2 }),
        );
      }
      return Promise.resolve();
    },
    statPath: (_id, path) =>
      step("statPath", () =>
        path.endsWith("/appstrate-engine-probe") && options.link !== undefined
          ? options.link
          : (files.get(path) ?? null),
      ),
    listChanges: () => step("listChanges", () => changes),
    removeContainer: () => step("removeContainer", () => undefined),
    removeVolume: () => step("removeVolume", () => undefined),
  };
  return { engine, calls, archives };
}

/** Typeflag, name and link target of the first entry of an archive. */
function firstEntry(archive: Uint8Array) {
  const text = (from: number, length: number) =>
    new TextDecoder().decode(archive.subarray(from, from + length)).replace(/\0.*$/s, "");
  return { name: text(0, 100), typeflag: text(156, 1), linkTarget: text(157, 100) };
}

const cleanedUp = (calls: string[]) =>
  calls.includes("removeContainer") && calls.at(-1) === "removeVolume";

describe("probeArchiveConfinement", () => {
  it("plants a link to / through the archive API, then writes a file through it", async () => {
    const { engine, archives } = fakeEngine();
    await probeArchiveConfinement(engine);

    expect(archives).toHaveLength(2);
    const link = firstEntry(archives[0]!);
    const file = firstEntry(archives[1]!);
    expect(link).toMatchObject({ typeflag: "2", linkTarget: "/" });
    expect(file).toMatchObject({ typeflag: "0", name: `${link.name}/appstrate-engine-probe.txt` });
  });

  it("confines when the write succeeded, its file is at the volume's root, and nothing escaped", async () => {
    const { engine, calls } = fakeEngine({ write: "confined" });
    expect(await probeArchiveConfinement(engine)).toEqual({ verdict: "confines" });
    // The read-back: the link, then the file where a confining engine puts it.
    expect(calls.filter((call) => call === "statPath")).toHaveLength(2);
    expect(cleanedUp(calls)).toBe(true);
  });

  it("escapes when the write changed a path outside the mount point", async () => {
    const { engine, calls } = fakeEngine({ write: "escapes" });
    expect(await probeArchiveConfinement(engine)).toEqual({
      verdict: "escapes",
      escaped: ["/appstrate-engine-probe.txt"],
    });
    expect(cleanedUp(calls)).toBe(true);
  });

  it("proves nothing when the engine refuses the write through the link", async () => {
    const { engine, calls } = fakeEngine({ write: "refused" });
    expect(await probeArchiveConfinement(engine)).toEqual({
      verdict: "unproven",
      reason: "the engine answered: openat: path escapes from parent",
    });
    expect(cleanedUp(calls)).toBe(true);
  });

  it("proves nothing when the write through the link fails in transport or times out", async () => {
    const { engine } = fakeEngine({ write: "confined" });
    let puts = 0;
    const put = engine.putArchive;
    engine.putArchive = (id, path, archive) =>
      ++puts === 2 ? Promise.reject(new Error("The operation timed out.")) : put(id, path, archive);
    expect(await probeArchiveConfinement(engine)).toEqual({
      verdict: "unproven",
      reason: "the engine answered: The operation timed out.",
    });
  });

  it("proves nothing when the write succeeded but its file is nowhere in the volume", async () => {
    const { engine } = fakeEngine({ write: "lost" });
    expect(await probeArchiveConfinement(engine)).toEqual({
      verdict: "unproven",
      reason: "its file is not at /workspace/appstrate-engine-probe.txt",
    });
  });

  it("proves nothing when the file at the volume's root is not the bytes written", async () => {
    const { engine } = fakeEngine({ write: "truncated" });
    expect(await probeArchiveConfinement(engine)).toEqual({
      verdict: "unproven",
      reason: "/workspace/appstrate-engine-probe.txt is a file of 2 bytes",
    });
  });

  it("judges only the changes the probe made", async () => {
    const { engine } = fakeEngine({ baseline: ["/etc", "/etc/hostname"] });
    expect(await probeArchiveConfinement(engine)).toEqual({ verdict: "confines" });
  });

  it("throws, naming the engine check, when planting the link fails, and still removes what it made", async () => {
    const { engine, calls } = fakeEngine({ failing: "putArchive" });
    await expect(probeArchiveConfinement(engine)).rejects.toThrow(
      "The Docker sandbox backend's engine check could not run: engine: putArchive failed",
    );
    expect(cleanedUp(calls)).toBe(true);
  });

  it("throws when the planted link is not there, and still removes what it made", async () => {
    const { engine, calls } = fakeEngine({ link: null });
    await expect(probeArchiveConfinement(engine)).rejects.toThrow(
      /engine check could not run: the link planted in the probe's volume reads nothing/,
    );
    expect(calls.filter((call) => call === "putArchive")).toHaveLength(1);
    expect(cleanedUp(calls)).toBe(true);
  });

  it("throws when the link reads back as another entry", async () => {
    const { engine } = fakeEngine({ link: stat("directory") });
    await expect(probeArchiveConfinement(engine)).rejects.toThrow(/reads a directory to ""/);
  });

  it("throws when the changes cannot be read, and still removes what it made", async () => {
    const { engine, calls } = fakeEngine({ failing: "listChanges" });
    await expect(probeArchiveConfinement(engine)).rejects.toThrow(
      "The Docker sandbox backend's engine check could not run: engine: listChanges failed",
    );
    expect(cleanedUp(calls)).toBe(true);
  });

  it("removes the volume when the holder cannot be created", async () => {
    const { engine, calls } = fakeEngine({ failing: "createHolder" });
    await expect(probeArchiveConfinement(engine)).rejects.toThrow(/engine: createHolder failed/);
    expect(calls).not.toContain("removeContainer");
    expect(calls.at(-1)).toBe("removeVolume");
  });

  it("answers its outcome when a removal fails: the orphan sweep takes what is left", async () => {
    const { engine, calls } = fakeEngine({ failing: "removeContainer" });
    expect(await probeArchiveConfinement(engine)).toEqual({ verdict: "confines" });
    expect(calls.at(-1)).toBe("removeVolume");
  });
});
