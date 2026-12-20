// SPDX-License-Identifier: Apache-2.0

/**
 * An empty clients table lists the working space's clients. In the caller's own personal space it
 * says so, with a hint that depends on whether they may register a client serving it (the
 * integration is homed there and they configure it); in a team space, in
 * « Tous les espaces » and on an auto-provisioned auth it keeps its generic text.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { ClientsTable } = await import("../clients-table.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { $api } = await import("../../../api/client.ts");
const i18nModule = await import("../../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");
const i18n = i18nModule.default;
const tr = (key: string) => i18n.t(key, { ns: "settings" });

const PACKAGE = "@acme/gmail";

function renderEmpty({
  personal,
  permissions = ["integrations:read", "integrations:configure"],
  overview = false,
  autoProvisioned = false,
  home = "spc_a",
  library = true,
}: {
  personal: boolean;
  permissions?: string[];
  overview?: boolean;
  autoProvisioned?: boolean;
  /** The integration's home. */
  home?: string;
  /** The library is read (else still loading). */
  library?: boolean;
}) {
  // « Tous les espaces » is only offered from two spaces the caller may list.
  const queryClient = memberSpaceClient([
    { ...testSpace("spc_a", permissions), personal },
    testSpace("spc_b", permissions),
  ]);
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/integrations/{packageId}/auths/{authKey}/clients", {
      params: {
        path: { packageId: PACKAGE, authKey: "primary" },
        header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
      },
    }).queryKey,
    {
      object: "list",
      hasMore: false,
      default: null,
      org_default_ref: null,
      default_enforced: false,
      data: [],
    },
  );
  if (library)
    queryClient.setQueryData(
      $api.queryOptions("get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } })
        .queryKey,
      {
        spaces: [],
        packages: { agent: [], skill: [], integration: [{ id: PACKAGE, home_space_id: home }] },
      },
    );
  // An organization integrations administrator reads the organization's list too.
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/org-integrations/{scope}/{name}/auths/{authKey}/clients", {
      params: {
        path: { scope: "@acme", name: "gmail", authKey: "primary" },
        header: { "X-Org-Id": "org_1" },
      },
    }).queryKey,
    {
      object: "list",
      hasMore: false,
      default: null,
      org_default_ref: null,
      default_enforced: false,
      data: [],
    },
  );
  return renderInSpace(
    <ClientsTable
      packageId={PACKAGE}
      authKey="primary"
      autoProvisioned={autoProvisioned}
      systemClients={[]}
    />,
    { spanning: overview, queryClient },
  );
}

const TITLE = "integration.clients.emptyPersonal";
const REGISTER = "integration.clients.emptyPersonalHintRegister";
const ASK = "integration.clients.emptyPersonalHintAsk";
const ADMIN = "integration.clients.emptyPersonalHintAdmin";

describe("the clients table's empty state", () => {
  it("offers registering or asking an administrator to a caller who may register", () => {
    const html = renderEmpty({ personal: true });
    expect(html).toContain(tr(TITLE));
    expect(html).toContain(tr(REGISTER));
    expect(html).not.toContain(tr(ASK));
    expect(html).not.toContain(tr("integration.clients.empty"));
  });

  it("tells an organization integrations administrator they may open an organization client", () => {
    const permissions = [
      "integrations:read",
      "integrations:configure",
      "org-integrations:configure",
    ];
    const html = renderEmpty({ personal: true, permissions });
    expect(html).toContain(tr(ADMIN));
    expect(html).not.toContain(tr(REGISTER));
    expect(html).not.toContain(tr(ASK));
  });

  it("says to ask an administrator when the integration is homed elsewhere: a registration would not serve here", () => {
    const html = renderEmpty({ personal: true, home: "spc_b" });
    expect(html).toContain(tr(ASK));
    expect(html).not.toContain(tr(REGISTER));
  });

  it("only says to ask an administrator to a caller who may not register", () => {
    const html = renderEmpty({ personal: true, permissions: ["integrations:read"] });
    expect(html).toContain(tr(TITLE));
    expect(html).toContain(tr(ASK));
    expect(html).not.toContain(tr(REGISTER));
  });

  it("CONTROL: keeps the plain line in a team space", () => {
    const html = renderEmpty({ personal: false });
    expect(html).toContain(tr("integration.clients.empty"));
    expect(html).not.toContain(tr(TITLE));
    expect(html).not.toContain(tr(REGISTER));
    expect(html).not.toContain(tr(ASK));
  });

  it("CONTROL: keeps the plain line in « Tous les espaces »", () => {
    const html = renderEmpty({ personal: true, overview: true });
    expect(html).toContain(tr("integration.clients.empty"));
    expect(html).not.toContain(tr(TITLE));
    expect(html).not.toContain(tr(REGISTER));
    expect(html).not.toContain(tr(ASK));
  });

  it("CONTROL: an auto-provisioned auth shows its own hint", () => {
    const html = renderEmpty({ personal: true, autoProvisioned: true });
    expect(html).toContain(tr("integration.oauthClient.autoProvisionedHint"));
    expect(html).toContain(tr("integration.clients.empty"));
    expect(html).not.toContain(tr(TITLE));
    expect(html).not.toContain(tr(REGISTER));
    expect(html).not.toContain(tr(ASK));
  });
});

describe("the clients table's register control", () => {
  const ORG_ADMIN = ["integrations:read", "integrations:configure", "org-integrations:configure"];
  const BUTTON = 'data-testid="oauth-client-register-primary"';
  /** The header's control: absent, one button, or a menu of the two targets. */
  const control = (html: string) =>
    !html.includes(BUTTON) ? "none" : html.includes('aria-haspopup="menu"') ? "menu" : "button";

  it("registers for the integration's home from inside it", () => {
    expect(control(renderEmpty({ personal: false }))).toBe("button");
    expect(control(renderEmpty({ personal: false, permissions: ORG_ADMIN }))).toBe("menu");
  });

  it("offers no home registration from another space: the organization's alone remains", () => {
    expect(control(renderEmpty({ personal: false, home: "spc_b" }))).toBe("none");
    const html = renderEmpty({ personal: false, home: "spc_b", permissions: ORG_ADMIN });
    expect(control(html)).toBe("button");
  });

  it("holds the control until the library names the integration's home", () => {
    const html = renderEmpty({ personal: false, permissions: ORG_ADMIN, library: false });
    expect(control(html)).toBe("none");
  });
});
