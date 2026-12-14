// SPDX-License-Identifier: Apache-2.0

/**
 * What ends with a session: the signed-in user, every cached answer, the organization the next
 * requests would carry, the organization the cache answers for, and the pairings in flight with
 * their commands. What does not: the scope and space each account last chose, which
 * are keyed by user and only ever a candidate.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage();

const { clearSession } = await import("../clear-session.ts");
const { queryClient } = await import("../query-client.ts");
const { learnOrgSlugs, orgSlugStore } = await import("../request-scope.ts");
const { authStore } = await import("../../stores/auth-store.ts");
const { cacheOrgStore } = await import("../cache-org.ts");
const { scopeMemoryStore, rememberOrg, rememberStudioScope, rememberWorkAddress } =
  await import("../../stores/scope-memory-store.ts");
const { pairingStore, addPendingPairing, readPersistedPairings, resumablePairing } =
  await import("../../stores/pairing-store.ts");

describe("clearSession", () => {
  const before = {
    auth: authStore.getState(),
    memory: scopeMemoryStore.getState(),
  };
  afterAll(() => {
    authStore.setState(before.auth);
    scopeMemoryStore.setState(before.memory);
    queryClient.clear();
  });

  it("empties the query cache and the scope, and keeps the remembered scopes", () => {
    authStore.setState({
      user: { id: "usr_a", email: "a@test.com", emailVerified: true },
      profile: { id: "usr_a", displayName: "A", language: "fr", canCreateOrg: true },
      loading: false,
    });
    rememberOrg("org_a");
    learnOrgSlugs([{ id: "org_a", slug: "acme" }]);
    rememberStudioScope("usr_a", "org_a", "spc_studio");
    cacheOrgStore.setState({ orgId: "org_a" });
    rememberWorkAddress("org_a", "/o/acme/s/spc_studio/agents");
    const { lastScope, lastSpace } = scopeMemoryStore.getState();
    expect(lastScope["usr_a:org_a"]).toBe("spc_studio");
    // The previous account's space listing: the answer a next account must
    // never have its space resolved from.
    queryClient.setQueryData(["get", "/api/spaces"], { data: [{ id: "spc_studio" }] });
    queryClient.setQueryData(["orgs"], [{ id: "org_a" }]);

    clearSession();

    expect(queryClient.getQueryCache().getAll()).toEqual([]);
    expect(authStore.getState().user).toBeNull();
    expect(authStore.getState().profile).toBeNull();
    const after = scopeMemoryStore.getState();
    expect(after.lastOrgId).toBeNull();
    expect(after.workReturn).toEqual({});
    expect(after.lastScope).toEqual(lastScope);
    expect(after.lastSpace).toEqual(lastSpace);
    // The previous account's organizations no longer resolve from an address.
    expect(orgSlugStore.getState().ids).toEqual({});
    // The emptied cache answers for no organization: the next one adopts it, nothing to wipe.
    expect(cacheOrgStore.getState().orgId).toBeNull();
  });

  it("forgets a pairing in flight, so the next session is never handed its command", () => {
    const pairing = {
      id: "pair_1",
      providerId: "codex",
      target: { ownerType: "org" },
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      orgId: "org_a",
    } as const;
    addPendingPairing(pairing, "npx @appstrate/connect-helper pairing-token");
    expect(resumablePairing(pairing)).not.toBeNull();

    clearSession();

    expect(pairingStore.getState().pairings).toEqual([]);
    expect(readPersistedPairings()).toEqual([]);
    expect(resumablePairing(pairing)).toBeNull();
  });

  // Read by the signed-out page (`signedOutHandOff`): a sign-out on purpose hands the login no address.
  it("says whether the reader signed out on purpose, and a lost session did not", () => {
    clearSession({ onPurpose: true });
    expect(authStore.getState().signedOutOnPurpose).toBe(true);
    clearSession();
    expect(authStore.getState().signedOutOnPurpose).toBe(false);
  });
});
