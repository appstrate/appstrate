// SPDX-License-Identifier: Apache-2.0

/**
 * The closed switcher says what the reader is in the space it names: the role, after the space's
 * name. In « Tous les espaces » it names none: that context is no space.
 */

import { describe, expect, it } from "bun:test";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import { studioPath } from "../../lib/addresses.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";
import { ALL_SPACES } from "@appstrate/core/dashboard-addresses";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { OrgSwitcher } = await import("../org-switcher.tsx");
const { TEST_ORG, memberSpaceClient, renderInSpace, testSpace } =
  await import("../../test/space-context.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const OPERATOR = { preset_role: "operator", name: "Operator" };
const CUSTOM = { custom_role_id: "rol_1", name: "Comptable" };

// A list-reading permission makes the space count towards « Tous les espaces ».
const space = (id: string, role: unknown) => ({
  ...testSpace(id, ["integrations:read"]),
  role,
});

const trigger = (
  spaces: ReturnType<typeof space>[],
  { overview = false, readFallback }: { overview?: boolean; readFallback?: string } = {},
) =>
  renderInSpace(
    <SidebarProvider>
      <OrgSwitcher />
    </SidebarProvider>,
    {
      queryClient: memberSpaceClient(spaces),
      spanning: overview,
      readSpace: false,
      readFallback: readFallback
        ? {
            pathname: studioPath({ org: TEST_ORG.slug, space: overview ? ALL_SPACES : "spc_a" }),
            spaceId: readFallback,
          }
        : undefined,
    },
  );

describe("the switcher's role in the current space", () => {
  it("names a preset role, translated, after the space", () => {
    const html = trigger([space("spc_a", OPERATOR)]);

    expect(html).toContain("Atelier");
    expect(html).toContain("Opérateur");
    expect(html.indexOf("Atelier")).toBeLessThan(html.indexOf("Opérateur"));
  });

  it("names a custom role by its own name", () => {
    expect(trigger([space("spc_a", CUSTOM)])).toContain("Comptable");
  });

  it("says no role when the reader has none there", () => {
    expect(trigger([space("spc_a", null)])).not.toContain("·");
  });

  it("says nothing in « Tous les espaces » while the page has no space", () => {
    const html = trigger([space("spc_a", OPERATOR), space("spc_b", CUSTOM)], { overview: true });

    expect(html).not.toContain("Opérateur");
    expect(html).not.toContain("Comptable");
  });

  it("names no role in « Tous les espaces », even with a page space picked", () => {
    const html = trigger([space("spc_a", OPERATOR), space("spc_b", CUSTOM)], {
      overview: true,
      readFallback: "spc_b",
    });

    expect(html).not.toContain("Comptable");
    expect(html).not.toContain("Opérateur");
  });

  it("carries the role shown in the accessible name", () => {
    expect(trigger([space("spc_a", OPERATOR)])).toContain(
      '(actuel : Acme, Atelier, rôle Opérateur)"',
    );
  });

  it("keeps the accessible name free of a role when none is shown", () => {
    expect(trigger([space("spc_a", null)])).toContain('(actuel : Acme, Atelier)"');
  });
});
