// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../../../test/theme-env.ts";

// The auth client reads the page's origin on import.
installThemeEnv({ location: { origin: "http://localhost" } });

const { default: i18n } = await import("../../../../i18n.ts");
const { AuthRefreshError } = await import("../../../../hooks/use-auth.ts");
const { OidcCallbackError } = await import("../oidc.ts");
const { signInFailureText } = await import("../sign-in-failure.ts");
await i18n.loadLanguages(["fr", "en"]);
await i18n.loadNamespaces(["settings"]);

describe("signInFailureText", () => {
  it("says each failure in the reader's language, never the error's own message", () => {
    const failures = [
      new AuthRefreshError("no_session", "developer text"),
      new OidcCallbackError("invalid", "developer text"),
      new OidcCallbackError("refused", "developer text", "access_denied"),
    ];
    const said = (["fr", "en"] as const).flatMap((lng) =>
      failures.map((error) => signInFailureText(i18n.getFixedT(lng, "settings"), error)),
    );
    expect(new Set(said).size).toBe(failures.length * 2);
    expect(said.join()).not.toContain("developer text");
    expect(said[2]).toContain("access_denied");
    expect(said[0]).toStartWith("La connexion n'a pas abouti");
    expect(said[3]).toStartWith("Sign-in did not complete");
  });
});
