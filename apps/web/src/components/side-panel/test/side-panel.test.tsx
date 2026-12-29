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
const { PanelColumns } = await import("../panel-columns.tsx");
const { PanelContent } = await import("../panel-content.tsx");
const { PanelPage } = await import("../panel-page.tsx");
const { PanelFrameProvider, usePanelFrame } = await import("../panel-frame.ts");
const { createPanelWidth } = await import("../panel-width.ts");
const { SidePanel } = await import("../side-panel.tsx");
const { SidePanelToggle } = await import("../side-panel-toggle.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const width = createPanelWidth(LOCAL_STORAGE_KEYS.chatPanelWidth, 440);

/** What the plain document lacks: ids, movements, and a focus, which nothing `inert` or gone has. */
let focused: Drawn | null = null;
let moving: { finished: Promise<unknown> }[] = [];
/** Holds the panel's movement until what it returns is called. */
const slidesOut = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  moving = [{ finished: promise }];
  return () => act(async () => resolve());
};
let root: HTMLElement;
/** The row the panel is docked in. */
const row = { clientWidth: 1200 };
/** What the document runs as a control is pressed, before the control itself. */
const presses = new Set<(event: { target: Drawn }) => void>();
const inert = (node: Drawn | null): boolean =>
  !!node && (!!node.attributes?.has("inert") || inert(node.parentNode as Drawn | null));
beforeEach(() => {
  focused = null;
  moving = [];
});
beforeAll(() => {
  const { document } = globalThis;
  Object.defineProperty(document, "activeElement", {
    configurable: true,
    get: () => (focused && root.contains(focused) && !inert(focused) ? focused : null),
  });
  const create = document.createElement.bind(document);
  Object.assign(document, {
    addEventListener: (type: string, listener: never) => type === "click" && presses.add(listener),
    removeEventListener: (_: string, listener: never) => presses.delete(listener),
    getElementById: (id: string) =>
      elementsOf(root).find((node) => node.attributes.get("id") === id) ?? null,
    createElement: (name: string) => {
      const node = create(name) as unknown as Drawn;
      Object.defineProperties(node, {
        lastElementChild: { get: () => node.children[node.children.length - 1] },
        isConnected: { get: () => root.contains(node) },
        // Base UI sorts the tabs by it, once they are connected.
        nextElementSibling: {
          get: () => {
            const beside = [...(node.parentNode?.children ?? [])];
            return beside[beside.indexOf(node) + 1] ?? null;
          },
        },
      });
      return Object.assign(node, {
        offsetParent: row,
        closest: () => (/^(BUTTON|A)$/.test(node.tagName) ? node : null),
        focus: () => (focused = inert(node) ? focused : node),
        getAnimations: () => moving,
        // Base UI measures the shown tab.
        getBoundingClientRect: () => ({
          left: 0,
          right: 0,
          top: 0,
          bottom: 0,
          width: 0,
          height: 0,
        }),
        // The way back of a page, else the shown tab: the one selector asked for.
        querySelector: () =>
          elementsOf(node).find(
            ({ attributes }) =>
              attributes.has("data-panel-back") || attributes.get("aria-selected") === "true",
          ) ?? null,
      });
    },
  });
});

interface SheetProps {
  open: boolean;
  onOpenChangeComplete: (open: boolean) => void;
}
interface ContentProps {
  "data-side-panel": string;
  finalFocus: () => unknown;
  still: boolean;
}
interface Framed {
  value: PanelFrame;
}

let leave = () => {};
afterEach(() => {
  act(() => width.store.getState().commit(null));
  row.clientWidth = 1200;
  leave();
  wide = true;
});

const pageInert = () =>
  elementsOf(root)
    .find(({ tagName }) => tagName === "MAIN")!
    .attributes.has("inert");

/**
 * How often the page and the panel's content rendered, whether `reachPage` found the page in reach,
 * and how many times the panel closed for good.
 */
const seen = { page: 0, content: 0, reached: [] as boolean[], closed: 0 };

function Page() {
  const covered = usePageCovered();
  return (
    <main inert={covered}>
      <HeaderSlotOutlet slot="actions" />
    </main>
  );
}

interface ContentOf {
  pages?: object[];
  onBack?: () => void;
  onTurn?: () => void;
  /** Its pages are read beside the list they are opened from, where there is room. */
  beside?: boolean;
  children?: ReactNode;
}

const NO_PAGES: object[] = [];
const noop = () => {};

function Content({
  pages = NO_PAGES,
  onBack = noop,
  onTurn = noop,
  beside = false,
  children,
}: ContentOf) {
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
        pages={pages as { page: string }[]}
        pageKey={String}
        besideList={() => beside}
        renderPage={(_, { nav }) => (
          <PanelPage nav={nav} actions={<button onClick={onTurn}>Page suivante</button>}>
            <button onClick={onBack}>Voir dans un onglet</button>
          </PanelPage>
        )}
        onBack={onBack}
      >
        {beside ? (
          <PanelColumns label="Détail" detail={<p>Lu à droite</p>}>
            <p>Liste</p>
          </PanelColumns>
        ) : (
          <p>Contenu</p>
        )}
        {children}
      </PanelContent>
      <button onClick={() => frame.reachPage(() => seen.reached.push(!pageInert()))}>Voir</button>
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
        onClose={() => {
          setOpen(false);
          setEnlarged(false);
        }}
        onClosed={() => (seen.closed += 1)}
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

/** A page of the application whose button opens a page of the panel, and a run to go to. */
function Journal({ beside }: { beside?: boolean }) {
  const [open, setOpen] = useState(true);
  const [enlarged, setEnlarged] = useState(false);
  const [pages, setPages] = useState(NO_PAGES);
  const [run, setRun] = useState(1);
  const show = () => {
    setOpen(true);
    setPages([{ page: "page" }]);
  };
  return (
    <>
      <button onClick={show}>Mémoire</button>
      <SidePanelToggle panelId="p" open={open} label="Afficher" onOpen={() => setOpen(true)} />
      <SidePanel
        id="p"
        label="Panneau"
        open={open}
        onClose={() => {
          setOpen(false);
          setPages(NO_PAGES);
        }}
        enlarged={enlarged}
        onEnlargedChange={setEnlarged}
        subject="Run #36"
        width={width}
      >
        <Content
          key={run}
          pages={pages}
          onBack={() => setPages(NO_PAGES)}
          onTurn={() => setPages([{ page: "page" }])}
          beside={beside}
        >
          <button onClick={() => setRun(run + 1)}>Run suivant</button>
        </Content>
      </SidePanel>
    </>
  );
}

/** A page's route, and the way to another page. */
function Route({ children }: { children: ReactNode }) {
  const [here, setHere] = useState(true);
  return (
    <>
      <a onClick={() => setHere(false)}>Ailleurs</a>
      {here ? children : null}
    </>
  );
}

async function mount(open = false, shown = <Harness initiallyOpen={open} />) {
  root = container();
  seen.closed = 0;
  const page = await mountNode(
    root,
    <TooltipProvider>
      <ShellFrameProvider>
        {counting("page", <Page />)}
        <HeaderSlotOutlet slot="panel" data-outlet="" />
        <Route>{shown}</Route>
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
    /** Another run's content comes, nothing of the panel pressed. */
    next: () => page.press("Run suivant"),
    /** From the keyboard, or as a pointer does: the focus goes to the button, then it is pressed. */
    press: async (label: string) => {
      const target = page.buttons().find((button) => nameOf(button) === label)!;
      target.focus();
      for (const press of presses) press({ target });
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

  it("draws its content until it has slid out, and nothing after", async () => {
    const page = await mount(true);
    const gone = slidesOut();
    await page.press("Fermer le panneau");
    expect(page.panel().textContent).toContain("Contenu");
    expect(seen.closed).toBe(0);
    await gone();
    expect(page.panel().textContent).toBe("");
    expect(seen.closed).toBe(1);
  });

  it("keeps its content when it is opened again on its way out", async () => {
    const page = await mount(true);
    const gone = slidesOut();
    await page.press("Fermer le panneau");
    await page.press("Afficher");
    await gone();
    expect(page.panel().textContent).toContain("Contenu");
    expect(seen.closed).toBe(0);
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

describe("its width", () => {
  it("leaves the larger share of a narrow row to the page, from its first frame", async () => {
    row.clientWidth = 900;
    const page = await mount(true);
    expect(page.widthOf(page.panel())).toBe("405px");
    expect(page.widthOf(page.room())).toBe("405px");
  });

  it.each([
    [900, 415, "415px"],
    [2000, 1900, "1200px"],
    [900, 1900, "420px"],
    [800, 1900, "360px"],
  ])(
    "is the one a person chose past that share, the page left its room: in %p, %p is %p",
    async (rowWidth, chosen, expected) => {
      row.clientWidth = rowWidth;
      act(() => width.store.getState().commit(chosen));
      const page = await mount(true);
      expect(page.widthOf(page.panel())).toBe(expected);
    },
  );
});

describe("a page", () => {
  it("takes the focus as it opens, and gives it back to the button of the page that opened it", async () => {
    const page = await mount(true, <Journal />);
    await page.press("Agrandir le panneau");
    await page.press("Réduire");
    await page.press("Mémoire");
    expect(nameOf(focused!)).toBe("Retour : Un");
    await page.press("Retour : Un");
    expect(nameOf(focused!)).toBe("Mémoire");
  });

  it("does so when the panel was closed, whatever was pressed in it before", async () => {
    const page = await mount(true, <Journal />);
    await page.press("Fermer le panneau");
    await page.press("Mémoire");
    expect(nameOf(focused!)).toBe("Retour : Un");
    await page.press("Retour : Un");
    expect(nameOf(focused!)).toBe("Mémoire");
  });

  it("leaves the focus on the control that turns it, and gives it to the tab after that", async () => {
    const page = await mount(true, <Journal />);
    await page.press("Mémoire");
    await page.press("Page suivante");
    expect(nameOf(focused!)).toBe("Page suivante");
    // What opened the first page is not what the last one is about.
    await page.press("Retour : Un");
    expect(nameOf(focused!)).toBe("Un3");
  });

  it("leaves the focus to the tab one of its links leads to", async () => {
    const page = await mount(true, <Journal />);
    await page.press("Mémoire");
    await page.press("Voir dans un onglet");
    expect(nameOf(focused!)).toBe("Un3");
  });

  it("leaves the focus to the tab when what opened it is covered", async () => {
    const page = await mount(true, <Journal />);
    await page.press("Mémoire");
    await page.press("Agrandir le panneau");
    await page.press("Retour : Un");
    expect(nameOf(focused!)).toBe("Un3");
  });
});

describe("a page read beside its list", () => {
  const read = (page: Awaited<ReturnType<typeof mount>>) => ({
    beside: page.text().includes("Lu à droite"),
    page: page.names().includes("Retour : Un"),
  });

  it("is over it in a narrow panel, at its right in a wide one, the list left as it is", async () => {
    const page = await mount(true, <Journal beside />);
    expect(read(page)).toEqual({ beside: false, page: false });
    await page.press("Mémoire");
    expect(read(page)).toEqual({ beside: false, page: true });
    const list = page.elements().find(({ textContent }) => textContent === "Liste");
    act(() => width.store.getState().commit(700));
    expect(read(page)).toEqual({ beside: true, page: false });
    expect(page.elements()).toContain(list!);
    act(() => width.store.getState().commit(600));
    expect(read(page)).toEqual({ beside: false, page: true });
  });

  it("is at its right once enlarged, the focus left where it was pressed", async () => {
    const page = await mount(true, <Journal beside />);
    await page.press("Agrandir le panneau");
    expect(read(page)).toEqual({ beside: true, page: false });
    await page.press("Réduire");
    act(() => width.store.getState().commit(700));
    await page.press("Mémoire");
    expect(read(page)).toEqual({ beside: true, page: false });
    expect(nameOf(focused!)).toBe("Mémoire");
  });
});

describe("another content in place of the one that held the focus", () => {
  it("gives it to the shown tab, and takes none that was elsewhere", async () => {
    const page = await mount(true, <Journal />);
    await page.press("Run suivant");
    expect(nameOf(focused!)).toBe("Un3");
    const outside = page.buttons().find((button) => nameOf(button) === "Mémoire")!;
    outside.focus();
    await page.next();
    expect(focused).toBe(outside);
    focused = null;
    await page.next();
    expect(focused).toBeNull();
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

  it("is a side panel like the docked one, to a composer that mounts", async () => {
    const page = await phone(true);
    expect(page.content()["data-side-panel"]).toBe("");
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
      expect([done, seen.closed]).toEqual([0, 0]);
    });
    expect(page.sheet().open).toBe(false);
    for (let turn = 0; turn < 2; turn += 1) page.sheet().onOpenChangeComplete(false);
    expect(seen.closed).toBeGreaterThan(0);
    expect(done).toBe(1);
  });
});
