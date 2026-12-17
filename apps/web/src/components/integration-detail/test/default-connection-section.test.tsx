// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { IntegrationDetailWire } from "../../../hooks/use-integrations.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { DefaultConnectionLine } = await import("../default-connection-section.tsx");
const { render } = await import("../../../test/render.tsx");
const i18nModule = await import("../../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const t = i18nModule.default.getFixedT("fr", "settings");
const auths = [
  {
    connections: [
      { id: "personal", label: "Mon compte" },
      { id: "team", label: "CRM équipe" },
    ],
  },
] as IntegrationDetailWire["auths"];
function section(
  proxy: IntegrationDetailWire["proxy_connection"],
  active = true,
  editHref?: string,
  level?: { defaultLevel: "space" | "organization" | null; organizationEditHref?: string },
) {
  return render(
    <DefaultConnectionLine
      detail={{ active, auths, proxy_connection: proxy }}
      editHref={editHref}
      defaultLevel={level?.defaultLevel}
      organizationEditHref={level?.organizationEditHref}
    />,
  );
}

const SPACE_RULES = "/o/acme/s/spc_a/integrations/@acme/gmail?section=access#configuration";
const ORG_RULES = "/o/acme/s/all/integrations/@acme/gmail?section=access#configuration";
const imposedTeam = { status: "ready", imposed: true, connection_id: "team" } as const;

describe("DefaultConnectionLine", () => {
  it("names the imposed account, not the reader's own", () => {
    const html = section({ status: "ready", imposed: true, connection_id: "team" });
    expect(html).toContain(
      t("integration.defaultConnection.direct.imposedAccount", { account: "CRM équipe" }),
    );
    expect(html).not.toContain("Mon compte");
  });

  it("tells when a call needs an explicit choice", () => {
    expect(section({ status: "must_choose", imposed: false })).toContain(
      t("integration.defaultConnection.direct.must_choose"),
    );
  });

  it("says a call without an agent needs a published version", () => {
    expect(section({ status: "not_published", imposed: false })).toContain(
      t("integration.defaultConnection.direct.not_published"),
    );
  });

  it("shows the inactive state even with a usable connection", () => {
    expect(
      section({ status: "ready", imposed: false, connection_id: "personal" }, false),
    ).toContain(t("integration.defaultConnection.direct.inactive"));
  });

  it("offers the way to Paramètres only when it is given one", () => {
    const href = "/o/acme/s/spc_a/integrations/@acme/gmail?section=access#configuration";
    const ready = { status: "ready", imposed: false, connection_id: "personal" } as const;
    expect(section(ready)).toContain(
      t("integration.defaultConnection.direct.account", { account: "Mon compte" }),
    );
    expect(section(ready)).not.toContain('data-testid="default-connection-edit"');
    const html = section(ready, true, href);
    expect(html).toContain('data-testid="default-connection-edit"');
    expect(html).toContain(`href="${href}"`);
    expect(html).toContain(t("integration.defaultConnection.edit"));
  });

  it("keeps a space default's wording and its link to the space's rules", () => {
    const html = section(imposedTeam, true, SPACE_RULES, {
      defaultLevel: "space",
      organizationEditHref: ORG_RULES,
    });
    expect(html).toContain(
      t("integration.defaultConnection.direct.imposedAccount", { account: "CRM équipe" }),
    );
    expect(html).toContain('data-testid="default-connection-edit"');
    expect(html).toContain(`href="${SPACE_RULES}"`);
    expect(html).not.toContain(`href="${ORG_RULES}"`);
    expect(html).not.toContain("default-connection-edit-organization");
  });

  it("says the organization imposes its default, and leads to its rules in « Tous les espaces »", () => {
    const html = section(imposedTeam, true, SPACE_RULES, {
      defaultLevel: "organization",
      organizationEditHref: ORG_RULES,
    });
    expect(html).toContain(
      t("integration.defaultConnection.direct.organizationImposedAccount", {
        account: "CRM équipe",
      }),
    );
    expect(html).not.toContain(
      t("integration.defaultConnection.direct.imposedAccount", { account: "CRM équipe" }),
    );
    expect(html).toContain('data-testid="default-connection-edit-organization"');
    expect(html).toContain(`href="${ORG_RULES}"`);
    expect(html).toContain(t("integration.defaultConnection.editOrganization"));
    // The space's rules cannot change it: no way there.
    expect(html).not.toContain(`href="${SPACE_RULES}"`);
  });

  it("offers no link to whoever does not configure the organization's rules", () => {
    const html = section(imposedTeam, true, SPACE_RULES, { defaultLevel: "organization" });
    expect(html).toContain(
      t("integration.defaultConnection.direct.organizationImposedAccount", {
        account: "CRM équipe",
      }),
    );
    expect(html).not.toContain("<a ");
  });

  it("names the organization's default when it cannot bind", () => {
    const unavailable = { status: "default_unavailable", imposed: true } as const;
    const html = section(unavailable, true, SPACE_RULES, {
      defaultLevel: "organization",
      organizationEditHref: ORG_RULES,
    });
    expect(html).toContain(
      t("integration.defaultConnection.direct.organizationDefaultUnavailable"),
    );
    expect(html).toContain(`href="${ORG_RULES}"`);
    expect(
      section(unavailable, true, SPACE_RULES, {
        defaultLevel: "space",
        organizationEditHref: ORG_RULES,
      }),
    ).toContain(t("integration.defaultConnection.direct.default_unavailable"));
  });

  it("speaks of no level where the line names no default: the space's rules stay the way", () => {
    // An organization's soft default: the account it binds is named as any default account.
    const soft = { status: "ready", imposed: false, connection_id: "team" } as const;
    const html = section(soft, true, SPACE_RULES, {
      defaultLevel: "organization",
      organizationEditHref: ORG_RULES,
    });
    expect(html).toContain(
      t("integration.defaultConnection.direct.account", { account: "CRM équipe" }),
    );
    expect(html).toContain(`href="${SPACE_RULES}"`);
  });
});
