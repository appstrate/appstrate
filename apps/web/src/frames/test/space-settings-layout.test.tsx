// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";
import i18n, { i18nReady } from "../../i18n.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../test/space-context.ts";
import type { StudioRest } from "../../lib/addresses.ts";
import { SpaceSettingsLayout } from "../space-settings-layout.tsx";

installFakeStorage({
  __APP_CONFIG__: { features: { webhooks: true, oidc: true }, trustedOrigins: [] },
  location: { pathname: "/" },
});

await i18nReady;
await i18n.changeLanguage("fr");

const GRANTS = ["space-settings:write", "space-members:read", "end-users:read", "webhooks:read"];

const draw = (rest: StudioRest) =>
  renderInSpace(<SpaceSettingsLayout />, {
    overview: false,
    rest,
    queryClient: memberSpaceClient([testSpace("spc_a", GRANTS)]),
  });

describe("the space's settings layout", () => {
  it("draws the page under its own heading, with no secondary rail", () => {
    const html = draw("settings/members");
    expect(html).toContain("<h1");
    expect(html).toContain("Membres");
    expect(html).not.toContain("<aside");
    expect(html).not.toContain("<nav");
  });

  it("keeps the tabs of End users under the heading", () => {
    const html = draw("settings/end-users/sso");
    expect(html).toContain("Utilisateurs finaux");
    expect(html).toContain('href="/o/acme/s/spc_a/settings/end-users"');
  });
});
