// SPDX-License-Identifier: Apache-2.0

/**
 * An account that signed up without opening its invitation link is shown the
 * invitation where it would otherwise create an organization (open instance) or
 * wait for one (closed instance), and nothing changes for an account without one.
 */

import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type { PendingInvitation } from "../../../hooks/use-invitations.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { origin: "https://app.example.test" },
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
});

// The layout pulls in the theme store (paints `<html>` at import) and sonner (injects a
// `<style>` at import): a stub keeps both inert.
const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    documentElement: { classList: { add() {}, remove() {} } },
    querySelector: () => null,
    head: { appendChild() {} },
    createElement: () => ({ appendChild() {} }),
    createTextNode: () => ({}),
  },
});
afterAll(() => {
  if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
  else delete (globalThis as { document?: unknown }).document;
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
  token: "tok_acme",
  org_name: "Acme",
  role: "member",
  inviter_name: "Ada Lovelace",
};

/**
 * The page of a signed-in account with no organization, its invitations already
 * read (`undefined`: not read yet). A static render reads each store's INITIAL
 * state, hence the spy.
 */
function page(
  node: React.ReactElement,
  invitations: PendingInvitation[] | undefined,
  account: { emailVerified?: boolean; canCreateOrg?: boolean } = {},
): string {
  const qc = new QueryClient();
  qc.setQueryData(["orgs"], []);
  if (invitations) {
    qc.setQueryData(["get", "/api/me/invitations", {}], {
      object: "list",
      data: invitations,
      hasMore: false,
    });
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
    expect(html).toContain(settingsFr["orgSettings.roleMember"]);
    expect(html).toContain("Invitation de Ada Lovelace");
    expect(html).toContain('aria-label="Rejoindre Acme"');
    expect(html).toContain(settingsFr["onboarding.invitationsCreateOwn"]);
    expect(html).not.toContain(settingsFr["onboarding.createTitle"]);
  });

  it("counts several invitations and names no inviter it does not know", () => {
    const html = page(<OnboardingCreateStep />, [
      INVITATION,
      { token: "tok_globex", org_name: "Globex", role: "admin", inviter_name: null },
    ]);

    expect(html).toContain("Vous avez 2 invitations en attente");
    expect(html).toContain("Globex");
    expect(html.match(/Invitation de /g)).toHaveLength(1);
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
  });

  it("asks nothing for an unverified address and shows the form at once", () => {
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
    expect(html).not.toContain(settingsFr["onboarding.invitationsCreateOwn"]);
    expect(html).not.toContain(settingsFr["onboarding.waitingTitle"]);
    expect(html).toContain(settingsFr["onboarding.waitingLogout"]);
  });

  it("keeps waiting when no invitation is pending", () => {
    const html = page(<OnboardingWaitingStep />, [], { canCreateOrg: false });

    expect(html).toContain(settingsFr["onboarding.waitingTitle"]);
    expect(html).toContain("new@example.test");
  });
});
