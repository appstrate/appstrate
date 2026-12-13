// SPDX-License-Identifier: Apache-2.0

/**
 * The engine confinement probe against a fake engine (its engine calls are a
 * parameter): the verdict comes from where the write landed, a probe that
 * cannot answer throws, and its holder and volume are removed in every case.
 * `docker-sandbox-backend.test.ts` covers what the backend does with the
 * verdict; the verdicts of real engines are measured outside the suite.
 */

import { describe, expect, it } from "bun:test";
import {
  probeArchiveConfinement,
  type ConfinementProbeEngine,
} from "../../../src/services/orchestrator/engine-confinement-probe.ts";

interface FakeOptions {
  /** Paths the write through the link adds outside the mount point. */
  escapes?: string[];
  /** The changes the holder shows before any archive. */
  baseline?: string[];
  /** Whether the engine refuses the write through the link. */
  refusesWrite?: boolean;
  /** The engine call that fails, and how. */
  failing?: keyof ConfinementProbeEngine;
  /** What the planted link reads back as. */
  linkTarget?: string | null;
}

function fakeEngine(options: FakeOptions = {}) {
  const calls: string[] = [];
  const archives: Uint8Array[] = [];
  let changes = [...(options.baseline ?? [])];
  const step = <T>(name: keyof ConfinementProbeEngine, answer: () => T): Promise<T> => {
    calls.push(name);
    if (options.failing === name) return Promise.reject(new Error(`engine: ${name} failed`));
    return Promise.resolve(answer());
  };
  const engine: ConfinementProbeEngine = {
    readVersion: () => step("readVersion", () => "29.6.2"),
    createVolume: () => step("createVolume", () => undefined),
    createHolder: () => step("createHolder", () => "holder-id"),
    putArchive: (_id, _path, archive) => {
      archives.push(archive);
      const write = archives.length === 2;
      if (write && options.refusesWrite) {
        calls.push("putArchive");
        return Promise.reject(new Error("openat: path escapes from parent"));
      }
      return step("putArchive", () => {
        changes = [...changes, "/workspace"];
        if (write) changes = [...changes, ...(options.escapes ?? [])];
      });
    },
    readLinkTarget: () =>
      step("readLinkTarget", () => (options.linkTarget === undefined ? "/" : options.linkTarget)),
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

  it("confines when the write changed nothing outside the mount point", async () => {
    const { engine, calls } = fakeEngine({ escapes: ["/workspace/appstrate-engine-probe.txt"] });
    expect(await probeArchiveConfinement(engine)).toEqual({ confines: true, escaped: [] });
    expect(cleanedUp(calls)).toBe(true);
  });

  it("confines when the engine refuses the write through the link", async () => {
    const { engine, calls } = fakeEngine({ refusesWrite: true });
    expect(await probeArchiveConfinement(engine)).toEqual({ confines: true, escaped: [] });
    expect(cleanedUp(calls)).toBe(true);
  });

  it("does not confine when the write changed a path outside the mount point", async () => {
    const { engine, calls } = fakeEngine({ escapes: ["/appstrate-engine-probe.txt"] });
    expect(await probeArchiveConfinement(engine)).toEqual({
      confines: false,
      escaped: ["/appstrate-engine-probe.txt"],
    });
    expect(cleanedUp(calls)).toBe(true);
  });

  it("judges only the changes the probe made", async () => {
    const { engine } = fakeEngine({ baseline: ["/etc", "/etc/hostname"] });
    expect(await probeArchiveConfinement(engine)).toEqual({ confines: true, escaped: [] });
  });

  it("throws when planting the link fails, and still removes what it made", async () => {
    const { engine, calls } = fakeEngine({ failing: "putArchive" });
    await expect(probeArchiveConfinement(engine)).rejects.toThrow("engine: putArchive failed");
    expect(cleanedUp(calls)).toBe(true);
  });

  it("throws when the planted link is not there, and still removes what it made", async () => {
    const { engine, calls } = fakeEngine({ linkTarget: null });
    await expect(probeArchiveConfinement(engine)).rejects.toThrow(/planted in its volume/);
    expect(calls.filter((call) => call === "putArchive")).toHaveLength(1);
    expect(cleanedUp(calls)).toBe(true);
  });

  it("throws when the changes cannot be read, and still removes what it made", async () => {
    const { engine, calls } = fakeEngine({ failing: "listChanges" });
    await expect(probeArchiveConfinement(engine)).rejects.toThrow("engine: listChanges failed");
    expect(cleanedUp(calls)).toBe(true);
  });

  it("removes the volume when the holder cannot be created", async () => {
    const { engine, calls } = fakeEngine({ failing: "createHolder" });
    await expect(probeArchiveConfinement(engine)).rejects.toThrow("engine: createHolder failed");
    expect(calls).not.toContain("removeContainer");
    expect(calls.at(-1)).toBe("removeVolume");
  });

  it("answers its verdict when a removal fails: the orphan sweep takes what is left", async () => {
    const { engine, calls } = fakeEngine({ failing: "removeContainer" });
    expect(await probeArchiveConfinement(engine)).toEqual({ confines: true, escaped: [] });
    expect(calls.at(-1)).toBe("removeVolume");
  });
});
