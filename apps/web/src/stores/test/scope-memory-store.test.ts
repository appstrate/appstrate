// SPDX-License-Identifier: Apache-2.0

/**
 * The remembered Studio scope and last single space outlive the session in `localStorage`, filed
 * per account and organization: the next account on the browser inherits none of them.
 */

import { describe, expect, it } from "bun:test";
import { installSpaStorage } from "../../test/fake-storage.ts";

const storage = installSpaStorage();

const { LOCAL_STORAGE_KEYS, storageKey } = await import("@appstrate/ui/local-storage");
const { lastScopeOf, lastSpaceOf, rememberStudioScope, rememberedScopeKey, scopeMemoryStore } =
  await import("../scope-memory-store.ts");

const persisted = (entry: Parameters<typeof storageKey>[0]) =>
  JSON.parse(storage.getItem(storageKey(entry)) ?? "{}") as Record<string, string>;

describe("the remembered scope", () => {
  it("files a single space as both the Studio scope and the last space, per account and organization", () => {
    rememberStudioScope("usr_a", "org_1", "spc_1");
    const key = rememberedScopeKey("usr_a", "org_1");
    expect(persisted(LOCAL_STORAGE_KEYS.lastScope)[key]).toBe("spc_1");
    expect(persisted(LOCAL_STORAGE_KEYS.lastSpace)[key]).toBe("spc_1");
    const state = scopeMemoryStore.getState();
    expect(lastScopeOf(state, "usr_a", "org_1")).toBe("spc_1");
    expect(lastSpaceOf(state, "usr_a", "org_1")).toBe("spc_1");
  });

  it("keeps the last single space when the Studio widens to « Tous les espaces »", () => {
    rememberStudioScope("usr_a", "org_1", "all");
    const state = scopeMemoryStore.getState();
    expect(lastScopeOf(state, "usr_a", "org_1")).toBe("all");
    expect(lastSpaceOf(state, "usr_a", "org_1")).toBe("spc_1");
  });

  it("leaves another account, or another organization, nothing remembered", () => {
    const state = scopeMemoryStore.getState();
    expect(rememberedScopeKey("usr_b", "org_1")).not.toBe(rememberedScopeKey("usr_a", "org_1"));
    expect(lastScopeOf(state, "usr_b", "org_1")).toBeNull();
    expect(lastSpaceOf(state, "usr_b", "org_1")).toBeNull();
    expect(lastScopeOf(state, "usr_a", "org_2")).toBeNull();
  });
});
