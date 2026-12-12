// SPDX-License-Identifier: Apache-2.0

/**
 * An account that signed up without opening its invitation link is shown the
 * invitation where it would otherwise create an organization (open instance) or
 * wait for one (closed instance), and nothing changes for an account without one.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installThemeEnv } from "../../../test/theme-env.ts";
import type { PendingInvitation } from "../../../hooks/use-invitations.ts";

installThemeEnv({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { origin: "https://app.example.test" },
});

const { OnboardingCreateStep } = await import("../create-step.tsx");
const { OnboardingWaitingStep } = await import("../waiting-step.tsx");
const { render } = await import("../../../test/render.tsx");
const i18nModule = await import("../../../i18n.ts");
const settingsFr = (await import("../../../locales/fr/settings.json")).default;
const { authStore } = await import("../../../stores/auth-store.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const INVITATION: PendingInvitation = {
  id: "inv_acme",
  expiresAt: "2026-12-18T10:00:00Z",
  org: { id: "org_acme", name: "Acme", icon: "emoji:🚀", color: null },
  role: "member",
  inviter_name: "Ada Lovelace",
};

const INVITATIONS_KEY = ["get", "/api/me/invitations", {}];

/**
 * The page of a signed-in account with no organization, its invitations already
 * read (`undefined`: not read yet, `"refused"`: the read failed). A static
 * render reads each store's INITIAL state, hence the spy.
 */
function page(
  node: React.ReactElement,
  invitations: PendingInvitation[] | "refused" | undefined,
  account: { emailVerified?: boolean; canCreateOrg?: boolean } = {},
): string {
  // A static render never fetches: a failed read stays failed instead of reading as pending.
  const qc = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  qc.setQueryData(["orgs"], []);
  if (invitations === "refused") {
    const query = qc.getQueryCache().build(qc, { queryKey: INVITATIONS_KEY });
    query.setState({ ...query.state, status: "error", error: new Error("offline") });
  } else if (invitations) {
    qc.setQueryData(INVITATIONS_KEY, { object: "list", data: invitations, hasMore: false });
  }
  const spy = spyOn(authStore, "getInitialState").mockReturnValue({
    user: {
      id: "usr_1",
      email: "new@example.test",
      name: "New",
      emailVerified: account.emailVerified ?? true,
    },
    profile: {
      id: "usr_1",
      displayName: "New",
      language: "fr",
      canCreateOrg: account.canCreateOrg ?? true,
    },
    loading: false,
    signedOutOnPurpose: false,
  });
  try {
    return render(node, { queryClient: qc });
  } finally {
    spy.mockRestore();
  }
}

describe("org creation step of an account with no organization", () => {
  it("shows a pending invitation in place of the form, with the way to create instead", () => {
    const html = page(<OnboardingCreateStep />, [INVITATION]);

    expect(html).toContain(settingsFr["onboarding.invitationsTitle_one"]);
    expect(html).toContain("Acme");
    // The organization is drawn as everywhere else: its own icon.
    expect(html).toContain("🚀");
    expect(html).toContain(settingsFr["orgSettings.roleMember"]);
    expect(html).toContain("Ada Lovelace vous invite");
    expect(html).toContain('aria-label="Rejoindre Acme"');
    expect(html).toContain(settingsFr["onboarding.invitationsCreateOwn"]);
    // Declining comes first, quieter than joining; both are a thumb's height on touch.
    const decline = html.match(/<button[^>]*aria-label="Refuser l’invitation de Acme"[^>]*>/)?.[0];
    const join = html.match(/<button[^>]*aria-label="Rejoindre Acme"[^>]*>/)?.[0];
    expect(html.indexOf(decline!)).toBeLessThan(html.indexOf(join!));
    expect(decline).not.toContain("bg-primary");
    expect(join).toContain("bg-primary");
    for (const button of [decline!, join!]) expect(button).toMatch(/[" ]h-11[" ]/);
    expect(html).not.toContain(settingsFr["onboarding.createTitle"]);
    // Inside the onboarding frame, as the skeleton before it and the form after it,
    // without the frame's Back/Next row: the list is what moves on.
    expect(html).toContain("Étape 1 sur");
    expect(html).not.toContain("border-t pt-4");
  });

  it("counts several invitations and names no inviter it does not know", () => {
    const html = page(<OnboardingCreateStep />, [
      INVITATION,
      {
        id: "inv_globex",
        expiresAt: "2026-12-18T10:00:00Z",
        org: { id: "org_globex", name: "Globex", icon: null, color: null },
        role: "admin",
        inviter_name: null,
      },
    ]);

    expect(html).toContain("Vous avez 2 invitations en attente");
    expect(html).toContain("Globex");
    expect(html.match(/ vous invite/g)).toHaveLength(1);
  });

  it("shows the form when no invitation is pending", () => {
    const html = page(<OnboardingCreateStep />, []);

    expect(html).toContain(settingsFr["onboarding.createTitle"]);
    expect(html).toContain('id="org-name"');
    expect(html).not.toContain(settingsFr["onboarding.invitationsCreateOwn"]);
  });

  it("holds the form back while the invitations of a verified address are read", () => {
    const html = page(<OnboardingCreateStep />, undefined);

    expect(html).toContain("animate-pulse");
    expect(html).not.toContain('id="org-name"');
    // Neither heading is known yet: none is drawn from a default.
    expect(html).not.toContain(settingsFr["onboarding.createTitle"]);
    expect(html).toContain("Étape 1 sur");
    // The form's frame: its field as a box, its « Créer » not yet usable.
    expect(html).toContain("h-10 w-full");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Créer/);
  });

  it("shows the form when the invitations cannot be read, and says so with a way to retry", () => {
    const html = page(<OnboardingCreateStep />, "refused");

    expect(html).toContain('id="org-name"');
    expect(html).toContain(settingsFr["onboarding.invitationsLoadError"]);
    expect(html).toContain("Réessayer");
  });

  it("shows the form at once to an unverified address, whose invitations are not read", () => {
    const html = page(<OnboardingCreateStep />, undefined, { emailVerified: false });

    expect(html).toContain('id="org-name"');
    expect(html).not.toContain("animate-pulse");
  });
});

describe("waiting screen of a closed instance", () => {
  it("shows a pending invitation, without offering to create an organization", () => {
    const html = page(<OnboardingWaitingStep />, [INVITATION], { canCreateOrg: false });

    expect(html).toContain(settingsFr["onboarding.invitationsTitle_one"]);
    expect(html).toContain('aria-label="Rejoindre Acme"');
    expect(html).toContain('aria-label="Refuser l’invitation de Acme"');
    expect(html).not.toContain(settingsFr["onboarding.invitationsCreateOwn"]);
    expect(html).not.toContain(settingsFr["onboarding.waitingTitle"]);
    expect(html).toContain(settingsFr["onboarding.logout"]);
  });

  it("keeps the account and the way out on screen while the invitations are read", () => {
    const html = page(<OnboardingWaitingStep />, undefined, { canCreateOrg: false });

    expect(html).toContain("animate-pulse");
    expect(html).not.toContain(settingsFr["onboarding.waitingTitle"]);
    expect(html).toContain("new@example.test");
    expect(html).toContain(settingsFr["onboarding.logout"]);
  });

  it("keeps waiting when the invitations cannot be read, and says so with a way to retry", () => {
    const html = page(<OnboardingWaitingStep />, "refused", { canCreateOrg: false });

    expect(html).toContain(settingsFr["onboarding.waitingTitle"]);
    expect(html).toContain(settingsFr["onboarding.invitationsLoadError"]);
    expect(html).toContain("Réessayer");
  });

  it("keeps waiting when no invitation is pending", () => {
    const html = page(<OnboardingWaitingStep />, [], { canCreateOrg: false });

    expect(html).toContain(settingsFr["onboarding.waitingTitle"]);
    expect(html).toContain("new@example.test");
  });
});
