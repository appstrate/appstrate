// SPDX-License-Identifier: Apache-2.0

/**
 * A Découvrir card's footer control: « Gérer l'accès… », checked when the package runs in a space,
 * the same whatever scope the reader last worked in (the catalogue is an organization page); the
 * check alone for a reader the dialog is not open to; nothing when neither.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { CatalogueCardAccess } = await import("../catalogue-card-access.tsx");
const { render } = await import("../../test/render.tsx");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { authStore } = await import("../../stores/auth-store.ts");
const { rememberedScopeKey, scopeMemoryStore } = await import("../../stores/scope-memory-store.ts");
const i18nModule = await import("../../i18n.ts");
const settingsFr = (await import("../../locales/fr/settings.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

type Props = Parameters<typeof CatalogueCardAccess>[0];

const MANAGE = settingsFr["packages.access"];
const ACTIVE = settingsFr["catalogue.activeSomewhere"];

/** The control rendered on the catalogue's address, the reader having last worked in `scope`. */
function slotUnder(scope: "spc_a" | "all" | null, props: Props) {
  const key = rememberedScopeKey("u_1", "org_1");
  const mocks = [
    spyOn(orgSlugStore, "getInitialState").mockReturnValue({ ids: { acme: "org_1" } }),
    spyOn(authStore, "getInitialState").mockReturnValue({
      ...authStore.getInitialState(),
      user: { id: "u_1", email: "u@example.test", emailVerified: true },
    }),
    spyOn(scopeMemoryStore, "getInitialState").mockReturnValue({
      ...scopeMemoryStore.getInitialState(),
      lastScope: scope ? { [key]: scope } : {},
      lastSpace: { [key]: "spc_a" },
    }),
  ];
  try {
    return render(<CatalogueCardAccess {...props} />, {
      initialEntries: ["/o/acme/catalogue/integration"],
    });
  } finally {
    for (const mock of mocks) mock.mockRestore();
  }
}

const slot = (props: Props) => slotUnder(null, props);

/** The control's click handler, to fire it without a DOM. */
function clickOf(props: Props) {
  let onClick: (() => void) | undefined;
  function Probe() {
    onClick = (CatalogueCardAccess(props) as { props: { onClick: () => void } }).props.onClick;
    return null;
  }
  render(<Probe />);
  return onClick!;
}

describe("a Découvrir card's footer control", () => {
  it("draws the same single control under every remembered scope", () => {
    for (const active of [true, false]) {
      const props = { active, onOpenAudience: () => {} };
      const space = slotUnder("spc_a", props);
      const all = slotUnder("all", props);
      const none = slotUnder(null, props);
      expect(all).toBe(space);
      expect(none).toBe(space);
      expect(space.match(/<button/g)).toHaveLength(1);
      expect(space).toContain(MANAGE);
      expect(space).not.toContain("page-space-picker");
      expect(space).not.toContain("Ajouter");
    }
  });

  it("opens « Accès » on a click", () => {
    let opened = 0;
    clickOf({ active: false, onOpenAudience: () => (opened += 1) })();
    expect(opened).toBe(1);
  });

  it("checks it when it runs in at least one space, and says nothing else", () => {
    const on = slot({ active: true, onOpenAudience: () => {} });
    expect(on).toContain("text-success");
    expect(on.replace(/<[^>]*>/g, "")).toBe(MANAGE + ACTIVE);
    const off = slot({ active: false, onOpenAudience: () => {} });
    expect(off).not.toContain(ACTIVE);
    expect(off).not.toContain("text-success");
  });

  it("draws the check alone for a reader the dialog is not open to, else nothing", () => {
    const html = slot({ active: true });
    expect(html).toContain(ACTIVE);
    expect(html).not.toContain("<button");
    expect(slot({ active: false })).toBe("");
  });
});
