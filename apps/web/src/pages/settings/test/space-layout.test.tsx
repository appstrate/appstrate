// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../../test/theme-env.ts";
import i18n, { i18nReady } from "../../../i18n.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../../test/space-context.ts";
import type { StudioRest } from "../../../lib/addresses.ts";
import { SpaceSettingsLayout } from "../space-layout.tsx";

// The route tree, which says what the pane draws at an address, reads the document on import.
installThemeEnv({
  __APP_CONFIG__: { features: { webhooks: true, oidc: true }, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { routeHandleAt } = await import("../../../test/route-tree.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const GRANTS = ["space-settings:write", "space-members:read", "end-users:read", "webhooks:read"];

const draw = (rest: StudioRest) =>
  renderInSpace(<SpaceSettingsLayout />, {
    spanning: false,
    rest,
    queryClient: memberSpaceClient([testSpace("spc_a", GRANTS)]),
    handle: routeHandleAt(`/o/acme/s/spc_a/${rest}`),
  });

// Its heading and the tabs of its entry are the Work shell header's (portalled, so absent from a
// static render); the page draws the readable settings column alone, no rail of its own.
describe("the space's settings layout", () => {
  it("draws the page in the settings column, with no rail and no title block of its own", () => {
    const html = draw("settings/members");
    expect(html).toContain('data-settings-content-scope="workspace"');
    expect(html).toContain("max-w-5xl");
    expect(html).not.toContain("<h1");
    expect(html).not.toContain("<aside");
    expect(html).not.toContain("<nav");
  });
});
