// SPDX-License-Identifier: Apache-2.0

// The space a dialog that picks one offers first (spec §5.3): « Voir en tant que » opened from the
// Organization frame's Roles names no space in its address, and must not fall to « Aucun espace ».

import { describe, expect, it, spyOn } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { useSpaceOfferedFirst } = await import("../use-current-space.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { scopeMemoryStore, rememberedScopeKey } = await import("../../stores/scope-memory-store.ts");
const { authStore } = await import("../../stores/auth-store.ts");
const { render } = await import("../../test/render.tsx");

function Probe({ about }: { about?: string }) {
  return <p>{useSpaceOfferedFirst(about) ?? "none"}</p>;
}

function offered(path: string, about?: string) {
  const mocks = [
    spyOn(orgSlugStore, "getInitialState").mockReturnValue({ ids: { acme: "org_1" } }),
    spyOn(authStore, "getInitialState").mockReturnValue({
      ...authStore.getInitialState(),
      user: { id: "u_1", email: "u@example.test", emailVerified: true },
    }),
    spyOn(scopeMemoryStore, "getInitialState").mockReturnValue({
      ...scopeMemoryStore.getInitialState(),
      lastSpace: { [rememberedScopeKey("u_1", "org_1")]: "spc_last" },
    }),
  ];
  try {
    return render(<Probe about={about} />, { initialEntries: [path] });
  } finally {
    for (const mock of mocks) mock.mockRestore();
  }
}

describe("useSpaceOfferedFirst", () => {
  it("offers the last space worked in where the address names none", () => {
    expect(offered("/o/acme/settings/roles")).toContain("spc_last");
  });

  it("offers the space the address names, then the one the trigger is about", () => {
    expect(offered("/o/acme/s/spc_here/settings/members")).toContain("spc_here");
    expect(offered("/o/acme/s/spc_here/settings/members", "spc_about")).toContain("spc_about");
  });
});
