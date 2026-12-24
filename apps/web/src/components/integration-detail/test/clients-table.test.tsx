// SPDX-License-Identifier: Apache-2.0

/**
 * The OAuth client modal asks for a redirect URI only when the auth has a redirect: an oauth2 auth
 * acquired through `connect.login` gets its first token from a token request.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type { IntegrationManifestAuth } from "../../../hooks/use-integrations.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { OAuthClientRedirectFields, OAuthClientServerNotice } = await import("../clients-table.tsx");
const { integrationClient } = await import("../../../test/integration-client.ts");
const { ClientOriginOptions } = await import("../client-origin-options.tsx");
const { render } = await import("../../../test/render.tsx");
const i18nModule = await import("../../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

function originOptions(refs: string[], value: "platform" | "own" = "platform") {
  return render(
    <ClientOriginOptions
      authKey="primary"
      value={value}
      onValueChange={() => {}}
      systemClientRefs={refs}
      systemClientRef={refs[0] ?? ""}
      onSystemClientRefChange={() => {}}
    />,
  );
}

const PLATFORM_REDIRECT_URI = "https://appstrate.example.test/api/integrations/callback";

function redirectFields(authDecl: Record<string, unknown>, redirectUri = "") {
  return render(
    <OAuthClientRedirectFields
      authKey="primary"
      authDecl={authDecl as IntegrationManifestAuth}
      redirectUri={redirectUri}
      onRedirectUriChange={() => {}}
      platformRedirectUri={PLATFORM_REDIRECT_URI}
    />,
  );
}

describe("OAuth client modal notice of a changed server", () => {
  const notice = (serverChanged: boolean, publicClient: boolean, authDecl = {}) =>
    render(
      <OAuthClientServerNotice
        existing={integrationClient("icl_a", { server_changed: serverChanged })}
        authDecl={{ type: "oauth2", ...authDecl } as IntegrationManifestAuth}
        publicClient={publicClient}
      />,
    );

  it("asks for the secret of a confidential client, and only a save of a public one", async () => {
    for (const [lang, secret, save] of [
      ["fr", "saisissez à nouveau le secret", "enregistrer suffit"],
      ["en", "type the client secret again", "saving is enough"],
    ] as const) {
      await i18nModule.default.changeLanguage(lang);
      expect(notice(true, false)).toContain(secret);
      expect(notice(true, false)).not.toContain(save);
      expect(notice(true, true)).toContain(save);
      expect(notice(true, true)).not.toContain(secret);
    }
    await i18nModule.default.changeLanguage("fr");
  });

  it("names the declared issuer and the host of the declared token endpoint", async () => {
    const issuer = "https://login.example.test/tenant";
    const token_endpoint = "https://api.example.test:8443/oauth/token";
    for (const [lang, server, host] of [
      ["fr", `Nouveau serveur : ${issuer}`, "envoyés à api.example.test:8443<"],
      ["en", `New server: ${issuer}`, "sent to api.example.test:8443<"],
    ] as const) {
      await i18nModule.default.changeLanguage(lang);
      const both = notice(true, false, { issuer, token_endpoint });
      expect(both).toContain(server);
      expect(both).toContain(host);
      expect(notice(true, false, { issuer })).not.toContain(host.slice(0, -1));
      expect(notice(true, false, { token_endpoint })).not.toContain(server);
    }
    await i18nModule.default.changeLanguage("fr");
  });

  it("says nothing of a client of the integration's own server, nor of a registration", () => {
    expect(notice(false, false)).toBe("");
    expect(render(<OAuthClientServerNotice existing={undefined} publicClient={false} />)).toBe("");
  });
});

describe("OAuth client modal redirect URI", () => {
  it("is shown for a plain oauth2 auth, with the redirect_uri connect sends", () => {
    const html = redirectFields({ type: "oauth2" });
    expect(html).toContain("redir-primary");
    expect(html).toContain("platform-redirect-uri-modal-primary");
    expect(html).toContain(PLATFORM_REDIRECT_URI);
  });

  it("shows the client's own override as the redirect_uri connect sends", () => {
    const html = redirectFields({ type: "oauth2" }, "https://override.example.test/cb");
    expect(html).toContain("https://override.example.test/cb");
    expect(html).not.toContain(PLATFORM_REDIRECT_URI);
  });

  it("is absent for a connect.login auth", () => {
    const login = { request: { url: "https://idp.example.test/token" } };
    expect(redirectFields({ type: "oauth2", connect: { login } })).toBe("");
  });
});

describe("OAuth client modal origin choice", () => {
  it("shows no tiles when the platform offers no client", () => {
    expect(originOptions([])).toBe("");
  });

  it("offers the platform tile and own tile, naming both costs of adopting", () => {
    const html = originOptions(["sys_a"]);
    expect(html).toContain("oauth-client-origin-platform-primary");
    expect(html).toContain("oauth-client-origin-own-primary");
    for (const key of ["platform.quota", "platform.consent"]) {
      expect(html).toContain(
        i18nModule.default.t(`integration.oauthClient.origin.${key}`, { ns: "settings" }),
      );
    }
  });

  it("shows no selector for a single platform client, one from two", () => {
    expect(originOptions(["sys_a"])).not.toContain("oauth-client-system-ref-primary");
    expect(originOptions(["sys_a", "sys_b"])).toContain("oauth-client-system-ref-primary");
  });

  it("hides the selector once the own client is chosen", () => {
    expect(originOptions(["sys_a", "sys_b"], "own")).not.toContain(
      "oauth-client-system-ref-primary",
    );
  });
});
