// SPDX-License-Identifier: Apache-2.0

/** An organization's home and the way back to it, for a role with and without the Studio. */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: { chat: true }, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { DashboardRoute, OrgHomeRedirect } = await import("../home-page.tsx");
const { useHome } = await import("../../hooks/use-can-reach.ts");
const { NotFoundPage } = await import("../../components/route-gate.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const DENIED = "Vous n'avez pas accès à cette page.";

/** `node` standing in spc_a, whose role grants `permissions`, the Studio only when `studio`. */
const inSpace = (node: ReactElement, permissions: string[], studio: boolean) =>
  renderInSpace(node, {
    overview: false,
    queryClient: memberSpaceClient([testSpace("spc_a", permissions, "Atelier", { studio })]),
  });

/** Where the organization's home sends a role: `useHome`'s answer, which `OrgHomeRedirect` navigates to. */
function homeOfRole(permissions: string[], studio: boolean): string | null {
  let to: string | null = null;
  function Probe() {
    to = useHome().to;
    return null;
  }
  inSpace(<Probe />, permissions, studio);
  return to;
}

describe("OrgHomeRedirect", () => {
  it("sends a role without the Studio to the chat: no dashboard, no refusal", () => {
    // `Navigate` draws no markup; the destination is `useHome`'s.
    expect(inSpace(<OrgHomeRedirect />, ["chat:read"], false)).toBe("");
    expect(homeOfRole(["chat:read"], false)).toBe("/o/acme/chat");
  });

  it("refuses a role with neither the Studio nor the chat", () => {
    expect(inSpace(<OrgHomeRedirect />, [], false)).toContain(DENIED);
  });
});

describe("DashboardRoute", () => {
  it("refuses the dashboard to a role without the Studio", () => {
    expect(inSpace(<DashboardRoute />, ["chat:read", "chat:write"], false)).toContain(DENIED);
  });
});

describe("NotFoundPage", () => {
  // The way home is `/`: the organization's home then picks the chat or the Studio for the role.
  it.each([
    ["chat and Studio", ["chat:read", "chat:write", "mcp:read"], true],
    ["Studio, read-only chat", ["chat:read"], true],
    ["chat without the Studio", ["chat:read"], false],
  ])("leads back to the root whatever the role (%s)", (_name, permissions, studio) => {
    const html = inSpace(<NotFoundPage />, permissions, studio);
    expect(html).toContain('href="/"');
    expect(html).toContain("Retour à l'accueil");
  });
});
