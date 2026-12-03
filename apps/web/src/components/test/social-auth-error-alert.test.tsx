// SPDX-License-Identifier: Apache-2.0

/**
 * A refused social sign-in or link comes back with `?error=<code>`: the sign-in and sign-up forms
 * and the security page show it in an alert beside the provider buttons, which closes on request,
 * and leave a verification link's own `?error=` alone.
 */

import { describe, expect, it, mock } from "bun:test";
import type { ReactElement } from "react";
import { installThemeEnv } from "../../test/theme-env.ts";

installThemeEnv({
  __APP_CONFIG__: { features: { githubAuth: true }, trustedOrigins: [] },
  location: { origin: "https://app.example.test", pathname: "/", search: "" },
});

const { render } = await import("../../test/render.tsx");
const { SocialAuthErrorAlert } = await import("../social-auth-error-alert.tsx");
const { LoginForm } = await import("../login-form.tsx");
const { RegisterForm } = await import("../register-form.tsx");
const { PreferencesSecurityPage } = await import("../../pages/preferences/security.tsx");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
await i18nReady;

const refused = () => i18n.t("apiError.access_denied", { ns: "common" });
const alerts = (html: string) => html.match(/role="alert"/g)?.length ?? 0;

describe("a refused social sign-in", () => {
  it("is shown on the sign-in form, with a button to close it", () => {
    const html = render(<LoginForm />, { initialEntries: ["/login?error=access_denied"] });
    expect(html).toContain(refused());
    expect(alerts(html)).toBe(1);
    expect(html).toContain('data-testid="social-auth-error-dismiss"');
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

describe("SocialAuthErrorAlert", () => {
  type Shown = ReactElement<{ action: ReactElement<{ onClick: () => void }> }>;

  it("dismisses the refusal from its close button", () => {
    const dismiss = mock(() => {});
    function Probe() {
      const shown = SocialAuthErrorAlert({ refusal: { message: "refused", dismiss } }) as Shown;
      shown.props.action.props.onClick();
      return null;
    }
    render(<Probe />);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it("draws nothing once dismissed", () => {
    const html = render(<SocialAuthErrorAlert refusal={{ message: null, dismiss: () => {} }} />);
    expect(alerts(html)).toBe(0);
  });
});
