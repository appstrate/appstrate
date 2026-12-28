// SPDX-License-Identifier: Apache-2.0

/** A page's side panel, docked in the shell or in a sheet: its room, its sizes, its band and its focus. */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { act, Profiler, useState, type ReactNode } from "react";
import {
  elementsOf,
  installPlainDocument,
  propsOf,
  type Drawn,
} from "../../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";
import type { PanelFrame } from "../panel-frame.ts";

const container = installPlainDocument();
let wide = true;
installSpaStorage({
  matchMedia: () => ({ matches: wide, addEventListener() {}, removeEventListener() {} }),
});

const { TooltipProvider } = await import("@appstrate/ui/components/tooltip");
const { Sheet, SheetContent } = await import("@appstrate/ui/components/sheet");
const { LOCAL_STORAGE_KEYS } = await import("@appstrate/ui/local-storage");
const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { mountNode, nameOf } = await import("../../../test/mount-node.tsx");
const { usePageCovered } = await import("../../../hooks/use-page-covered.ts");
const { HeaderSlotOutlet, ShellFrameProvider, ShellHeaderActions } =
  await import("../../shell-header-slots.tsx");
const { PanelContent } = await import("../panel-content.tsx");
const { PanelFrameProvider, usePanelFrame } = await import("../panel-frame.ts");
const { createPanelWidth } = await import("../panel-width.ts");
const { SidePanel } = await import("../side-panel.tsx");
const { SidePanelToggle } = await import("../side-panel-toggle.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const width = createPanelWidth(LOCAL_STORAGE_KEYS.chatPanelWidth, 440);

/** What the plain document lacks: ids, and a focus, which nothing `inert` or gone has. */
let focused: Drawn | null = null;
let root: HTMLElement;
const inert = (node: Drawn | null): boolean =>
  !!node && (!!node.attributes?.has("inert") || inert(node.parentNode as Drawn | null));
beforeEach(() => {
  focused = null;
});
beforeAll(() => {
  const { document } = globalThis;
  Object.defineProperty(document, "activeElement", {
    configurable: true,
    get: () => (focused && root.contains(focused) && !inert(focused) ? focused : null),
  });
  const create = document.createElement.bind(document);
  Object.assign(document, {
    getElementById: (id: string) =>
      elementsOf(root).find((node) => node.attributes.get("id") === id) ?? null,
    createElement: (name: string) => {
      const node = create(name) as unknown as Drawn;
      return Object.assign(node, { focus: () => (focused = inert(node) ? focused : node) });
    },
  });
});

interface SheetProps {
  open: boolean;
  onOpenChangeComplete: (open: boolean) => void;
}
interface ContentProps {
  finalFocus: () => unknown;
  still: boolean;
}
interface Framed {
  value: PanelFrame;
}

let leave = () => {};
afterEach(() => {
  act(() => width.store.getState().commit(null));
  leave();
  wide = true;
});

const pageInert = () =>
  elementsOf(root)
    .find(({ tagName }) => tagName === "MAIN")!
    .attributes.has("inert");

/** How often the page and the panel's content rendered, and whether `reachPage` found the page in reach. */
const seen = { page: 0, content: 0, reached: [] as boolean[] };

function Page() {
  const covered = usePageCovered();
  return (
    <main inert={covered}>
      <HeaderSlotOutlet slot="actions" />
    </main>
  );
}

function Content() {
  const frame = usePanelFrame();
  return (
    <>
      <PanelContent
        label="Panneau"
        tabs={[
          { id: "one", label: "Un", count: 3 },
          { id: "two", label: "Deux" },
        ]}
        tab="one"
        onTabChange={() => {}}
        pages={[]}
        pageKey={String}
        renderPage={() => null}
        onBack={() => {}}
      >
        <p>Contenu</p>
      </PanelContent>
      <button onClick={() => frame!.reachPage(() => seen.reached.push(!pageInert()))}>Voir</button>
    </>
  );
}

const counting = (what: "page" | "content", node: ReactNode) => (
  <Profiler id={what} onRender={() => void (seen[what] += 1)}>
    {node}
  </Profiler>
);

const CONTENT = counting("content", <Content />);

function Harness({ initiallyOpen }: { initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [enlarged, setEnlarged] = useState(false);
  return (
    <>
      <ShellHeaderActions>
        <SidePanelToggle panelId="p" open={open} label="Afficher" onOpen={() => setOpen(true)} />
      </ShellHeaderActions>
      <SidePanel
        id="p"
        label="Panneau"
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setEnlarged(false);
        }}
        enlarged={enlarged}
        onEnlargedChange={setEnlarged}
        subject="Run #36"
        width={width}
      >
        {CONTENT}
      </SidePanel>
    </>
  );
}

/** A page's route, and the way to another page. */
function Route({ initiallyOpen }: { initiallyOpen: boolean }) {
  const [here, setHere] = useState(true);
  return (
    <>
      <a onClick={() => setHere(false)}>Ailleurs</a>
      {here ? <Harness initiallyOpen={initiallyOpen} /> : null}
    </>
  );
}

async function mount(initiallyOpen = false) {
  root = container();
  const page = await mountNode(
    root,
    <TooltipProvider>
      <ShellFrameProvider>
        {counting("page", <Page />)}
        <HeaderSlotOutlet slot="panel" data-outlet="" />
        <Route initiallyOpen={initiallyOpen} />
      </ShellFrameProvider>
    </TooltipProvider>,
    [],
  );
  leave = () => {
    page.unmount();
    leave = () => {};
  };
  const find = (tag: string) => page.elements().find(({ tagName }) => tagName === tag)!;
  const panel = () => find("ASIDE");
  return {
    ...page,
    quit: () => act(async () => propsOf(find("A")).onClick()),
    panel,
    widthOf: (node: Drawn) => (node.style as unknown as Record<string, string>).width,
    /** The room the page leaves it, beside it in the shell's slot. */
    room: () => panel().parentNode!.childNodes[0] as Drawn,
    handle: () =>
      page
        .elements()
        .find((node) => node.attributes.has("aria-controls") && node.tagName === "DIV"),
    /** As a pointer does: the focus goes to the button, then it is pressed. */
    press: async (label: string) => {
      page
        .buttons()
        .find((button) => nameOf(button) === label)!
        .focus();
      await page.press(label);
    },
  };
}

describe("docked", () => {
  it("takes no room and no press while closed, and is opened from its button, gone while it is open", async () => {
    const page = await mount();
    expect(page.panel().attributes.has("inert")).toBe(true);
    expect(page.widthOf(page.room())).toBe("0");
    expect(page.names()).toContain("Afficher");
    await page.press("Afficher");
    expect(page.panel().attributes.has("inert")).toBe(false);
    expect(page.widthOf(page.room())).toBe("440px");
    expect(page.names()).not.toContain("Afficher");
    expect(focused).toBe(page.panel());
  });

  it("gives the focus back to its button as it closes", async () => {
    const page = await mount();
    await page.press("Afficher");
    await page.press("Fermer le panneau");
    expect(page.panel().attributes.has("inert")).toBe(true);
    expect(nameOf(focused!)).toBe("Afficher");
  });

  it("takes no focus when the page arrives with it open", async () => {
    await mount(true);
    expect(focused).toBeNull();
  });

  it("covers the page once enlarged, its room unchanged, and names what it is about", async () => {
    const page = await mount(true);
    expect(page.text()).not.toContain("Run #36");
    expect(page.handle()).toBeDefined();
    await page.press("Agrandir le panneau");
    expect(page.widthOf(page.panel())).toBe("100%");
    expect(page.widthOf(page.room())).toBe("440px");
    expect(pageInert()).toBe(true);
    expect(page.text()).toContain("Run #36");
    expect(page.handle()).toBeUndefined();
    await page.press("Réduire");
    // The same button, turned back.
    expect(nameOf(focused!)).toBe("Agrandir le panneau");
    expect(page.widthOf(page.panel())).toBe("440px");
    expect(pageInert()).toBe(false);
  });

  it("uncovers the page as it closes, before its button takes the focus", async () => {
    const page = await mount(true);
    await page.press("Agrandir le panneau");
    await page.press("Fermer le panneau");
    expect(pageInert()).toBe(false);
    expect(nameOf(focused!)).toBe("Afficher");
  });

  it("uncovers the page when it leaves with its own", async () => {
    const page = await mount(true);
    await page.press("Agrandir le panneau");
    expect(pageInert()).toBe(true);
    await page.quit();
    expect(pageInert()).toBe(false);
    expect(page.elements().some(({ tagName }) => tagName === "ASIDE")).toBe(false);
  });

  it("goes back to its normal size before the page is acted on", async () => {
    const page = await mount(true);
    seen.reached = [];
    await page.press("Voir");
    await page.press("Agrandir le panneau");
    await page.press("Voir");
    expect(seen.reached).toEqual([true, true]);
    expect(page.widthOf(page.panel())).toBe("440px");
  });

  it("follows the pointer without the page or its content rendering again", async () => {
    const page = await mount(true);
    const before = { page: seen.page, content: seen.content };
    expect(before.page * before.content).toBeGreaterThan(0);
    for (const next of [500, 520, 540]) await act(async () => width.store.getState().setLive(next));
    expect(page.widthOf(page.panel())).toBe("540px");
    expect(page.widthOf(page.room())).toBe("540px");
    expect({ page: seen.page, content: seen.content }).toEqual(before);
  });
});

describe("the band", () => {
  it("holds the tabs with their counts, then Enlarge and Close", async () => {
    const page = await mount(true);
    expect(page.names()).toEqual([
      "Un3",
      "Deux",
      "Agrandir le panneau",
      "Fermer le panneau",
      "Voir",
    ]);
  });
});

describe("on a phone", () => {
  // The plain document draws no dialog: what the sheet is given stands for it.
  const phone = async (initiallyOpen = false) => {
    wide = false;
    const page = await mount(initiallyOpen);
    const last = <P,>(component: (props: P) => ReactNode) => page.propsOf(component)[0]!;
    return {
      ...page,
      sheet: () => last(Sheet as (props: SheetProps) => ReactNode),
      content: () => last(SheetContent as unknown as (props: ContentProps) => ReactNode),
      frame: () => last(PanelFrameProvider as unknown as (props: Framed) => ReactNode).value,
    };
  };

  it("is a sheet, which offers no Enlarge and gives the focus back to the button that opened it", async () => {
    const page = await phone();
    expect(page.elements().some(({ tagName }) => tagName === "ASIDE")).toBe(false);
    await page.press("Afficher");
    expect(page.sheet().open).toBe(true);
    expect(page.names()).not.toContain("Afficher");
    expect(page.frame().onEnlargedChange).toBeUndefined();
    await act(async () => page.frame().onClose());
    expect(page.sheet().open).toBe(false);
    expect(nameOf(page.content().finalFocus() as Drawn)).toBe("Afficher");
  });

  it("slides in when it is opened, never when the page arrives with it open", async () => {
    const page = await phone(true);
    expect(page.sheet().open).toBe(true);
    expect(page.content().still).toBe(true);
    await act(async () => page.frame().onClose());
    await page.press("Afficher");
    expect(page.sheet().open).toBe(true);
    expect(page.content().still).toBe(false);
  });

  it("acts on the page once it has closed, the focus left to what is done there", async () => {
    const page = await phone();
    await page.press("Afficher");
    let done = 0;
    await act(async () => {
      page.frame().reachPage(() => (done += 1));
      // Read at once: the sheet may be gone by the end of the act.
      expect(page.content().finalFocus()).toBe(false);
      expect(done).toBe(0);
    });
    expect(page.sheet().open).toBe(false);
    for (let turn = 0; turn < 2; turn += 1) page.sheet().onOpenChangeComplete(false);
    expect(done).toBe(1);
  });
});
