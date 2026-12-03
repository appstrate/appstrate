// SPDX-License-Identifier: Apache-2.0

/**
 * A refused social sign-in or link comes back with `?error=<code>`: the sign-in and sign-up forms
 * and the security page show it in an alert beside the provider buttons, and leave a verification
 * link's own `?error=` alone.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({
  __APP_CONFIG__: { features: { githubAuth: true }, trustedOrigins: [] },
  location: { origin: "https://app.example.test", pathname: "/", search: "" },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
});
// sonner injects its CSS at import when a `document` exists: load it before the stub below, which
// the theme store needs to apply the theme at import.
await import("sonner");
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    documentElement: { classList: { add: () => {}, remove: () => {} } },
    querySelector: () => null,
  },
});
afterAll(() => {
  Reflect.deleteProperty(globalThis, "document");
});

const { render } = await import("../../test/render.tsx");
const { LoginForm } = await import("../login-form.tsx");
const { RegisterForm } = await import("../register-form.tsx");
const { PreferencesSecurityPage } = await import("../../pages/preferences/security.tsx");
const i18n = (await import("../../i18n.ts")).default;
await (
  await import("../../i18n.ts")
).i18nReady;

const refused = () => i18n.t("apiError.access_denied", { ns: "common" });
const alerts = (html: string) => html.match(/role="alert"/g)?.length ?? 0;

describe("a refused social sign-in", () => {
  it("is shown on the sign-in form", () => {
    const html = render(<LoginForm />, { initialEntries: ["/login?error=access_denied"] });
    expect(html).toContain(refused());
    expect(alerts(html)).toBe(1);
  });

  it("is shown on the sign-up form", () => {
    const html = render(<RegisterForm />, { initialEntries: ["/register?error=access_denied"] });
    expect(html).toContain(refused());
  });

  it("is not read from a verification link's error", () => {
    const html = render(<LoginForm />, { initialEntries: ["/login?error=INVALID_TOKEN"] });
    expect(alerts(html)).toBe(0);
  });

  it("shows nothing without an error", () => {
    expect(alerts(render(<LoginForm />, { initialEntries: ["/login"] }))).toBe(0);
  });
});

describe("a refused social link", () => {
  it("is shown on the security page", () => {
    const html = render(<PreferencesSecurityPage />, {
      initialEntries: ["/preferences/security?error=account_already_linked_to_different_user"],
    });
    expect(html).toContain(
      i18n.t("apiError.account_already_linked_to_different_user", { ns: "common" }),
    );
  });
});
