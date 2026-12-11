// SPDX-License-Identifier: Apache-2.0

/**
 * « Mes connexions » in the Account frame (`/account/connections`): its address names no
 * organization, so its way into the Studio opens where the home would.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn, type Mock } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { $api } from "../../../api/client.ts";
import { render } from "../../../test/render.tsx";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage();

const { authStore } = await import("../../../stores/auth-store.ts");
const { scopeMemoryStore, rememberedScopeKey } =
  await import("../../../stores/scope-memory-store.ts");
const { PreferencesConnectionsPage } = await import("../connections.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const USER = { id: "usr_1", email: "olivia@test.com", emailVerified: true };
const ORGS = [
  { id: "org_1", slug: "acme", name: "Acme" },
  { id: "org_2", slug: "globex", name: "Globex" },
];

const space = (id: string, permissions: string[]) => ({
  id,
  name: id,
  access: "member",
  permissions,
  shows_studio: true,
  personal: false,
});

function renderPage(spacesOfOrg2: ReturnType<typeof space>[]): string {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  queryClient.setQueryData(["orgs"], ORGS);
  queryClient.setQueryData($api.queryOptions("get", "/api/me/connections", {}).queryKey, {
    object: "list",
    data: [],
  });
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/spaces", { params: { header: { "X-Org-Id": "org_2" } } })
      .queryKey,
    { object: "list", data: spacesOfOrg2, hasMore: false },
  );
  return render(<PreferencesConnectionsPage />, {
    queryClient,
    initialEntries: ["/account/connections"],
  });
}

describe("« Mes connexions » (Account frame)", () => {
  // A static render reads each store's initial state (`useSyncExternalStore`'s server snapshot).
  let spies: Mock<() => unknown>[] = [];
  beforeEach(() => {
    spies = [
      spyOn(authStore, "getInitialState").mockReturnValue({
        ...authStore.getState(),
        user: USER,
        loading: false,
      }),
      spyOn(scopeMemoryStore, "getInitialState").mockReturnValue({
        ...scopeMemoryStore.getState(),
        lastOrgId: "org_2",
        lastScope: { [rememberedScopeKey(USER.id, "org_2")]: "spc_b" },
      }),
    ];
  });
  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  it("leads to the integrations of the last organization, in its last space", () => {
    const html = renderPage([space("spc_a", []), space("spc_b", ["integrations:read"])]);
    expect(html).toContain('href="/o/globex/s/spc_b/integrations"');
  });

  it("falls back to « Tous les espaces » when the last space can no longer be entered", () => {
    const html = renderPage([space("spc_a", ["integrations:read"])]);
    expect(html).toContain('href="/o/globex/s/all/integrations"');
  });

  it("offers no way in where that organization opens no integrations to the reader", () => {
    const html = renderPage([space("spc_a", []), space("spc_b", [])]);
    expect(html).not.toContain("/integrations");
  });
});
