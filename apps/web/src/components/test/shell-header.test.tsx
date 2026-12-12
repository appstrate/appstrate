// SPDX-License-Identifier: Apache-2.0

/**
 * The shells' one header (`ShellHeader`), drawn by all four. In the Work shell (`WorkHeader`), one
 * for every product and format: while the sidebar is off screen it opens from one control (a burger and the organization's and the space's avatars, no names). Below
 * `md` the bell is the drawer's, and that control carries its unread dot, as it carries the dot
 * of an invitation waiting in the switcher the sidebar holds.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }),
});

// The profile menu pulls in the theme store (paints `<html>` at import) and sonner (injects a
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

const { renderInSpace, memberSpaceClient, testSpace } = await import("../../test/space-context.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { WorkHeader } = await import("../app-shell.tsx");
const { ShellHeader } = await import("../shell-header.tsx");
const { render: renderAt } = await import("../../test/render.tsx");
const { ShellFrameProvider } = await import("../shell-header-slots.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

/** The header in spc_a, with `unreadNotifications` waiting behind the bell and `invitations` in the switcher. */
function render({
  unreadNotifications = 0,
  invitations = 0,
}: { unreadNotifications?: number; invitations?: number } = {}) {
  const queryClient = memberSpaceClient([testSpace("spc_a", ["runs:read"], "Sales")]);
  queryClient.setQueryData(
    [
      "get",
      "/api/notifications/unread-count",
      { params: { header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" } } },
    ],
    { count: unreadNotifications },
  );
  queryClient.setQueryData(["get", "/api/me/invitations", {}], {
    object: "list",
    hasMore: false,
    data: Array.from({ length: invitations }, (_, i) => ({
      id: `inv_${i}`,
      expiresAt: "2026-12-18T10:00:00Z",
      org: { id: `org_inv_${i}`, name: `Invitante ${i}`, icon: null, color: null },
      role: "member",
      inviter_name: null,
    })),
  });
  return renderInSpace(
    <SidebarProvider>
      <ShellFrameProvider>
        <WorkHeader />
      </ShellFrameProvider>
    </SidebarProvider>,
    { queryClient, spanning: false },
  );
}

/** The header as a phone draws it (`useIsMobile` reads the window's width). */
function renderOnPhone(options?: Parameters<typeof render>[0]) {
  const win = window as unknown as { innerWidth?: number };
  win.innerWidth = 390;
  try {
    return render(options);
  } finally {
    delete win.innerWidth;
  }
}

const openerOf = (html: string) =>
  html.match(/<button[^>]*data-testid="sidebar-opener"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";

describe("the shells' header", () => {
  it("draws outside the sidebar, its leading control the shell's, no bell outside an organization", () => {
    const html = renderAt(
      <ShellFrameProvider>
        <ShellHeader leading={<a data-testid="brand" href="/" />} />
      </ShellFrameProvider>,
      { initialEntries: ["/login"] },
    );
    expect(html.match(/<header/g)).toHaveLength(1);
    expect(html).toContain('data-testid="brand"');
    expect(html).not.toContain('aria-label="Notifications"');
  });

  it("gives a title block row two's full width on a phone, its controls a row of their own under it", () => {
    const html = renderAt(
      <ShellFrameProvider>
        <ShellHeader />
      </ShellFrameProvider>,
      { initialEntries: ["/login"] },
    );
    const classOf = (marker: string) =>
      html
        .match(new RegExp(`<div[^>]* ${marker}="[^"]*"[^>]*>`))?.[0]
        .match(/class="([^"]*)"/)?.[1] ?? "";
    const WITH_LEAD = "group-has-[[data-header-lead]:not(:empty)]/header";
    expect(classOf("data-header-lead").split(" ")).toContain("max-md:col-span-3");
    const actions = classOf("data-header-actions").split(" ");
    // Below `md`: row three, across the band, from its start, wrapping.
    for (const rule of [
      "row-start-3",
      "col-start-1",
      "col-span-3",
      "justify-self-start",
      "flex-wrap",
    ])
      expect(actions).toContain(`max-md:${WITH_LEAD}:${rule}`);
    // From `md` up: row two's right end, level with the title.
    for (const rule of ["row-start-2", "col-span-2", "justify-self-end"])
      expect(actions).toContain(`md:${WITH_LEAD}:${rule}`);
  });
});

describe("the Work shell's header", () => {
  it("opens the sidebar from one control on a phone, named with where the user stands", () => {
    const html = render();
    expect(html.match(/<header/g)).toHaveLength(1);
    const opener = html.match(/<button[^>]*data-testid="sidebar-opener"[^>]*>/)?.[0] ?? "";
    // Below md only while the desktop sidebar is open; 44 px on touch.
    expect(opener).toMatch(/class="[^"]*md:hidden/);
    expect(opener).toContain("h-11");
    expect(opener).toMatch(/aria-label="Afficher ou masquer le menu latéral \(Acme, [^"]+\)"/);
    // The avatars are stacked as in the sidebar's switcher: the space's is a badge on the corner of
    // the organization's, not a second tile beside it.
    expect(html).toContain("absolute -right-1 -bottom-1 size-4");
  });

  it("keeps the bell in the header from md up only: below, the drawer holds it", () => {
    const bell = render().match(/<button[^>]*aria-label="Notifications"[^>]*>/)?.[0] ?? "";
    expect(bell).toMatch(/class="[^"]*max-md:hidden/);
  });

  it("puts a dot on the burger for unread notifications on a phone, and says how many", () => {
    const opener = openerOf(renderOnPhone({ unreadNotifications: 2 }));
    expect(opener).toMatch(/aria-label="[^"]*, 2 notifications non lues"/);
    expect(opener).toContain("bg-destructive");
  });

  it("leaves the notifications to the bell where the header shows it", () => {
    const opener = openerOf(render({ unreadNotifications: 2 }));
    expect(opener).not.toContain("notification");
    expect(opener).not.toContain("bg-destructive");
  });

  it("puts a dot on the burger for a pending invitation, on every format, and says how many", () => {
    for (const opener of [
      openerOf(render({ invitations: 1 })),
      openerOf(renderOnPhone({ invitations: 1 })),
    ]) {
      expect(opener).toMatch(/aria-label="[^"]*, 1 invitation en attente"/);
      expect(opener).toContain("bg-destructive");
    }
  });

  it("draws no dot on a phone with nothing unread", () => {
    expect(openerOf(renderOnPhone())).not.toContain("bg-destructive");
  });
});
