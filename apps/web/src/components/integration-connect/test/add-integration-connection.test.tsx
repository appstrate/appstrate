// SPDX-License-Identifier: Apache-2.0

/**
 * An integration whose only method is oauth2 without a usable client cannot be
 * connected (the server answers 403). Whoever may register the client is
 * offered to set the method up; anyone else is told an administrator must,
 * on a dead « Ajouter » rather than nothing at all. The same verdict holds for
 * every action drawn inside one scope: the header's and the empty list's.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { render } from "../../../test/render.tsx";
import type { IntegrationDetailWire } from "../../../hooks/use-integrations.ts";
import {
  AddIntegrationConnection,
  AddIntegrationConnectionScope,
  type AddAppearance,
} from "../add-integration-connection.tsx";

const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const DETAIL = {
  manifest: { auths: { primary: { type: "oauth2" } } },
  auths: [
    {
      auth_key: "primary",
      type: "oauth2",
      connections: [],
      has_oauth_client: false,
      system_clients: [],
      client_auto_provisioned: false,
    },
  ],
} as unknown as IntegrationDetailWire;

function renderAdd(
  rights: { canConfigure: boolean; canConnect: boolean },
  { enabled = true, appearances = ["header"] as AddAppearance[] } = {},
) {
  return render(
    <AddIntegrationConnectionScope
      enabled={enabled}
      packageId="@acme/gmail"
      detail={DETAIL}
      onConfigure={() => {}}
      {...rights}
    >
      {appearances.map((appearance) => (
        <AddIntegrationConnection key={appearance} appearance={appearance} />
      ))}
    </AddIntegrationConnectionScope>,
  );
}

/** Rendered with `spc_a` as the working space, personal (the caller's own) or a team space. */
function renderIn(personal: boolean) {
  const space = { ...testSpace("spc_a", ["integrations:read"]), personal };
  return renderInSpace(
    <AddIntegrationConnectionScope
      enabled
      packageId="@acme/gmail"
      detail={DETAIL}
      onConfigure={() => {}}
      canConfigure={false}
      canConnect
    >
      <AddIntegrationConnection appearance="header" />
    </AddIntegrationConnectionScope>,
    { overview: false, queryClient: memberSpaceClient([space]) },
  );
}

describe("adding a connection to an oauth2 integration without a client", () => {
  it("tells a member an administrator must register one", () => {
    const html = renderAdd({ canConfigure: false, canConnect: true });
    expect(html).toContain('data-testid="no-oauth-client"');
    expect(html).toContain(i18n.t("integration.auth.noClientHint", { ns: "settings" }));
  });

  it("CONTROL: offers whoever may configure to set the method up", () => {
    const html = renderAdd({ canConfigure: true, canConnect: true });
    expect(html).not.toContain('data-testid="no-oauth-client"');
    expect(html).toContain(i18n.t("integration.presentation.configureAuth", { ns: "settings" }));
  });

  it("says no client reaches the caller's personal space and an administrator can open it up", () => {
    const html = renderIn(true);
    expect(html).toContain(i18n.t("integration.auth.noClientHintPersonal", { ns: "settings" }));
    expect(html).not.toContain(i18n.t("integration.auth.noClientHint", { ns: "settings" }));
  });

  it("CONTROL: keeps the registration sentence in a team space", () => {
    const html = renderIn(false);
    expect(html).toContain(i18n.t("integration.auth.noClientHint", { ns: "settings" }));
    expect(html).not.toContain(i18n.t("integration.auth.noClientHintPersonal", { ns: "settings" }));
  });
});

describe("the add action inside its scope", () => {
  it("draws the empty list's action with the same verdict, under its own test id", () => {
    const html = renderAdd(
      { canConfigure: false, canConnect: true },
      { appearances: ["header", "empty"] },
    );
    expect(html).toContain('data-testid="no-oauth-client"');
    expect(html).toContain('data-testid="no-oauth-client-empty"');
  });

  it("offers nothing where the scope is not enabled", () => {
    const html = renderAdd(
      { canConfigure: true, canConnect: true },
      { enabled: false, appearances: ["header", "empty"] },
    );
    expect(html).toBe("");
  });

  it("offers nothing outside a scope", () => {
    expect(render(<AddIntegrationConnection appearance="empty" />)).toBe("");
  });
});
