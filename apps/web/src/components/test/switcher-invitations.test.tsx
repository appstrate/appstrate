// SPDX-License-Identifier: Apache-2.0

/**
 * An account that already has an organization finds the invitations sent to its address in the
 * switcher: a dot and a count on the closed control, a section under its organizations in the
 * panel. Nothing is drawn, and for an unverified address nothing is read, when none waits.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import { installFakeStorage } from "../../test/fake-storage.ts";
import type { PendingInvitation } from "../../hooks/use-invitations.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { OrgSwitcher, SwitcherInvitations } = await import("../org-switcher.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { render } = await import("../../test/render.tsx");
const { authStore } = await import("../../stores/auth-store.ts");
const { removeOrgScopedQueries } = await import("../../lib/query-keys.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const GLOBEX: PendingInvitation = {
  id: "inv_globex",
  expiresAt: "2026-12-18T10:00:00Z",
  org: { id: "org_globex", name: "Globex", icon: "emoji:🌍", color: null },
  role: "admin",
  inviter_name: "Ada Lovelace",
};
const INITECH: PendingInvitation = {
  id: "inv_initech",
  expiresAt: "2026-12-18T10:00:00Z",
  org: { id: "org_initech", name: "Initech", icon: null, color: null },
  role: "guest",
  inviter_name: null,
};

/** A member of Acme, in spc_a, with `invitations` already read (`undefined`: not read yet). */
function client(invitations: PendingInvitation[] | undefined) {
  const queryClient = memberSpaceClient([testSpace("spc_a", [])]);
  if (invitations) {
    queryClient.setQueryData(["get", "/api/me/invitations", {}], {
      object: "list",
      hasMore: false,
      data: invitations,
    });
  }
  return queryClient;
}

const trigger = (invitations: PendingInvitation[] | undefined) =>
  renderInSpace(
    <SidebarProvider>
      <OrgSwitcher />
    </SidebarProvider>,
    { queryClient: client(invitations), overview: false },
  );

const section = (invitations: PendingInvitation[] | undefined, query = "") =>
  renderInSpace(<SwitcherInvitations query={query} onJoined={() => {}} />, {
    queryClient: client(invitations),
    overview: false,
  });

describe("the closed switcher", () => {
  it("carries a dot and counts the invitations in its accessible name", () => {
    const html = trigger([GLOBEX, INITECH]);

    expect(html).toContain("(actuel : Acme, Atelier), 2 invitations en attente");
    expect(html).toContain("bg-destructive");
  });

  it("is unchanged when no invitation waits, read or not", () => {
    for (const html of [trigger([]), trigger(undefined)]) {
      expect(html).toContain('(actuel : Acme, Atelier)"');
      expect(html).not.toContain("bg-destructive");
    }
  });

  it("keeps its invitations across an organization switch, which drops what the organization answered", () => {
    const queryClient = client([GLOBEX]);
    const orgScoped = ["get", "/api/models", { params: { header: { "X-Org-Id": "org_1" } } }];
    queryClient.setQueryData(orgScoped, { object: "list", data: [] });

    removeOrgScopedQueries(queryClient);

    expect(queryClient.getQueryData(orgScoped)).toBeUndefined();
    expect(queryClient.getQueryData(["get", "/api/me/invitations", {}])).toBeDefined();
  });
});

describe("the switcher's invitations", () => {
  it("draws an invitation as its organization, the role offered, who sent it and the way to join", () => {
    const html = section([GLOBEX]);

    expect(html).toContain("Invitations");
    expect(html).toContain("🌍");
    expect(html).toContain("Globex");
    // On screen, not in a tooltip: a phone has no hover.
    expect(html).toContain("Administrateur · Ada Lovelace vous invite");
    expect(html).not.toContain("title=");
    expect(html).toContain('aria-label="Rejoindre Globex"');
  });

  it("offers to decline before joining, as the quieter action, both a thumb's height on touch", () => {
    const html = section([GLOBEX]);

    const decline = html.match(
      /<button[^>]*aria-label="Refuser l’invitation de Globex"[^>]*>/,
    )?.[0];
    const join = html.match(/<button[^>]*aria-label="Rejoindre Globex"[^>]*>/)?.[0];
    expect(decline).toBeDefined();
    expect(join).toBeDefined();
    expect(html.indexOf(decline!)).toBeLessThan(html.indexOf(join!));
    expect(html).toContain(">Refuser</button>");
    expect(decline).toContain("hover:bg-accent");
    expect(decline).not.toContain("border-input");
    expect(join).toContain("border-input");
    for (const button of [decline!, join!]) {
      expect(button).toMatch(/[" ]h-11[" ]/);
      expect(button).toContain("desktop-pointer:h-7");
      expect(button).not.toContain('disabled=""');
    }
  });

  it("lists each one, and names no inviter it does not know", () => {
    const html = section([GLOBEX, INITECH]);

    expect(html.match(/aria-label="Rejoindre /g)).toHaveLength(2);
    expect(html.match(/aria-label="Refuser l’invitation de /g)).toHaveLength(2);
    expect(html).toContain(">Invité<");
    expect(html.match(/ vous invite/g)).toHaveLength(1);
  });

  it("follows the panel's search, and draws nothing once it matches none", () => {
    expect(section([GLOBEX, INITECH], "init")).not.toContain("Globex");
    expect(section([GLOBEX, INITECH], "init")).toContain("Initech");
    expect(section([GLOBEX, INITECH], "zzz")).toBe("");
  });

  it("draws nothing when no invitation waits, read or not", () => {
    expect(section([])).toBe("");
    expect(section(undefined)).toBe("");
  });

  it("reads nothing for an unverified address", () => {
    const queryClient = client(undefined);
    const spy = spyOn(authStore, "getInitialState").mockReturnValue({
      ...authStore.getInitialState(),
      user: { id: "u_1", email: "u@example.test", emailVerified: false },
    });
    try {
      expect(render(<SwitcherInvitations query="" onJoined={() => {}} />, { queryClient })).toBe(
        "",
      );
    } finally {
      spy.mockRestore();
    }
    const [query] = queryClient
      .getQueryCache()
      .findAll({ queryKey: ["get", "/api/me/invitations"] });
    expect((query?.options as { enabled?: unknown }).enabled).toBe(false);
  });
});
