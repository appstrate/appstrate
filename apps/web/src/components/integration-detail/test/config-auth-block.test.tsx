// SPDX-License-Identifier: Apache-2.0

/**
 * An auth's configuration says, read-only, what its manifest pins: the RFC 8707 resource its
 * tokens are bound to, and the addresses its credential may reach. In « Tous les espaces » its
 * clients are the organization's: without `org-integrations:configure` it says they are set in
 * each space, and reads no space's list.
 */

import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type {
  IntegrationAuthStatus,
  IntegrationManifestAuth,
} from "../../../hooks/use-integrations.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { ConfigAuthBlock } = await import("../config-auth-block.tsx");
const { $api } = await import("../../../api/client.ts");
const { render } = await import("../../../test/render.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const i18nModule = await import("../../../i18n.ts");
const settingsFr = (await import("../../../locales/fr/settings.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const PACKAGE_ID = "@appstrate/gmail";
const REDIRECT_URI = "https://appstrate.example.test/api/integrations/callback";

function block(status: Partial<IntegrationAuthStatus>, authDecl: Partial<IntegrationManifestAuth>) {
  // The integration detail the redirect URI is read from, under the key its hook reads with no
  // org or space selected.
  const queryClient = new QueryClient();
  const { queryKey } = $api.queryOptions("get", "/api/integrations/{packageId}", {
    params: {
      path: { packageId: PACKAGE_ID },
      header: { "X-Org-Id": undefined, "X-Space-Id": undefined },
    },
  });
  queryClient.setQueryData(queryKey, { platform_redirect_uri: REDIRECT_URI });
  return render(
    <ConfigAuthBlock
      packageId={PACKAGE_ID}
      status={{ auth_key: "primary", type: "oauth2", ...status } as IntegrationAuthStatus}
      authDecl={authDecl as IntegrationManifestAuth}
    />,
    { queryClient },
  );
}

describe("an auth's configuration", () => {
  it("shows the resource and the authorized addresses its manifest declares", () => {
    const html = block(
      { resource: "https://api.example.test" },
      { authorized_uris: ["https://api.example.test/**", "https://upload.example.test/**"] },
    );
    expect(html).toContain(settingsFr["integration.auth.resource"]);
    expect(html).toContain("https://api.example.test");
    expect(html).toContain(settingsFr["integration.structure.addresses"]);
    expect(html).toContain("https://upload.example.test/**");
  });

  it("says nothing of either when the manifest declares neither", () => {
    const html = block({ resource: undefined }, {});
    expect(html).not.toContain(settingsFr["integration.auth.resource"]);
    expect(html).not.toContain(settingsFr["integration.structure.addresses"]);
  });

  it("shows the redirect URI to register for an authorization-code oauth2 auth", () => {
    const html = block({}, { type: "oauth2" });
    expect(html).toContain(settingsFr["integration.oauthClient.platformRedirectUri"]);
    expect(html).toContain(REDIRECT_URI);
  });

  it("shows no redirect URI for an oauth2 auth acquired by connect.login", () => {
    const html = block({}, {
      type: "oauth2",
      connect: { login: { request: { url: "https://idp.example.test/token" } } },
    } as Partial<IntegrationManifestAuth>);
    expect(html).not.toContain(settingsFr["integration.oauthClient.platformRedirectUri"]);
    expect(html).not.toContain(REDIRECT_URI);
  });
});

describe("an OAuth auth's clients in « Tous les espaces »", () => {
  const SPACE_CLIENTS = "/api/integrations/{packageId}/auths/{authKey}/clients";
  const PER_SPACE = 'data-testid="oauth-clients-per-space"';

  /** Renders the block; `reads` says whether a space's client list of the integration is read. */
  function across(spanning: boolean, permissions: string[]) {
    const queryClient = memberSpaceClient([
      testSpace("spc_a", permissions),
      testSpace("spc_b", permissions),
    ]);
    const html = renderInSpace(
      <ConfigAuthBlock
        packageId={PACKAGE_ID}
        status={{ auth_key: "primary", type: "oauth2" } as IntegrationAuthStatus}
        authDecl={{ type: "oauth2" } as IntegrationManifestAuth}
      />,
      { spanning, queryClient },
    );
    const reads = queryClient
      .getQueryCache()
      .getAll()
      .some((query) => {
        const [, path, init] = query.queryKey as [
          string,
          string,
          { params?: { path?: { packageId?: string } } },
        ];
        // A hook builds its read at both levels, the other one disabled.
        return (
          path === SPACE_CLIENTS &&
          init?.params?.path?.packageId === PACKAGE_ID &&
          (query.options as { enabled?: unknown }).enabled !== false
        );
      });
    return { html, reads };
  }

  it("say they are set in each space, without the organization's right, reading none", () => {
    const { html, reads } = across(true, ["integrations:read", "integrations:configure"]);
    expect(html).toContain(PER_SPACE);
    expect(html).toContain(settingsFr["integration.config.clientsPerSpace"]);
    expect(reads).toBe(false);
  });

  it("are the organization's for whoever sets them, no space's list read", () => {
    const { html, reads } = across(true, ["integrations:read", "org-integrations:configure"]);
    expect(html).not.toContain(PER_SPACE);
    expect(reads).toBe(false);
  });

  it("CONTROL: with a space selected, are that space's", () => {
    const { html, reads } = across(false, ["integrations:read", "integrations:configure"]);
    expect(html).not.toContain(PER_SPACE);
    expect(reads).toBe(true);
  });
});
