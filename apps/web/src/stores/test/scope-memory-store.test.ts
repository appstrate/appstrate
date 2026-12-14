// SPDX-License-Identifier: Apache-2.0

/**
 * What the app remembers about where the reader works. The remembered Studio scope and last single
 * space outlive the session in `localStorage`, filed per account and organization: the next
 * account on the browser inherits none of them. Each case starts from an empty storage and store.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { installSpaStorage } from "../../test/fake-storage.ts";

const storage = installSpaStorage();

const { LOCAL_STORAGE_KEYS, storageKey } = await import("@appstrate/ui/local-storage");
const {
  forgetScopeMemory,
  lastScopeOf,
  lastSpaceOf,
  rememberOrg,
  rememberStudioScope,
  rememberWorkAddress,
  rememberedScopeKey,
  scopeMemoryStore,
} = await import("../scope-memory-store.ts");

type Entry = Parameters<typeof storageKey>[0];

const persisted = (entry: Entry) =>
  JSON.parse(storage.getItem(storageKey(entry)) ?? "{}") as Record<string, string>;

/** What another tab of the same browser writes: the shared storage, never this tab's copy. */
const writtenByAnotherTab = (entry: Entry, value: Record<string, string>) =>
  storage.setItem(storageKey(entry), JSON.stringify(value));

const KEY = rememberedScopeKey("usr_a", "org_1");

beforeEach(() => {
  storage.clear();
  scopeMemoryStore.setState({ lastOrgId: null, lastScope: {}, lastSpace: {}, workReturn: {} });
});

describe("the remembered scope", () => {
  it("files a single space as both the Studio scope and the last space, per account and organization", () => {
    rememberStudioScope("usr_a", "org_1", "spc_1");
    expect(persisted(LOCAL_STORAGE_KEYS.lastScope)[KEY]).toBe("spc_1");
    expect(persisted(LOCAL_STORAGE_KEYS.lastSpace)[KEY]).toBe("spc_1");
    const state = scopeMemoryStore.getState();
    expect(lastScopeOf(state, "usr_a", "org_1")).toBe("spc_1");
    expect(lastSpaceOf(state, "usr_a", "org_1")).toBe("spc_1");
  });

  it("keeps the last single space when the Studio widens to « Tous les espaces »", () => {
    rememberStudioScope("usr_a", "org_1", "spc_1");
    rememberStudioScope("usr_a", "org_1", "all");
    const state = scopeMemoryStore.getState();
    expect(lastScopeOf(state, "usr_a", "org_1")).toBe("all");
    expect(lastSpaceOf(state, "usr_a", "org_1")).toBe("spc_1");
  });

  it("leaves another account, or another organization, nothing remembered", () => {
    rememberStudioScope("usr_a", "org_1", "spc_1");
    const state = scopeMemoryStore.getState();
    expect(rememberedScopeKey("usr_b", "org_1")).not.toBe(KEY);
    expect(lastScopeOf(state, "usr_b", "org_1")).toBeNull();
    expect(lastSpaceOf(state, "usr_b", "org_1")).toBeNull();
    expect(lastScopeOf(state, "usr_a", "org_2")).toBeNull();
  });

  it("writes the scope over another tab's, which this tab's copy does not know of", () => {
    rememberStudioScope("usr_a", "org_1", "spc_1");
    writtenByAnotherTab(LOCAL_STORAGE_KEYS.lastScope, { [KEY]: "spc_2", other: "all" });
    // This tab's copy still says `spc_1`: the storage, not the copy, decides.
    rememberStudioScope("usr_a", "org_1", "spc_1");
    expect(persisted(LOCAL_STORAGE_KEYS.lastScope)).toEqual({ [KEY]: "spc_1", other: "all" });
    expect(scopeMemoryStore.getState().lastScope).toEqual({ [KEY]: "spc_1", other: "all" });
  });

  it("brings this tab's copy to the storage when another tab already filed the same scope", () => {
    writtenByAnotherTab(LOCAL_STORAGE_KEYS.lastScope, { [KEY]: "spc_3" });
    rememberStudioScope("usr_a", "org_1", "spc_3");
    expect(lastScopeOf(scopeMemoryStore.getState(), "usr_a", "org_1")).toBe("spc_3");
  });

  it("reads a malformed stored value as nothing remembered", () => {
    scopeMemoryStore.setState({ lastScope: { [KEY]: "bogus" }, lastSpace: { [KEY]: "all" } });
    const state = scopeMemoryStore.getState();
    expect(lastScopeOf(state, "usr_a", "org_1")).toBeNull();
    expect(lastSpaceOf(state, "usr_a", "org_1")).toBeNull();
  });
});

describe("the last organization", () => {
  it("is persisted and kept in this tab", () => {
    rememberOrg("org_1");
    expect(storage.getItem(storageKey(LOCAL_STORAGE_KEYS.lastOrg))).toBe("org_1");
    expect(scopeMemoryStore.getState().lastOrgId).toBe("org_1");
  });

  it("is written over another tab's even when this tab's copy already says it", () => {
    rememberOrg("org_1");
    storage.setItem(storageKey(LOCAL_STORAGE_KEYS.lastOrg), "org_2");
    rememberOrg("org_1");
    expect(storage.getItem(storageKey(LOCAL_STORAGE_KEYS.lastOrg))).toBe("org_1");
  });
});

describe("the Work address left", () => {
  it("is kept per organization, in this tab only", () => {
    rememberWorkAddress("org_1", "/o/acme/s/all/runs");
    rememberWorkAddress("org_2", "/o/beta/s/spc_9/agents");
    expect(scopeMemoryStore.getState().workReturn).toEqual({
      org_1: "/o/acme/s/all/runs",
      org_2: "/o/beta/s/spc_9/agents",
    });
    expect(storage.length).toBe(0);
  });
});

describe("the session's teardown", () => {
  it("forgets the last organization and the Work addresses, keeping the maps filed per account", () => {
    rememberOrg("org_1");
    rememberStudioScope("usr_a", "org_1", "spc_1");
    rememberWorkAddress("org_1", "/o/acme/s/spc_1/runs");
    forgetScopeMemory();
    const state = scopeMemoryStore.getState();
    expect(state.lastOrgId).toBeNull();
    expect(storage.getItem(storageKey(LOCAL_STORAGE_KEYS.lastOrg))).toBeNull();
    expect(state.workReturn).toEqual({});
    expect(lastScopeOf(state, "usr_a", "org_1")).toBe("spc_1");
  });
});
