// SPDX-License-Identifier: Apache-2.0

/**
 * Which sandbox backend an instance has, and the refusal when it has none.
 * The configured id comes from `SANDBOX_ADAPTER`; nothing here talks to an engine
 * (selecting a backend builds it, and building one makes no engine call).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { _resetCacheForTesting } from "@appstrate/env";
import type { SandboxBackend } from "@appstrate/core/platform-types";
import { ApiError } from "../../../src/lib/errors.ts";
import { DockerSandboxBackend } from "../../../src/services/orchestrator/docker-sandbox-backend.ts";
import {
  _resetSandboxBackendRegistryForTesting,
  _setSandboxBackendForTesting,
  assertSandboxAdapterRegistered,
  assertSandboxBackend,
  getSandboxBackend,
  registerSandboxBackend,
  sandboxBackendAppliesWorkspaceTmpfsCap,
  sandboxBackendResources,
  selectSandboxBackend,
} from "../../../src/services/orchestrator/sandbox-backends.ts";

let savedAdapter: string | undefined;

function configure(adapter: string | undefined): void {
  if (adapter === undefined) delete process.env.SANDBOX_ADAPTER;
  else process.env.SANDBOX_ADAPTER = adapter;
  _resetCacheForTesting();
  _setSandboxBackendForTesting(undefined);
}

function stubBackend(): SandboxBackend {
  return {
    initialize: async () => {},
    shutdown: async () => {},
    cleanupOrphans: async () => ({ sandboxes: 0, workspaces: 0 }),
    ensureImages: async () => {},
    startSandbox: async (spec) => ({ id: spec.id, controlUrl: "http://127.0.0.1:1" }),
    stopSandbox: async () => {},
    listSandboxes: async () => [],
  };
}

beforeEach(() => {
  savedAdapter = process.env.SANDBOX_ADAPTER;
});

afterEach(() => {
  configure(savedAdapter);
  _resetSandboxBackendRegistryForTesting();
});

describe("sandbox backend selection", () => {
  it("SANDBOX_ADAPTER=docker selects the Docker backend, with its declared semantics", () => {
    configure("docker");
    expect(getSandboxBackend()).toBeInstanceOf(DockerSandboxBackend);
    expect(getSandboxBackend()).toBe(getSandboxBackend());
    expect(sandboxBackendResources()).toEqual({ semantics: "limits" });
    expect(sandboxBackendAppliesWorkspaceTmpfsCap()).toBe(true);
    expect(() => assertSandboxBackend()).not.toThrow();
  });

  for (const [label, value] of [
    ["absent", undefined],
    ["empty", ""],
  ] as const) {
    it(`${label}, the instance has no sandbox backend, fail-closed`, () => {
      configure(value);
      expect(() => assertSandboxAdapterRegistered()).not.toThrow();
      expect(getSandboxBackend()).toBeNull();
      expect(sandboxBackendResources()).toBeUndefined();
      expect(sandboxBackendAppliesWorkspaceTmpfsCap()).toBe(false);
    });
  }

  it("an id no backend registers is fatal, naming the registered ids", () => {
    configure("no-such-backend");
    expect(selectSandboxBackend("no-such-backend")).toBeNull();
    const fatal =
      /Unknown SANDBOX_ADAPTER "no-such-backend": registered sandbox backends are docker\./;
    expect(() => assertSandboxAdapterRegistered()).toThrow(fatal);
    expect(() => getSandboxBackend()).toThrow(fatal);
    expect(() => sandboxBackendResources()).toThrow(fatal);
  });

  it("the retired RUN_ADAPTER configures nothing", () => {
    const saved = process.env.RUN_ADAPTER;
    try {
      process.env.RUN_ADAPTER = "docker";
      configure(undefined);
      expect(getSandboxBackend()).toBeNull();
      expect(sandboxBackendResources()).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.RUN_ADAPTER;
      else process.env.RUN_ADAPTER = saved;
    }
  });

  it("a module's backend is selected under its id", () => {
    const backend = stubBackend();
    registerSandboxBackend(
      "vm",
      { resources: { semantics: "sizing", maxCpu: 8 }, create: () => backend },
      "vm-module",
    );
    configure("vm");
    expect(getSandboxBackend()).toBe(backend);
    expect(sandboxBackendResources()).toEqual({ semantics: "sizing", maxCpu: 8 });
    expect(sandboxBackendAppliesWorkspaceTmpfsCap()).toBe(false);
  });

  it("refuses a second backend under an id already registered, naming both owners", () => {
    expect(() => registerSandboxBackend("docker", { create: stubBackend }, "some-module")).toThrow(
      /"core" and "some-module" both declared sandbox backend "docker"/,
    );
  });

  for (const resources of [
    { semantics: "none" },
    { semantics: "sizing", maxCpu: 0 },
    { semantics: "sizing", maxCpu: 1.5 },
    { semantics: "limits", writableRootTmpfsPercent: 101 },
  ]) {
    it(`refuses the declared resources ${JSON.stringify(resources)}`, () => {
      expect(() =>
        registerSandboxBackend(
          "vm",
          { resources: resources as never, create: stubBackend },
          "vm-module",
        ),
      ).toThrow(/Invalid resources for sandbox backend "vm" from "vm-module"/);
    });
  }
});

describe("assertSandboxBackend", () => {
  it("refuses with sandbox_backend_missing, naming SANDBOX_ADAPTER", () => {
    configure(undefined);
    let caught: unknown;
    try {
      assertSandboxBackend();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    const error = caught as ApiError;
    expect(error.code).toBe("sandbox_backend_missing");
    expect(error.status).toBe(409);
    expect(error.message).toContain("SANDBOX_ADAPTER");
  });
});
