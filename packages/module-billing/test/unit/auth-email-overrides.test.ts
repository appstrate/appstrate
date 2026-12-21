// SPDX-License-Identifier: Apache-2.0

/**
 * The four platform email templates this module overrides (`emailOverrides`).
 * Every one of them carries a single-use credential in its link, so the
 * assertion that matters is escaping: the URL must reach the reader intact.
 */

import { describe, expect, it } from "bun:test";
import { renderBillingVerificationEmail } from "../../src/emails/templates/verification.ts";
import { renderBillingInvitationEmail } from "../../src/emails/templates/invitation.ts";
import { renderBillingMagicLinkEmail } from "../../src/emails/templates/magic-link.ts";
import { renderBillingResetPasswordEmail } from "../../src/emails/templates/reset-password.ts";
import type { RenderedEmail, SupportedLocale } from "../../src/emails/types.ts";

// The `&` is what makes the escaping assertion discriminate: an unescaped body
// would contain this string verbatim, an escaped one contains `&amp;`.
const URL_WITH_AMPERSAND = "https://app.example.com/auth?token=abc123&callback=%2Fspaces";
const ESCAPED_URL = "https://app.example.com/auth?token=abc123&amp;callback=%2Fspaces";

const LOCALES: readonly SupportedLocale[] = ["fr", "en"];

const renderers: Record<string, (locale: SupportedLocale) => RenderedEmail> = {
  verification: (locale) =>
    renderBillingVerificationEmail({
      user: { name: "Ada", email: "ada@example.com" },
      url: URL_WITH_AMPERSAND,
      expiresInMinutes: 60,
      locale,
    }),
  invitation: (locale) =>
    renderBillingInvitationEmail({
      email: "ada@example.com",
      inviteUrl: URL_WITH_AMPERSAND,
      orgName: "Acme Corp",
      inviterName: "Grace",
      role: "member",
      locale,
    }),
  "magic-link": (locale) =>
    renderBillingMagicLinkEmail({
      email: "ada@example.com",
      url: URL_WITH_AMPERSAND,
      expiresInMinutes: 15,
      locale,
    }),
  "reset-password": (locale) =>
    renderBillingResetPasswordEmail({
      email: "ada@example.com",
      url: URL_WITH_AMPERSAND,
      expiresInMinutes: 60,
      locale,
    }),
};

describe("billing platform email overrides", () => {
  for (const [name, render] of Object.entries(renderers)) {
    describe(name, () => {
      for (const locale of LOCALES) {
        it(`renders a subject and an escaped link in ${locale}`, () => {
          const result = render(locale);

          expect(result.subject.length).toBeGreaterThan(0);
          expect(result.subject).not.toMatch(/[\r\n]/);
          expect(result.html).toContain("<!DOCTYPE html");
          expect(result.html).toContain(`<html lang="${locale}"`);

          // The fallback line renders the URL as text, so it must be escaped.
          expect(result.html).toContain(ESCAPED_URL);
          // And the CTA must still link to the URL itself.
          expect(result.html).toContain(`href="${URL_WITH_AMPERSAND}"`);
        });
      }

      it("renders different copy per locale", () => {
        expect(render("fr").subject).not.toBe(render("en").subject);
      });
    });
  }

  it("names the invited role as the dashboard does", () => {
    expect(renderers.invitation!("fr").html).toContain(">Utilisateur standard</strong>");
    expect(renderers.invitation!("en").html).toContain(">Standard user</strong>");
  });

  it("states how long each expiring link stays valid", () => {
    expect(renderers.verification!("fr").html).toContain("Ce lien expire dans 1 heure.");
    expect(renderers["magic-link"]!("en").html).toContain("This link expires in 15 minutes.");
    expect(renderers["reset-password"]!("fr").html).toContain("Ce lien expire dans 1 heure.");
  });

  // The same template verifies a new address after an email change, so it
  // must not greet an existing user as if they had just signed up.
  it("verification does not assume the recipient just signed up", () => {
    for (const locale of LOCALES) {
      const { html } = renderers.verification!(locale);
      expect(html).not.toMatch(
        /Bienvenue|Welcome|créé de compte|create an account|vos agents|your agents/,
      );
    }
  });
});
