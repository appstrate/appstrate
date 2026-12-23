// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { renderLoginPage } from "../../pages/login.ts";
import { renderRegisterPage } from "../../pages/register.ts";
import { renderConsentPage } from "../../pages/consent.ts";
import { renderMagicLinkPage } from "../../pages/magic-link.ts";
import { renderForgotPasswordPage } from "../../pages/forgot-password.ts";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@appstrate/db/password-policy";
import { renderResetPasswordPage, renderInvalidTokenPage } from "../../pages/reset-password.ts";
import { PLATFORM_DEFAULT_BRANDING } from "../../services/branding.ts";

const DEFAULT_PROPS = {
  branding: PLATFORM_DEFAULT_BRANDING,
  csrfToken: "tok_test",
  allowSignup: true,
};

describe("renderLoginPage", () => {
  it("escapes raw HTML characters from an error message", () => {
    const out = renderLoginPage({
      ...DEFAULT_PROPS,
      queryString: "?client_id=c1&state=x",
      error: `<img src=x onerror=alert(1)>`,
    }).value;
    expect(out).not.toContain(`<img src=x onerror=alert(1)>`);
    expect(out).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("escapes raw HTML characters from the query string", () => {
    const out = renderLoginPage({
      ...DEFAULT_PROPS,
      queryString: `?state=<x"y>&scope=openid`,
    }).value;
    expect(out).not.toContain(`<x"y>`);
    expect(out).toContain("&lt;x&quot;y&gt;");
    expect(out).toContain("&amp;scope=openid");
  });

  it("pre-fills the email field without breaking out of the attribute", () => {
    const out = renderLoginPage({
      ...DEFAULT_PROPS,
      queryString: "",
      email: `hack"><script>x()</script>`,
    }).value;
    expect(out).not.toContain(`<script>x()</script>`);
    expect(out).toContain("&quot;&gt;&lt;script&gt;x()&lt;/script&gt;");
  });

  it("locks the email field (readonly) and moves autofocus to password when lockEmail is set", () => {
    const out = renderLoginPage({
      ...DEFAULT_PROPS,
      queryString: "",
      email: "invited@acme.com",
      lockEmail: true,
    }).value;
    expect(out).toContain('value="invited@acme.com"');
    expect(out).toContain("readonly");
    // The locked field gives up autofocus; the only autofocus is on password.
    expect(out.match(/autofocus/g)).toHaveLength(1);
  });

  it("keeps the email field editable (no readonly) by default", () => {
    const out = renderLoginPage({
      ...DEFAULT_PROPS,
      queryString: "",
      email: "x@y.com",
    }).value;
    expect(out).not.toContain("readonly");
  });
});

describe("renderRegisterPage", () => {
  it("locks the email field (readonly) when lockEmail is set", () => {
    const out = renderRegisterPage({
      ...DEFAULT_PROPS,
      queryString: "",
      email: "invited@acme.com",
      lockEmail: true,
    }).value;
    expect(out).toContain('value="invited@acme.com"');
    expect(out).toContain("readonly");
  });

  it("keeps the email field editable (no readonly) by default", () => {
    const out = renderRegisterPage({
      ...DEFAULT_PROPS,
      queryString: "",
      email: "x@y.com",
    }).value;
    expect(out).not.toContain("readonly");
  });
});

describe("social sign-in buttons", () => {
  const NONE = { google: false, github: false, microsoft: false };

  it("renders a button per enabled provider, in order, and loads the helper script", () => {
    const out = renderLoginPage({
      ...DEFAULT_PROPS,
      queryString: "",
      socialProviders: { google: true, github: false, microsoft: true },
    }).value;
    expect(out).toContain('data-social-provider="google"');
    expect(out).not.toContain('data-social-provider="github"');
    expect(out).toContain('data-social-provider="microsoft"');
    expect(out).toContain("Continuer avec Microsoft");
    expect(out.indexOf('"google"')).toBeLessThan(out.indexOf('"microsoft"'));
    expect(out).toContain("<script src=");
  });

  it("renders the Microsoft button on the register page too", () => {
    const out = renderRegisterPage({
      ...DEFAULT_PROPS,
      queryString: "",
      socialProviders: { ...NONE, microsoft: true },
    }).value;
    expect(out).toContain('data-social-provider="microsoft"');
  });

  it("renders neither a button nor the script when no provider is enabled", () => {
    const out = renderLoginPage({ ...DEFAULT_PROPS, queryString: "", socialProviders: NONE }).value;
    expect(out).not.toContain("data-social-provider");
    expect(out).not.toContain("<script src=");
  });
});

describe("renderConsentPage", () => {
  it("escapes client name and scope list", () => {
    const out = renderConsentPage({
      ...DEFAULT_PROPS,
      clientName: `<img src=x>`,
      scopes: ["openid", "runs:read", `<evil>`],
      clientLevel: "space",
      mcpBound: false,
      selfRegistered: null,
      action: "/api/oauth/consent?state=x",
    }).value;
    expect(out).not.toContain(`<img src=x>`);
    expect(out).toContain("&lt;img src=x&gt;");
    // Unknown scopes fall back to the raw (escaped) value.
    expect(out).toContain("&lt;evil&gt;");
    // The two form actions echo the escaped URL back.
    expect(out).toContain('action="/api/oauth/consent?state=x"');
  });

  it("renders French labels for known permission-style scopes", () => {
    const out = renderConsentPage({
      ...DEFAULT_PROPS,
      clientName: "Acme",
      scopes: ["openid", "agents:run", "integrations:connect"],
      clientLevel: "space",
      mcpBound: false,
      selfRegistered: null,
      action: "/x",
    }).value;
    expect(out).toContain("Votre identité");
    expect(out).toContain("Lancer des agents pour vous");
    expect(out).toContain("Ajouter des connexions en votre nom");
  });

  it("introduces the scope list without naming the client a space", () => {
    const out = renderConsentPage({
      ...DEFAULT_PROPS,
      clientName: "Acme",
      scopes: ["openid"],
      clientLevel: "space",
      mcpBound: false,
      selfRegistered: null,
      action: "/x",
    }).value;
    expect(out).toContain("Accès demandé :");
    expect(out).not.toContain("Cette space");
  });

  // An operator's `instance` client: its token is the user, whatever its claim
  // names, so a list that stops at its scopes would read as a cap.
  it("warns that the scope list is not a cap for an operator's instance client", () => {
    const out = renderConsentPage({
      ...DEFAULT_PROPS,
      clientName: "Admin",
      scopes: ["openid"],
      clientLevel: "instance",
      mcpBound: false,
      selfRegistered: null,
      action: "/x",
    }).value;
    expect(out.replace(/\s+/g, " ")).toContain("elle agit avec vos propres droits");
  });

  it("says what the MCP scopes allow an operator's instance client bound to an MCP resource", () => {
    const page = (scopes: string[]) =>
      renderConsentPage({
        ...DEFAULT_PROPS,
        clientName: "Admin",
        scopes,
        clientLevel: "instance",
        mcpBound: true,
        selfRegistered: null,
        action: "/x",
      }).value.replace(/\s+/g, " ");
    expect(page(["openid", "mcp:read"])).toContain("Accès en lecture seule");
    expect(page(["mcp:read", "mcp:invoke"])).toContain("tout ce que votre rôle");
    expect(page(["openid"])).not.toContain('class="notice"');
  });

  const selfRegisteredPage = (
    selfRegistered: { clientId: string; redirectUri: string },
    scopes: string[] = ["mcp:read", "mcp:invoke"],
  ) =>
    renderConsentPage({
      ...DEFAULT_PROPS,
      clientName: "Claude Code",
      scopes,
      clientLevel: "instance",
      mcpBound: true,
      selfRegistered,
      action: "/x",
    }).value.replace(/\s+/g, " ");
  const DCR = { clientId: "kPzQwXyZ", redirectUri: "https://client.example/cb" };

  it("says what each MCP scope of a self-registered client allows", () => {
    const READ_ONLY = "Accès en lecture seule";
    const FULL = "tout ce que votre rôle vous permet d&#39;y faire";
    const read = selfRegisteredPage(DCR, ["openid", "mcp:read"]);
    expect(read).toContain(READ_ONLY);
    expect(read).not.toContain(FULL);
    const invoke = selfRegisteredPage(DCR);
    expect(invoke).toContain(FULL);
    expect(invoke).not.toContain(READ_ONLY);
    const neither = selfRegisteredPage(DCR, ["openid"]);
    expect(neither).not.toContain(READ_ONLY);
    expect(neither).not.toContain(FULL);
  });

  it("names the host the code goes to, in ASCII, and the metadata document's", () => {
    const dcr = selfRegisteredPage({
      ...DCR,
      redirectUri: "https://user@bücher.example:8443/cb?a=b",
    });
    expect(dcr).toContain("<dd>xn--bcher-kva.example</dd>");
    expect(dcr).not.toContain("Application publiée par");
    const cimd = selfRegisteredPage({ ...DCR, clientId: "https://publisher.example/client.json" });
    expect(cimd).toContain("<dt>Application publiée par</dt> <dd>publisher.example</dd>");
    expect(cimd).toContain("<dt>Accès transmis à</dt> <dd>client.example</dd>");
  });

  it.each([
    ["http://127.0.0.1:53692/cb", "127.0.0.1"],
    ["http://localhost/cb", "localhost"],
    ["http://[::1]:1/cb", "[::1]"],
    ["cursor://anysphere.cursor/cb", "cursor://anysphere.cursor"],
    ["com.example.app:/cb", "com.example.app:"],
  ])("warns that %s hands the code to a program of the device", (redirectUri, name) => {
    const out = selfRegisteredPage({ ...DCR, redirectUri });
    expect(out).toContain(`<dd>${name}</dd>`);
    expect(out).toContain('class="warning"');
  });

  it("does not warn about a host elsewhere", () => {
    expect(selfRegisteredPage(DCR)).not.toContain('class="warning"');
  });

  // `org` and `space` tokens DO carry the claim as a ceiling — the list is the
  // limit it looks like, so the notice would be a lie there.
  it.each(["org", "space"] as const)("omits that warning for a %s-level client", (level) => {
    const out = renderConsentPage({
      ...DEFAULT_PROPS,
      clientName: "Acme",
      scopes: ["openid", "runs:read"],
      clientLevel: level,
      mcpBound: false,
      selfRegistered: null,
      action: "/x",
    }).value;
    expect(out).not.toContain("vos propres droits");
  });
});

describe("page branding + CSRF", () => {
  const branding = {
    name: "Mon Workspace",
    logoUrl: "https://cdn.example.com/logo.png",
    primaryColor: "#22c55e",
    accentColor: "#16a34a",
    supportEmail: null,
    fromName: "Mon Workspace",
  } as const;

  it("login page shows branded header with logo + primary color in buttons", () => {
    const out = renderLoginPage({
      queryString: "?client_id=c1",
      branding,
      csrfToken: "tok_abcdef",
      allowSignup: true,
    }).value;
    expect(out).toContain('src="https://cdn.example.com/logo.png"');
    expect(out).toContain("Mon Workspace");
    expect(out).toContain("background: #22c55e");
    // Title reflects the branded name
    expect(out).toContain("<title>Connexion à Mon Workspace</title>");
  });

  it("login page injects CSRF hidden field", () => {
    const out = renderLoginPage({
      ...DEFAULT_PROPS,
      queryString: "",
      csrfToken: "tok_abcdef",
    }).value;
    expect(out).toContain('name="_csrf" value="tok_abcdef"');
  });

  it("consent page adds CSRF to both accept and deny forms", () => {
    const out = renderConsentPage({
      ...DEFAULT_PROPS,
      clientName: "Acme",
      scopes: ["openid"],
      clientLevel: "space",
      mcpBound: false,
      selfRegistered: null,
      action: "/api/oauth/consent",
      csrfToken: "tok_consent",
    }).value;
    const csrfMatches = out.match(/name="_csrf" value="tok_consent"/g);
    expect(csrfMatches).toHaveLength(2);
  });

  it("login page renders magic-link button when smtpEnabled is true", () => {
    const out = renderLoginPage({
      ...DEFAULT_PROPS,
      queryString: "?client_id=c1",
      smtpEnabled: true,
    }).value;
    expect(out).toContain("Recevoir un lien de connexion");
    expect(out).toContain("/api/oauth/magic-link?client_id=c1");
  });

  it("login page omits magic-link button when smtpEnabled is false", () => {
    const out = renderLoginPage({
      ...DEFAULT_PROPS,
      queryString: "?client_id=c1",
      smtpEnabled: false,
    }).value;
    expect(out).not.toContain("Recevoir un lien de connexion");
    expect(out).not.toContain("/api/oauth/magic-link");
  });

  it("login page points forgot-password link at the internal OIDC route", () => {
    const out = renderLoginPage({
      ...DEFAULT_PROPS,
      queryString: "?client_id=c1&state=x",
      smtpEnabled: true,
    }).value;
    expect(out).toContain("/api/oauth/forgot-password?client_id=c1&amp;state=x");
    expect(out).not.toContain('href="/forgot-password"');
  });

  it("consent page uses branded name in the body sentence", () => {
    const out = renderConsentPage({
      clientName: "Acme",
      scopes: ["openid"],
      clientLevel: "space",
      mcpBound: false,
      selfRegistered: null,
      action: "/x",
      branding,
      csrfToken: "tok_test",
    }).value;
    // Indentation is irrelevant — we only care that the branded name is
    // rendered in the consent body sentence ("votre compte {brand}.").
    expect(out.replace(/\s+/g, " ")).toContain("votre compte Mon Workspace.");
  });
});

describe("renderMagicLinkPage", () => {
  it("renders a form with email field and CSRF hidden input by default", () => {
    const out = renderMagicLinkPage({
      ...DEFAULT_PROPS,
      queryString: "?client_id=c1",
    }).value;
    expect(out).toContain('method="POST"');
    expect(out).toContain('action="/api/oauth/magic-link?client_id=c1"');
    expect(out).toContain('name="email"');
    expect(out).toContain('name="_csrf" value="tok_test"');
    expect(out).toContain("Envoyer le lien");
  });

  it("renders the sent confirmation when sent=true", () => {
    const out = renderMagicLinkPage({
      ...DEFAULT_PROPS,
      queryString: "?client_id=c1",
      email: "user@example.com",
      sent: true,
    }).value;
    expect(out).toContain("Vérifiez votre email");
    expect(out).toContain("user@example.com");
    expect(out).not.toContain('<input type="email"');
  });

  it("escapes malicious email values in the sent confirmation", () => {
    const out = renderMagicLinkPage({
      ...DEFAULT_PROPS,
      queryString: "",
      email: `<script>x()</script>`,
      sent: true,
    }).value;
    expect(out).not.toContain("<script>x()</script>");
    expect(out).toContain("&lt;script&gt;x()&lt;/script&gt;");
  });

  it("preserves the OAuth queryString in the back-to-login link", () => {
    const out = renderMagicLinkPage({
      ...DEFAULT_PROPS,
      queryString: "?client_id=c1&state=x",
    }).value;
    expect(out).toContain("/api/oauth/login?client_id=c1&amp;state=x");
  });
});

describe("renderForgotPasswordPage", () => {
  it("renders the form with email field by default", () => {
    const out = renderForgotPasswordPage({
      ...DEFAULT_PROPS,
      queryString: "?client_id=c1",
    }).value;
    expect(out).toContain('action="/api/oauth/forgot-password?client_id=c1"');
    expect(out).toContain('name="email"');
    expect(out).toContain('name="_csrf" value="tok_test"');
    expect(out).toContain("Envoyer le lien");
  });

  it("renders the sent confirmation when sent=true", () => {
    const out = renderForgotPasswordPage({
      ...DEFAULT_PROPS,
      queryString: "",
      email: "user@example.com",
      sent: true,
    }).value;
    expect(out).toContain("Vérifiez votre email");
    expect(out).toContain("user@example.com");
    expect(out).toContain("/api/oauth/login");
  });

  it("renders error messages escaped", () => {
    const out = renderForgotPasswordPage({
      ...DEFAULT_PROPS,
      queryString: "",
      error: `<img src=x onerror=alert(1)>`,
    }).value;
    expect(out).not.toContain(`<img src=x onerror=alert(1)>`);
    expect(out).toContain("&lt;img");
  });
});

describe("renderResetPasswordPage", () => {
  it("renders the form with both password fields and embeds the token", () => {
    const out = renderResetPasswordPage({
      ...DEFAULT_PROPS,
      queryString: "?client_id=c1",
      token: "tok_reset_abc",
    }).value;
    expect(out).toContain('action="/api/oauth/reset-password?client_id=c1"');
    expect(out).toContain('name="password"');
    expect(out).toContain('name="password_confirm"');
    expect(out).toContain('name="token" value="tok_reset_abc"');
    expect(out).toContain('name="_csrf" value="tok_test"');
  });

  // Both password inputs, not just the first: the confirm field had the min
  // and neither had the max, and a form whose two fields disagree about the
  // bound refuses the paste the user just made in the other one.
  it("stamps both bounds onto both password inputs", () => {
    const out = renderResetPasswordPage({
      ...DEFAULT_PROPS,
      queryString: "?client_id=c1",
      token: "tok",
    }).value;
    const min = (out.match(new RegExp(`minlength="${MIN_PASSWORD_LENGTH}"`, "g")) ?? []).length;
    const max = (out.match(new RegExp(`maxlength="${MAX_PASSWORD_LENGTH}"`, "g")) ?? []).length;
    expect(min).toBe(2);
    expect(max).toBe(2);
  });

  it("escapes tokens that contain HTML-unsafe characters", () => {
    const out = renderResetPasswordPage({
      ...DEFAULT_PROPS,
      queryString: "",
      token: `<"/>`,
    }).value;
    expect(out).not.toContain(`value="<"/>"`);
    expect(out).toContain("&lt;&quot;/&gt;");
  });

  it("renders success screen when success=true", () => {
    const out = renderResetPasswordPage({
      ...DEFAULT_PROPS,
      queryString: "?client_id=c1",
      token: "tok",
      success: true,
    }).value;
    expect(out).toContain("Mot de passe mis à jour");
    expect(out).toContain("/api/oauth/login?client_id=c1");
    expect(out).not.toContain('name="password"');
  });
});

describe("renderInvalidTokenPage", () => {
  it("links to forgot-password to request a new link", () => {
    const out = renderInvalidTokenPage({
      branding: PLATFORM_DEFAULT_BRANDING,
      queryString: "?client_id=c1",
    }).value;
    expect(out).toContain("Lien invalide");
    expect(out).toContain("/api/oauth/forgot-password?client_id=c1");
    expect(out).toContain("/api/oauth/login?client_id=c1");
  });
});
