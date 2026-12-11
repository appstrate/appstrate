// SPDX-License-Identifier: Apache-2.0

/**
 * Pins the capabilities the firecracker module declares: one sandbox
 * backend, `firecracker`, and no other contribution — a capability flip
 * must show up as an explicit test change (the prompt and the run size
 * key off these declarations).
 */

import { describe, it, expect } from "bun:test";
import firecrackerModule from "../../index.ts";
import { vmSizing } from "../../vm-config.ts";
import { RemoteFirecrackerSandboxBackend } from "../../remote-sandbox-backend.ts";

const registration = () => firecrackerModule.sandboxBackends?.()?.firecracker;

describe("firecracker module contribution", () => {
  it("contributes exactly the single 'firecracker' sandbox backend and nothing else", () => {
    expect(Object.keys(firecrackerModule.sandboxBackends?.() ?? {})).toEqual(["firecracker"]);
    const contributions = Object.keys(firecrackerModule).filter(
      (key) => !["manifest", "init", "sandboxBackends"].includes(key),
    );
    expect(contributions).toEqual([]);
  });

  it("builds the remote sandbox backend", () => {
    expect(registration()?.create()).toBeInstanceOf(RemoteFirecrackerSandboxBackend);
  });

  it("declares the run size as the microVM's sizing, with a workspace bounded by the tmpfs root", () => {
    expect(registration()?.resources).toEqual({
      semantics: "sizing",
      maxCpu: 7,
      writableRootTmpfsPercent: 50,
    });
    expect(registration()?.appliesWorkspaceTmpfsCap).toBe(false);
  });

  it("keeps the declared CPU maximum at the VM cap alongside the sidecar", () => {
    const maxCpu = registration()?.resources?.maxCpu;
    if (maxCpu === undefined) throw new Error("missing Firecracker CPU maximum");
    expect(vmSizing({ memoryBytes: 1, nanoCpus: maxCpu * 1_000_000_000 }).vcpuCount).toBe(8);
  });

  it("keeps the declared writable-root tmpfs budget in sync with guest init", async () => {
    const guestInit = await Bun.file(new URL("../../guest/init.sh", import.meta.url)).text();
    const mountPercent = guestInit.match(
      /mount -t tmpfs -o [^\n]*size=(\d+)% tmpfs \/overlay/,
    )?.[1];
    if (mountPercent === undefined) {
      throw new Error("guest init no longer declares the /overlay tmpfs percentage");
    }
    expect(registration()?.resources?.writableRootTmpfsPercent).toBe(Number(mountPercent));
  });
});
