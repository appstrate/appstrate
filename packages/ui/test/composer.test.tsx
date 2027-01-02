// SPDX-License-Identifier: Apache-2.0

/**
 * The composer, over what each surface gives it: one suite, four sets of capabilities. A set is left
 * out of the cases it has no use for. What takes a real browser (Lexical, the layout) is in `e2e/`.
 */

import { afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { act, StrictMode, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { SendHorizontalIcon } from "lucide-react";
import { DropdownMenu, DropdownMenuContent } from "../src/components/dropdown-menu.tsx";
import { TooltipContent } from "../src/components/tooltip.tsx";
import { AttachButton } from "../src/composer/attach-button.tsx";
import { ComposerBox } from "../src/composer/composer-box.tsx";
import { ComposerDropArea } from "../src/composer/drop-area.tsx";
import { createDrafts } from "../src/composer/drafts.ts";
import type { FilePlace } from "../src/composer/files.ts";
import { isSendKey } from "../src/composer/send-key.ts";
import { useComposer, type Composer, type ComposerGiven } from "../src/composer/use-composer.ts";
import { createUploads, type StoredFile } from "../src/files/uploads.ts";
import { useFileDrop } from "../src/use-file-drop.ts";
import { dropOn, fire, installComposerDocument } from "./composer-document.ts";
import {
  elementsOf,
  givenTo,
  installPlainDocument,
  linesOf,
  propsOf,
  type Drawn,
} from "./plain-document.ts";

const container = installPlainDocument();
const { focused, picker, choose } = installComposerDocument();

const SALES = { id: "sales", name: "Ventes" };
const ACCOUNTS = { id: "accounts", name: "Comptabilité" };
const MINE = { id: "mine", name: "Mon espace" };

const MESSAGE: FilePlace = { id: null, limits: { multiple: true, maxSize: 100 } };
const CONTRACT: FilePlace = { id: "contract", label: "Contrat", limits: { accept: ".pdf" } };
const STATEMENTS: FilePlace = {
  id: "statements",
  label: "Relevés",
  limits: { accept: ".csv,.pdf", multiple: true, maxFiles: 2 },
};

type Given = Omit<ComposerGiven, "drafts" | "send" | "t" | "locale">;
type Slots = Omit<
  ComponentProps<typeof ComposerBox>,
  "composer" | "label" | "placeholder" | "field"
>;

const check = () => true;
const FILLED = { missing: [], check };

const GIVEN = {
  studio: {
    draftKey: "launch:comparator:sales",
    recipient: "comparator",
    places: [MESSAGE],
    space: SALES,
    needs: "message",
    parameters: FILLED,
  },
  runs: {
    draftKey: "exchange:run_1",
    recipient: "comparator",
    after: "run_1",
    places: [MESSAGE, CONTRACT, STATEMENTS],
    space: SALES,
    parameters: FILLED,
  },
  agent: {
    draftKey: "new",
    recipient: "comparator",
    after: null,
    places: [MESSAGE, CONTRACT, STATEMENTS],
    space: SALES,
    parameters: FILLED,
  },
  assistant: { draftKey: "new", recipient: "assistant", places: [MESSAGE], space: MINE },
} satisfies Record<string, Given>;

type Surface = keyof typeof GIVEN;
const ALL: Surface[] = ["studio", "runs", "agent", "assistant"];
/** Those of an agent. */
const AGENTS: Surface[] = ["studio", "runs", "agent"];
/** Those that go on from something, their parameters in the box. */
const THREADS: Surface[] = ["runs", "agent"];
/** Those whose recipient changes under what is written. */
const ADDRESSED: Surface[] = ["agent", "assistant"];

/** An editor that keeps no text of its own, as the assistant's: it has nothing but these. */
function Editor({ read, write, submit }: Pick<Composer, "read" | "write" | "submit">) {
  return (
    <div
      role="textbox"
      aria-label="Message Appstrate…"
      contentEditable
      suppressContentEditableWarning
      onKeyDown={(event) => {
        if (isSendKey(event.nativeEvent)) {
          event.preventDefault();
          submit();
        } else if (event.key.length === 1) write(read() + event.key);
      }}
    >
      {read()}
    </div>
  );
}

const SEND = { label: "Envoyer", icon: <SendHorizontalIcon /> };
const other = (name: string) => <button type="button">{name}</button>;

const inThread = (composer: Composer, slots: Slots) => (
  <ComposerBox
    composer={composer}
    label="Message à Comparateur"
    action={composer.moved ? { label: "Envoyer après le run 2" } : SEND}
    parameters={<input aria-label="Période" />}
    tools={other("Paramètres")}
    {...slots}
  />
);

const DRAWN: Record<Surface, (composer: Composer, slots: Slots) => ReactNode> = {
  studio: (composer, slots) => (
    <>
      <ComposerBox composer={composer} label="Message à Comparateur" {...slots} />
      <button type="button" disabled={!composer.sendable} onClick={composer.submit}>
        Lancer
      </button>
    </>
  ),
  runs: inThread,
  agent: (composer, slots) => inThread(composer, { recipient: other("À : Comparateur"), ...slots }),
  assistant: (composer, slots) => (
    <ComposerBox
      composer={composer}
      field={<Editor {...composer} />}
      recipient={other("À : Assistant")}
      attach={<></>}
      tools={
        <>
          <AttachButton composer={composer} />
          <button type="button" disabled={!composer.pick} onClick={() => composer.pick?.()}>
            Joindre
          </button>
        </>
      }
      actions={other("Contexte")}
      action={SEND}
      stop={other("Arrêter")}
      {...slots}
    />
  ),
};

/** What sends, by its name: the box's action, or its dialog's. */
const actionOf = (surface: Surface) => (surface === "studio" ? "Lancer" : "Envoyer");

const TYPES = { pdf: "application/pdf", csv: "text/csv", png: "image/png", zip: "application/zip" };
const typeOf = (name: string) => TYPES[name.split(".").at(-1) as keyof typeof TYPES];
const file = (name: string, size = 1) => new File(["x".repeat(size)], name, { type: typeOf(name) });
/** That file, once the `at`-th upload answered. */
const uploaded = (at: number, name: string): StoredFile => ({
  uri: `upload://${at}`,
  name,
  type: typeOf(name),
  size: 1,
});
const STORED = { ...uploaded(0, "bilan.pdf"), uri: "appfile://file_1" };

const IN_MESSAGE = "composer.attachToMessage";

let desktop = true;
beforeAll(() => {
  Object.assign(window, {
    innerWidth: 375,
    matchMedia: () => ({ matches: desktop, addEventListener() {}, removeEventListener() {} }),
  });
});

const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const leave of mounted.splice(0)) await leave();
  desktop = true;
});

/** Draws in a page of its own, until the end of the test. */
function mount() {
  const at = container();
  const root = createRoot(at);
  const leave = () => act(async () => root.unmount());
  mounted.push(leave);
  return { at, leave, draw: (node: ReactNode) => act(async () => root.render(node)) };
}

const nameOf = (node: Drawn) => node.attributes.get("aria-label") ?? node.textContent ?? "";

/** What a page holds: its drafts, and its uploads answered by hand. */
function page() {
  const going: { name: string; space?: string; answer: PromiseWithResolvers<string> }[] = [];
  const drafts = createDrafts(
    createUploads({
      lifeMs: 900_000,
      upload: ({ name }, space, signal) => {
        const answer = Promise.withResolvers<string>();
        signal?.addEventListener("abort", () => answer.reject(signal.reason));
        going.push({ name, space, answer });
        return answer.promise;
      },
    }),
  );
  const settle = (at: number, how: (answer: PromiseWithResolvers<string>) => void) =>
    act(async () => {
      how(going[at]!.answer);
      await new Promise(setImmediate);
    });
  return {
    drafts,
    /** All that went up: which file, in which space. */
    uploads: () => going.map(({ name, space }) => `${name} in ${space}`),
    /** The `at`-th upload answers its address. */
    land: (at: number) => settle(at, ({ resolve }) => resolve(`upload://${at}`)),
    refuse: (at: number, code?: string) =>
      settle(at, ({ reject }) => reject(Object.assign(new Error("no"), { code }))),
  };
}

const t: ComposerGiven["t"] = (key, params = {}) => [key, ...Object.values(params)].join(" ");

/** The box of `surface`, on what `on` holds. */
async function open(surface: Surface, over: Partial<Given> = {}, box: Slots = {}, on = page()) {
  const { at, leave, draw } = mount();
  const sent: { message: { text: string; files: StoredFile[] }; fields: object }[] = [];
  function Host({ given, slots }: { given: Given; slots: Slots }) {
    const send: ComposerGiven["send"] = (message, fields) => sent.push({ message, fields });
    const composer = useComposer({ ...given, drafts: on.drafts, send, t, locale: "fr" });
    return DRAWN[surface](composer, slots);
  }
  const given: Given = { ...GIVEN[surface], ...over };
  const show = (now: Partial<Given> = {}, slots = box) =>
    draw(
      <StrictMode>
        <Host given={{ ...given, ...now }} slots={slots} />
      </StrictMode>,
    );
  await show();

  const all = () => elementsOf(at);
  const by = (attribute: string, value: string) =>
    all().filter(({ attributes }) => attributes.get(attribute) === value);
  const said = (attribute: string, value: string) =>
    by(attribute, value).map(({ textContent }) => textContent);
  /** What is read out at once from now on: each alert as it enters the page, or is moved in it. */
  const listen = () => {
    const heard: string[] = [];
    const node = Object.getPrototypeOf(at) as Node;
    const { insertBefore } = node;
    node.insertBefore = function (this: Node, child, before) {
      const entered = [child as unknown as Drawn, ...elementsOf(child as unknown as HTMLElement)];
      const alerts = entered.filter(({ attributes }) => attributes.get("role") === "alert");
      if (at.contains(this)) heard.push(...alerts.map(nameOf));
      return insertBefore.call(this, child, before) as typeof child;
    };
    mounted.push(async () => void (node.insertBefore = insertBefore));
    return heard;
  };
  const controls = () =>
    all().filter(
      ({ tagName, attributes }) =>
        ["BUTTON", "INPUT", "TEXTAREA"].includes(tagName) || attributes.get("role") === "textbox",
    );
  const control = (name: string) => controls().find((each) => nameOf(each).startsWith(name));
  const isOff = (name: string) => control(name)!.attributes.has("disabled");
  const field = () => control("Message ")!;
  /** The menu that is open: what it asks, and the name of each row, then what is said under it. */
  const menu = () => {
    const [root] = givenTo(at, DropdownMenu);
    if (!root?.open) return undefined;
    const { title, children } = givenTo(at, DropdownMenuContent)[0]!;
    const rows = children as ReactElement<{ children: ReactNode; onClick: () => void }>[];
    const lines = rows.map(({ props }) => linesOf(props.children));
    return {
      title,
      lines,
      rows: lines.map(([name]) => name),
      choose: (row: string) =>
        act(async () => {
          rows[lines.findIndex(([name]) => name === row)]!.props.onClick();
          root.onOpenChange!(false);
        }),
    };
  };
  /** By a pointer; by a key on what has not the focus, `detail` is 0. */
  const press = async (name: string, detail = 1) => {
    if (isOff(name)) return;
    const pressed = control(name)!;
    await fire(pressed, "onClick", { detail });
    if (pressed.attributes.get("type") !== "submit") return;
    // The browser would load the page again.
    expect((await fire(all()[0]!, "onSubmit")).prevented).toBe(true);
  };
  return {
    ...on,
    draftKey: given.draftKey,
    sent,
    show,
    leave,
    listen,
    by,
    controls,
    control,
    isOff,
    field,
    menu,
    press,
    choose,
    text: () => on.drafts.get(given.draftKey).text,
    /** What is said on hover of each of its controls. */
    hints: () => givenTo(at, TooltipContent).map(({ children }) => linesOf(children as ReactNode)),
    /** What a screen reader says of one after its name. */
    described: (name: string) => {
      const id = control(name)!.attributes.get("aria-describedby");
      return id && nameOf(by("id", id)[0]!);
    },
    /** The files on screen, each with all that is said of it. */
    chips: () => said("data-testid", "message-file"),
    says: () => said("role", "status"),
    submit: () => press(actionOf(surface)),
    /** Whether a press would send. */
    ready: () => !isOff(actionOf(surface)),
    readOnly: () => (propsOf(field()) as { readOnly?: boolean }).readOnly,
    /** What was given the focus since the last time: the field, or something else. */
    focused: () => focused().map((node) => (node === field() ? "field" : nameOf(node))),
    key: (key: string, native: object = {}) => fire(field(), "onKeyDown", { key, ...native }),
    write: async (text: string) => {
      if (field().tagName === "TEXTAREA")
        return void (await fire(Object.assign(field(), { value: text }), "onChange"));
      // All of it before React draws once.
      await act(async () => {
        for (const key of text) propsOf(field()).onKeyDown({ key, nativeEvent: { key } });
      });
    },
    /** Through `＋`, and its menu where there is one. */
    attach: async (place: string, ...files: File[]) => {
      await press("composer.attach");
      await menu()?.choose(place);
      await choose(...files);
    },
    drop: (...files: File[]) => dropOn(field(), ...files),
    paste: (...files: File[]) => fire(field(), "onPasteCapture", { clipboardData: { files } }),
  };
}

describe("a message leaves", () => {
  it.each(ALL)("with a text, as it was typed: %s", async (surface) => {
    const box = await open(surface);
    await box.write("  Compare ces deux contrats ");
    await box.submit();
    const message = { text: "  Compare ces deux contrats ", files: [] };
    expect(box.sent).toEqual([{ message, fields: {} }]);
  });

  it.each(ALL)("with an attachment alone: %s", async (surface) => {
    const box = await open(surface, { needs: "message" });
    await box.attach(IN_MESSAGE, file("a.pdf"));
    await box.land(0);
    await box.submit();
    const message = { text: "", files: [uploaded(0, "a.pdf")] };
    expect(box.sent).toEqual([{ message, fields: {} }]);
  });

  it("with a file the platform keeps, as it is", async () => {
    const box = await open("studio");
    await act(async () => box.drafts.put(box.draftKey, { text: "Relis", files: [STORED] }));
    expect(box.chips()).toEqual(["bilan.pdf1 o"]);
    await box.submit();
    expect(box.sent).toEqual([{ message: { text: "Relis", files: [STORED] }, fields: {} }]);
    expect(box.uploads()).toEqual([]);
  });

  it("with a stored file whose size is not known, which it does not make up", async () => {
    const box = await open("assistant");
    await act(async () =>
      box.drafts.put(box.draftKey, { text: "", files: [{ ...STORED, size: 0 }] }),
    );
    expect(box.chips()).toEqual(["bilan.pdf"]);
  });

  it("with nothing, where nothing is needed", async () => {
    const box = await open("studio", { needs: "nothing" });
    await box.submit();
    expect(box.sent).toEqual([{ message: { text: "", files: [] }, fields: {} }]);
  });

  it.each<[Surface, Given["needs"]]>([
    ["studio", "message"],
    ["runs", "something"],
    ["runs", "message"],
    ["agent", "something"],
    ["agent", "message"],
    ["assistant", undefined],
  ])("not with nothing, nor a blank: %s, %s needed", async (surface, needs) => {
    const box = await open(surface, { needs });
    expect(box.ready()).toBe(false);
    // Nothing is prepared: nothing is asked.
    expect(box.says()).toEqual([""]);
    await box.write("  ");
    expect(box.ready()).toBe(false);
    await box.key("Enter");
    expect(box.sent).toEqual([]);
  });

  it.each(THREADS)("with the file of a field alone, unless it needs more: %s", async (surface) => {
    const box = await open(surface);
    await box.attach("Contrat", file("a.pdf"));
    await box.land(0);
    expect(box.ready()).toBe(true);
    await box.show({ needs: "message" });
    expect(box.ready()).toBe(false);
    expect(box.says()).toEqual(["composer.missing composer.message"]);
  });

  it.each(THREADS)("not with a parameter alone, which is said: %s", async (surface) => {
    const box = await open(surface, { parameters: { ...FILLED, changed: true } });
    expect(box.ready()).toBe(false);
    expect(box.says()).toEqual(["composer.missing composer.message"]);
    await box.write("Et là ?");
    expect(box.says()).toEqual([""]);
    expect(box.ready()).toBe(true);
  });

  it.each(THREADS)("once its parameters are there, and valid: %s", async (surface) => {
    const parameters = { missing: ["Période", "Ton"], check: () => false };
    const box = await open(surface, { parameters });
    await box.write("Et là ?");
    expect(box.says()).toEqual(["composer.missing Période, Ton"]);
    expect(box.ready()).toBe(false);
    await box.show({ parameters: { ...parameters, missing: [] } });
    await box.submit();
    expect(box.sent).toEqual([]);
    await box.show({ parameters: FILLED });
    await box.submit();
    expect(box.sent).toHaveLength(1);
  });

  it.each(THREADS)("as an answer, without parameters nor fields: %s", async (surface) => {
    const box = await open(surface, {
      parameters: { missing: ["Période"], check },
      places: [MESSAGE, { ...CONTRACT, required: true }],
    });
    await box.write("Le second");
    await box.show({ parameters: undefined, places: [MESSAGE] }, { parameters: undefined });
    await box.submit();
    expect(box.sent).toEqual([{ message: { text: "Le second", files: [] }, fields: {} }]);
  });
});

describe("a file keeps the message", () => {
  it.each(ALL)("too big or empty, until it is removed: %s", async (surface) => {
    const box = await open(surface);
    await box.write("Relis");
    await box.attach(IN_MESSAGE, file("gros.pdf", 101), file("vide.pdf", 0), file("a.pdf"));
    await box.land(0);
    expect(box.uploads()).toEqual([`a.pdf in ${GIVEN[surface].space.id}`]);
    expect(box.chips()).toEqual([
      "gros.pdf101 ogros.pdf. settings:file.tooLarge 100 o",
      "vide.pdf0 ovide.pdf. settings:file.empty",
      "a.pdf1 o",
    ]);
    expect(box.says()).toEqual(["composer.files.remove 2"]);
    expect(box.control("common:btn.retry")).toBeUndefined();
    expect(box.ready()).toBe(false);
    await box.key("Enter");
    expect(box.sent).toEqual([]);
    await box.press("settings:file.remove gros.pdf");
    await box.press("settings:file.remove vide.pdf");
    expect(box.says()).toEqual([""]);
    await box.submit();
    expect(box.sent[0]!.message.files).toEqual([uploaded(0, "a.pdf")]);
  });

  it.each(ALL)("not uploaded, until it is: %s", async (surface) => {
    const box = await open(surface);
    await box.write("Relis");
    await box.attach(IN_MESSAGE, file("a.pdf"));
    await box.key("Enter");
    await box.refuse(0, "storage_limit_exceeded");
    expect([box.text(), box.chips()]).toEqual([
      "Relis",
      ["a.pdf1 oa.pdf. settings:file.storageLimit"],
    ]);
    expect(box.says()).toEqual(["composer.files.retry 1"]);
    expect(box.ready()).toBe(false);
    await box.press("common:btn.retry");
    expect(box.control("common:btn.retry")).toBeUndefined();
    await box.refuse(1);
    expect(box.chips()).toEqual(["a.pdf1 oa.pdf. settings:file.failed"]);
    await box.press("common:btn.retry");
    await box.land(2);
    expect(box.sent).toEqual([]);
    await box.submit();
    const message = { text: "Relis", files: [uploaded(2, "a.pdf")] };
    expect(box.sent).toEqual([{ message, fields: {} }]);
  });

  it.each(THREADS)("of another type, or one too many, its limit said: %s", async (surface) => {
    const box = await open(surface);
    await box.write("Relis");
    for (const name of ["a.csv", "b.pdf", "c.pdf"]) await box.attach("Contrat", file(name));
    await box.land(0);
    await box.land(1);
    expect(box.uploads()).toEqual(["b.pdf in sales", "c.pdf in sales"]);
    expect(box.chips()).toEqual([
      "a.csv1 oa.csv. settings:file.formats .pdf",
      "b.pdf1 o",
      "c.pdf1 oc.pdf. settings:file.maxFiles 1",
    ]);
    expect(box.says()).toEqual(["composer.files.remove 2"]);
    expect(box.ready()).toBe(false);
    await box.press("settings:file.remove a.csv");
    await box.press("settings:file.remove b.pdf");
    // No longer one too many.
    expect(box.chips()).toEqual(["c.pdf1 o"]);
    await box.submit();
    const message = { text: "Relis", files: [] };
    expect(box.sent).toEqual([{ message, fields: { contract: ["upload://1"] } }]);
  });

  it.each(THREADS)("that no field takes, and is not uploaded: %s", async (surface) => {
    const box = await open(surface, { places: [CONTRACT, STATEMENTS] });
    await box.drop(file("a.zip"));
    expect(box.uploads()).toEqual([]);
    expect(box.chips()).toEqual(["a.zip1 oa.zip. composer.file.untaken"]);
    expect(box.says()).toEqual(["composer.files.remove 1"]);
    expect(box.ready()).toBe(false);
  });

  it.each(AGENTS)("that its version takes no more, or fewer of: %s", async (surface) => {
    const box = await open(surface);
    await box.write("Relis");
    await box.attach(IN_MESSAGE, file("a.pdf"), file("b.pdf"));
    await box.land(0);
    await box.land(1);
    await box.show({ places: [{ id: null, limits: { multiple: true, maxFiles: 1 } }] });
    expect(box.chips()).toEqual(["a.pdf1 o", "b.pdf1 ob.pdf. settings:file.maxFiles 1"]);
    expect(box.ready()).toBe(false);
    await box.show({ places: [] });
    const untaken = (name: string) => `${name}1 o${name}. composer.file.untaken`;
    expect(box.chips()).toEqual(["a.pdf", "b.pdf"].map(untaken));
    expect(box.says()).toEqual(["composer.files.remove 2"]);
    await box.submit();
    expect(box.sent).toEqual([]);
    await box.press("settings:file.remove a.pdf");
    await box.press("settings:file.remove b.pdf");
    await box.submit();
    expect(box.sent).toEqual([{ message: { text: "Relis", files: [] }, fields: {} }]);
  });

  it.each(THREADS)("for a reason read out once, whatever else changes: %s", async (surface) => {
    const box = await open(surface);
    const heard = box.listen();
    await box.attach(IN_MESSAGE, file("a.pdf"));
    await box.attach("Contrat", file("b.pdf"));
    await box.attach(IN_MESSAGE, file("gros.pdf", 101));
    expect(heard).toEqual(["gros.pdf. settings:file.tooLarge 100 o"]);
    await box.write("Relis");
    await box.press("settings:file.remove a.pdf");
    await box.refuse(1);
    expect(heard).toEqual([
      "gros.pdf. settings:file.tooLarge 100 o",
      "b.pdf. settings:file.failed",
    ]);
  });

  it("for a reason that describes the button that removes it", async () => {
    const box = await open("studio");
    await box.attach(IN_MESSAGE, file("a.pdf"), file("gros.pdf", 101));
    expect(box.described("settings:file.remove a.pdf")).toBeUndefined();
    expect(box.described("settings:file.remove gros.pdf")).toBe("settings:file.tooLarge 100 o");
  });

  it.each(THREADS)("missing in a field, which no attachment fills: %s", async (surface) => {
    const box = await open(surface, { places: [MESSAGE, { ...CONTRACT, required: true }] });
    await box.attach(IN_MESSAGE, file("a.pdf"));
    await box.land(0);
    expect(box.says()).toEqual(["composer.missing Contrat"]);
    expect(box.ready()).toBe(false);
    await box.attach("Contrat", file("b.pdf"));
    await box.land(1);
    await box.submit();
    const message = { text: "", files: [uploaded(0, "a.pdf")] };
    expect(box.sent).toEqual([{ message, fields: { contract: ["upload://1"] } }]);
  });

  it.each(THREADS)(
    "alone in a field that needs more, named with their number: %s",
    async (surface) => {
      const pair = { ...STATEMENTS, limits: { ...STATEMENTS.limits, minFiles: 2 } };
      const places = [MESSAGE, pair];
      const box = await open(surface, { places });
      await box.write("Relis");
      expect([box.says(), box.ready()]).toEqual([[""], true]);
      await box.show({ places: [MESSAGE, { ...pair, required: true }] });
      const few = ["composer.missing composer.atLeast Relevés 2"];
      expect([box.says(), box.ready()]).toEqual([few, false]);
      await box.show();
      await box.attach("Relevés", file("mars.csv"));
      await box.land(0);
      expect([box.says(), box.ready()]).toEqual([few, false]);
      await box.attach("Relevés", file("avril.csv"));
      await box.land(1);
      expect([box.says(), box.ready()]).toEqual([[""], true]);
    },
  );
});

describe("while a file goes up", () => {
  it.each(ALL)("the message may change, not leave, then waits for a press: %s", async (surface) => {
    const box = await open(surface);
    await box.attach(IN_MESSAGE, file("a.pdf"), file("b.pdf"));
    expect(box.chips()[0]).toBe("settings:file.uploadinga.pdf1 o");
    expect(box.readOnly()).toBeFalsy();
    await box.write("Relis");
    await box.press("settings:file.remove a.pdf");
    await box.attach(IN_MESSAGE, file("c.pdf"));
    expect(box.says()).toEqual(["composer.files.wait 2"]);
    expect(box.ready()).toBe(false);
    await box.key("Enter");
    await box.land(1);
    expect([box.says(), box.ready()]).toEqual([["composer.files.wait 1"], false]);
    await box.land(2);
    expect([box.says(), box.ready()]).toEqual([[""], true]);
    expect(box.sent).toEqual([]);
    await box.submit();
    const message = { text: "Relis", files: [uploaded(1, "b.pdf"), uploaded(2, "c.pdf")] };
    expect(box.sent).toEqual([{ message, fields: {} }]);
  });

  it.each<[string, (box: Awaited<ReturnType<typeof open>>) => Promise<unknown>]>([
    ["another text", (box) => box.write("Relis tout")],
    ["a file more", (box) => box.attach(IN_MESSAGE, file("b.pdf"))],
    ["a file less", (box) => box.press("settings:file.remove")],
    ["another recipient", (box) => box.show({ recipient: "other" })],
    ["another run to follow", (box) => box.show({ after: "run_2" })],
    [
      "another space",
      async (box) => {
        await box.show({ space: ACCOUNTS });
        await box.press("composer.addHere");
      },
    ],
    [
      "another conversation",
      async (box) => {
        await box.show({ draftKey: "other" });
        await box.write("Bonjour");
      },
    ],
  ])("a press sends nothing later, with %s or back to the first", async (_, change) => {
    const box = await open("agent");
    await box.write("Relis");
    await box.attach(IN_MESSAGE, file("a.pdf"));
    await box.key("Enter");
    await change(box);
    for (const at of box.uploads().keys()) await box.land(at);
    expect([box.ready(), box.sent]).toEqual([true, []]);
    await box.show();
    expect([box.ready(), box.sent]).toEqual([true, []]);
  });

  it.each(THREADS)("another version leaves it in its field: %s", async (surface) => {
    const box = await open(surface);
    await box.attach("Contrat", file("a.pdf"));
    await box.key("Enter");
    await box.show({ places: [MESSAGE, { ...CONTRACT, required: true }] });
    await box.land(0);
    expect(box.sent).toEqual([]);
    expect(box.by("role", "group").map(nameOf)).toEqual(["Contrat"]);
    await box.submit();
    const message = { text: "", files: [] };
    expect(box.sent).toEqual([{ message, fields: { contract: ["upload://0"] } }]);
  });
});

describe("a message the server refuses", () => {
  it.each(ALL)("is there, and the same press sends it again: %s", async (surface) => {
    const box = await open(surface);
    await box.write("Relis");
    await box.attach(IN_MESSAGE, file("a.pdf"));
    await box.land(0);
    await box.submit();
    if (surface === "assistant") {
      // Its thread shows it from the press on, and gives it back.
      const { message } = box.sent[0]!;
      await act(async () => box.drafts.end(box.draftKey));
      expect([box.text(), box.chips(), box.ready()]).toEqual(["", [], false]);
      await act(async () => box.drafts.put(box.draftKey, message));
    } else {
      await box.show({ sending: true });
      // On its way, it does not change and does not leave twice.
      expect(box.readOnly()).toBe(true);
      const files = ["composer.attach", "settings:file.remove"];
      expect(files.map(box.isOff)).toEqual([true, true]);
      // `disabled`, the box's own action would lose the focus.
      if (surface !== "studio") expect(box.isOff("Envoyer")).toBe(false);
      await box.submit();
      await box.key("Enter");
      expect(box.sent).toHaveLength(1);
    }
    await box.show({ sending: false }, { refusal: "Trop de runs" });
    expect(box.by("role", "alert").map(nameOf)).toEqual(["Trop de runs"]);
    expect([box.text(), box.chips()]).toEqual(["Relis", ["a.pdf1 o"]]);
    await box.submit();
    expect(box.sent[1]).toEqual(box.sent[0]!);
    expect(box.uploads()).toHaveLength(1);
  });
});

describe("a file goes", () => {
  it.each(ALL)("in the one place there is, by ＋, a drop or a paste: %s", async (surface) => {
    const box = await open(surface, { places: [MESSAGE] });
    await box.press("composer.attach");
    expect(box.menu()).toBeUndefined();
    picker()!.oncancel!(new Event("cancel"));
    await box.press("composer.attach");
    expect(picker()).toMatchObject({ type: "file", multiple: true });
    expect(elementsOf(document.body)).toHaveLength(1);
    await box.choose(file("a.pdf"));
    // The page keeps nothing of the picker.
    expect(elementsOf(document.body)).toEqual([]);
    expect(await box.drop(file("b.pdf"))).toEqual({ prevented: true, effect: "copy" });
    // Before the field reads it.
    expect(await box.paste(file("c.pdf"))).toEqual({ prevented: true, stopped: true });
    expect(await box.paste()).toEqual({ prevented: false, stopped: false });
    for (const at of [0, 1, 2]) await box.land(at);
    await box.submit();
    expect(box.sent[0]!.message.files.map(({ name }) => name)).toEqual(["a.pdf", "b.pdf", "c.pdf"]);
  });

  it.each(THREADS)("in the one field there is, by its limits and its name: %s", async (surface) => {
    const box = await open(surface, { places: [CONTRACT] });
    await box.press("composer.attach");
    expect(picker()).toMatchObject({ accept: ".pdf", multiple: false });
    await box.choose(file("a.pdf"));
    expect(box.by("role", "group").map(nameOf)).toEqual(["Contrat"]);
    await box.press("settings:file.remove");
    await box.drop(file("b.pdf"));
    await box.land(1);
    await box.submit();
    expect(box.sent[0]!.fields).toEqual({ contract: ["upload://1"] });
  });

  it.each(THREADS)("nowhere, where nothing takes one: %s", async (surface) => {
    const box = await open(surface, { places: [] });
    expect(box.control("composer.attach")).toBeUndefined();
    // The browser would open it in place of the page.
    expect(await box.drop(file("a.pdf"))).toEqual({ prevented: true, effect: "none" });
    expect(await box.paste(file("a.pdf"))).toEqual({ prevented: false, stopped: false });
    expect(box.chips()).toEqual([]);
  });

  it.each(THREADS)("of several places, in the one chosen by its name: %s", async (surface) => {
    const box = await open(surface);
    await box.press("composer.attach");
    expect(box.menu()).toMatchObject({
      title: undefined,
      rows: [IN_MESSAGE, "Contrat", "Relevés"],
    });
    await box.menu()!.choose("Relevés");
    expect(picker()).toMatchObject({ accept: ".csv,.pdf", multiple: true });
    await box.choose(file("mars.csv"), file("avril.csv"));
    // Dropped, it is an attachment: nothing is asked.
    await box.drop(file("a.pdf"));
    expect(box.menu()).toBeUndefined();
    expect(box.by("role", "group").map(nameOf)).toEqual(["Relevés"]);
    for (const at of [0, 1, 2]) await box.land(at);
    await box.submit();
    const message = { text: "", files: [uploaded(2, "a.pdf")] };
    const fields = { statements: ["upload://0", "upload://1"] };
    expect(box.sent).toEqual([{ message, fields }]);
  });

  it.each(THREADS)("where it is told, of several fields that take it: %s", async (surface) => {
    const box = await open(surface, { places: [CONTRACT, STATEMENTS] });
    await box.drop(file("a.pdf"), file("mars.csv"));
    expect(box.menu()).toMatchObject({
      title: "composer.whichField 2",
      rows: ["Contrat", "Relevés"],
    });
    expect(box.says()).toEqual(["composer.files.place 2"]);
    expect(box.chips()[0]).toContain("composer.file.unplaced");
    await box.menu()!.choose("Contrat");
    // The one it does not take waits for another.
    expect(box.says()).toEqual(["composer.files.place 1"]);
    expect(picker()).toBeUndefined();
    await box.press("composer.chooseField");
    expect(box.menu()).toMatchObject({ title: "composer.whichField 1", rows: ["Relevés"] });
    await box.menu()!.choose("Relevés");
    await box.land(0);
    await box.land(1);
    await box.submit();
    expect(box.sent[0]!.fields).toEqual({ contract: ["upload://0"], statements: ["upload://1"] });
  });

  it.each<[string, FilePlace, string[]]>([
    ["its name alone", { id: "note", label: "Note", limits: {} }, ["Note"]],
    [
      "what its surface says of it",
      { id: null, limits: { multiple: true }, description: "Dans « Mon espace »" },
      [IN_MESSAGE, "Dans « Mon espace »"],
    ],
    [
      "the formats and the size it declares",
      { ...CONTRACT, description: "Signé.", limits: { accept: ".pdf", maxSize: 2048 } },
      ["Contrat", "Signé. · settings:file.formats .pdf · settings:file.maxSize 2,0 Ko"],
    ],
    [
      "that the settings give it a file",
      { ...CONTRACT, limits: {}, inSettings: true },
      ["Contrat", "composer.fileInSettings"],
    ],
  ])(
    "in a place that says %s, on hover and to a screen reader when it is alone, else in the menu",
    async (_, place, lines) => {
      const alone = await open("runs", { places: [place] });
      expect(alone.hints()).toEqual([lines]);
      expect(alone.described("composer.attach")).toBe(lines.join(""));
      const among = await open("runs", { places: [STATEMENTS, place] });
      expect(among.hints()).toEqual([]);
      expect(among.described("composer.attach")).toBeUndefined();
      await among.press("composer.attach");
      expect(among.menu()!.lines[1]).toEqual(lines);
    },
  );

  it("nowhere yet while it has no space, which is said", async () => {
    const box = await open("assistant", { space: { unavailable: "Pas d’espace personnel" } });
    expect([box.isOff("composer.attach"), box.isOff("Joindre")]).toEqual([true, true]);
    // The focus reaches what holds the button.
    const holder = box.control("composer.attach")!.parentNode as Drawn;
    expect(holder.attributes.get("tabindex")).toBe("0");
    expect(nameOf(holder)).toBe("Pas d’espace personnel");
    expect(box.described("composer.attach")).toBe("Pas d’espace personnel");
    expect(box.hints()).toEqual([["Pas d’espace personnel"]]);
    await box.write("Relis");
    expect(box.ready()).toBe(true);
    await box.drop(file("a.pdf"));
    expect(box.uploads()).toEqual([]);
    // Once: not under the file too.
    expect(box.says()).toEqual(["Pas d’espace personnel"]);
    expect(box.by("role", "alert").map(nameOf)).toEqual([]);
    expect(box.ready()).toBe(false);
    await box.show({ space: MINE });
    await box.press("composer.addHere Mon espace");
    await box.press("Joindre");
    await box.choose(file("b.pdf"));
    await box.land(0);
    await box.land(1);
    await box.submit();
    expect(box.sent[0]!.message.files).toEqual([uploaded(0, "a.pdf"), uploaded(1, "b.pdf")]);
  });

  it("to the inner of two areas that take them, which shows it", async () => {
    const { at, draw } = mount();
    const taken: string[] = [];
    function Area({ name, shut, children }: { name: string; shut?: true; children?: ReactNode }) {
      const take = (files: File[]) => taken.push(`${files[0]!.name} in ${name}`);
      const { area, over } = useFileDrop(shut ? null : take);
      return (
        <div {...area} aria-label={over ? `${name}, over` : name}>
          {children}
        </div>
      );
    }
    await draw(<Area name="page" children={<Area name="box" />} />);
    const [outer, inner] = elementsOf(at) as [Drawn, Drawn];
    const names = () => elementsOf(at).map(nameOf);
    const dataTransfer = { types: ["Files"], files: [file("a.pdf")] };
    await fire(outer, "onDragOver", { dataTransfer });
    expect(names()).toEqual(["page, over", "box"]);
    await fire(inner, "onDragOver", { dataTransfer });
    expect(names()).toEqual(["page", "box, over"]);
    // From the area to what it holds, then out of it.
    await fire(inner, "onDragLeave", { relatedTarget: inner });
    expect(names()).toEqual(["page", "box, over"]);
    await fire(inner, "onDragLeave", { relatedTarget: null });
    expect(names()).toEqual(["page", "box"]);
    for (const area of [outer, inner]) {
      await fire(area, "onDragOver", { dataTransfer });
      await fire(area, "onDrop", { dataTransfer });
      expect(names()).toEqual(["page", "box"]);
    }
    expect(taken).toEqual(["a.pdf in page", "a.pdf in box"]);
    // A text being dragged is not for it.
    const words = { types: ["text/plain"], files: [] };
    expect((await fire(inner, "onDrop", { dataTransfer: words })).prevented).toBe(false);
    await draw(<Area name="page" shut />);
    await fire(outer, "onDragOver", { dataTransfer });
    expect(names()).toEqual(["page"]);
  });
});

describe("a whole conversation", () => {
  it("takes the files dropped on it for its box, and says so while they are over it", async () => {
    const { at, draw } = mount();
    const taken: string[] = [];
    const attach: Composer["attach"] = (files) => taken.push(...files.map(({ name }) => name));
    const conversation = (takes: Composer["attach"]) =>
      draw(<ComposerDropArea attach={takes} label="Déposez" children={<p>Bonjour</p>} />);
    const veiled = () =>
      elementsOf(at).some(({ attributes }) => / opacity-100$/.test(attributes.get("class") ?? ""));
    await conversation(attach);
    const words = elementsOf(at).find(({ tagName }) => tagName === "P")!;
    const dataTransfer = { types: ["Files"], files: [file("a.pdf")] };
    await fire(words, "onDragOver", { dataTransfer });
    expect(veiled()).toBe(true);
    await fire(words, "onDrop", { dataTransfer });
    expect([veiled(), taken]).toEqual([false, ["a.pdf"]]);
    await conversation(null);
    expect(await dropOn(words, file("b.pdf"))).toEqual({ prevented: true, effect: "none" });
    expect([veiled(), taken]).toEqual([false, ["a.pdf"]]);
  });
});

describe("for another recipient", () => {
  it.each(ADDRESSED)("of the same space, all stays, uploaded once: %s", async (surface) => {
    const box = await open(surface);
    await box.write("Relis");
    await box.attach(IN_MESSAGE, file("a.pdf"), file("b.pdf"));
    await box.land(0);
    await box.show({ recipient: "other", places: [MESSAGE] });
    expect(box.says()).toEqual(["composer.files.wait 1"]);
    await box.land(1);
    await box.submit();
    const files = [uploaded(0, "a.pdf"), uploaded(1, "b.pdf")];
    expect(box.sent).toEqual([{ message: { text: "Relis", files }, fields: {} }]);
    expect(box.uploads()).toHaveLength(2);
  });

  it.each(ADDRESSED)("of another space, files wait to be added, once: %s", async (surface) => {
    const box = await open(surface);
    const elsewhere = { recipient: "other", space: ACCOUNTS };
    await box.write("Relis");
    await box.attach(IN_MESSAGE, file("a.pdf"), file("b.pdf"));
    await box.land(0);
    await box.show(elsewhere);
    const notThere = (name: string) => `${name}1 o${name}. composer.file.elsewhere Comptabilité`;
    expect(box.chips()).toEqual(["a.pdf", "b.pdf"].map(notThere));
    expect(box.says()).toEqual(["composer.files.add 2 Comptabilité"]);
    expect(box.ready()).toBe(false);
    await box.key("Enter");
    // One that was on its way ends where it was going.
    await box.land(1);
    expect([box.uploads().length, box.sent.length]).toEqual([2, 0]);
    // One chosen here goes here, alone; failed, it goes again with the others.
    await box.drop(file("c.pdf"));
    await box.refuse(2);
    expect(box.uploads().slice(2)).toEqual(["c.pdf in accounts"]);
    expect(box.control("common:btn.retry")).toBeUndefined();
    await box.press("composer.addHere Comptabilité");
    const added = ["a.pdf", "b.pdf", "c.pdf"];
    expect(box.uploads().slice(3)).toEqual(added.map((name) => `${name} in accounts`));
    expect(box.control("composer.addHere")).toBeUndefined();
    for (const at of [3, 4, 5]) await box.land(at);
    await box.press("settings:file.remove c.pdf");
    // Each space has them: nothing is asked any more, here or back.
    for (const where of [{}, elsewhere]) {
      await box.show(where);
      expect(box.says()).toEqual([""]);
    }
    expect(box.uploads()).toHaveLength(6);
    await box.submit();
    expect(box.sent[0]!.message.files).toEqual([uploaded(3, "a.pdf"), uploaded(4, "b.pdf")]);
  });

  it("no file fills a field by itself, not even of the same name", async () => {
    const box = await open("agent");
    await box.attach("Contrat", file("a.pdf"));
    await box.land(0);
    await box.show({ recipient: "other", places: [CONTRACT] });
    // Its person may be reading: no menu opens over the page.
    expect(box.menu()).toBeUndefined();
    expect(box.says()).toEqual(["composer.files.place 1"]);
    expect(box.ready()).toBe(false);
    await box.press("composer.chooseField");
    await box.menu()!.choose("Contrat");
    await box.submit();
    expect(box.sent[0]!.fields).toEqual({ contract: ["upload://0"] });
    expect(box.uploads()).toHaveLength(1);
  });
});

describe("where no message leaves", () => {
  it.each(THREADS)("it says why; what is written is read, and emptied: %s", async (surface) => {
    const box = await open(surface);
    await box.write("Relis");
    await box.attach(IN_MESSAGE, file("a.pdf"));
    await box.land(0);
    await box.show({ blocked: "Ce run ne prend plus de message." });
    expect(box.says()).toEqual(["Ce run ne prend plus de message."]);
    expect([box.text(), box.chips(), box.readOnly()]).toEqual(["Relis", ["a.pdf1 o"], false]);
    expect(box.ready()).toBe(false);
    await box.key("Enter");
    expect(box.sent).toEqual([]);
    await box.write("");
    await box.press("settings:file.remove");
    expect([box.text(), box.chips()]).toEqual(["", []]);
  });

  it.each(THREADS)("nor while its recipient is read, which says nothing: %s", async (surface) => {
    const note = "Suit le run 1.";
    const box = await open(surface, {}, { note });
    const waits = async (chips: string[]) => {
      for (const unread of [{ places: undefined }, { blocked: true }]) {
        await box.show(unread);
        await box.key("Enter");
        expect([box.says(), box.chips(), box.ready()]).toEqual([[note], chips, false]);
      }
      expect(box.sent).toEqual([]);
      await box.show();
    };
    await box.write("Relis");
    await waits([]);
    await box.attach("Contrat", file("a.pdf"));
    await box.land(0);
    await waits(["a.pdf1 o"]);
    await box.submit();
    expect(box.sent[0]!.fields).toEqual({ contract: ["upload://0"] });
  });

  it("the draft is there on return, its files where they went", async () => {
    const box = await open("studio");
    await box.write("Relis");
    await box.attach(IN_MESSAGE, file("a.pdf"));
    await box.leave();
    await box.land(0);
    const again = await open("studio", {}, {}, box);
    expect([again.text(), again.chips()]).toEqual(["Relis", ["a.pdf1 o"]]);
    await again.submit();
    expect(again.sent).toHaveLength(1);
    expect(again.uploads()).toEqual(["a.pdf in sales"]);
  });
});

describe("a message written after another run", () => {
  it.each(THREADS)("leaves by a press alone, whose words say after which: %s", async (surface) => {
    const box = await open(surface);
    const action = () => nameOf(box.control("Envoyer")!);
    expect(action()).toBe("Envoyer");
    await box.write("Et là ?");
    await box.show({ after: "run_2" });
    expect(action()).toBe("Envoyer après le run 2");
    expect((await box.key("Enter")).prevented).toBe(true);
    // Nor by a parameter, whose Enter a browser hands to the action.
    const { prevented } = await fire(box.control("Période")!, "onKeyDown", { key: "Enter" });
    expect([prevented, box.sent.length]).toEqual([true, 0]);
    await box.submit();
    expect(box.sent).toHaveLength(1);
    await act(async () => box.drafts.end(box.draftKey));
    await box.write("Ensuite");
    expect(action()).toBe("Envoyer");
    await box.key("Enter");
    expect(box.sent).toHaveLength(2);
  });
});

describe("the keyboard", () => {
  it.each(ALL)("sends by Enter alone, no input method's: %s", async (surface) => {
    const box = await open(surface);
    await box.write("Relis");
    for (const native of [
      { shiftKey: true },
      { ctrlKey: true },
      { metaKey: true },
      { isComposing: true },
      { keyCode: 229 },
    ])
      expect((await box.key("Enter", native)).prevented).toBe(false);
    expect(box.sent).toEqual([]);
    expect((await box.key("Enter")).prevented).toBe(true);
    expect(box.sent).toHaveLength(1);
  });

  it.each(AGENTS)("says on a phone that Enter sends: %s", async (surface) => {
    const box = await open(surface);
    expect(box.field().attributes.get("enterKeyHint")).toBe("send");
  });

  it.each(THREADS)("sends by Enter in a parameter, and stays there: %s", async (surface) => {
    const box = await open(surface);
    await box.write("Relis");
    const { prevented } = await fire(box.control("Période")!, "onKeyDown", { key: "Enter" });
    expect(prevented).toBe(false);
    // A browser hands it to the action.
    await box.press("Envoyer", 0);
    expect([box.sent.length, box.focused()]).toEqual([1, []]);
  });

  it.each<[string, Slots["autoFocus"], object, string[]]>([
    ["asks for it", true, {}, ["field"]],
    ["does not ask", undefined, {}, []],
    ["asks for it over what has it", true, { elsewhere: null }, ["field"]],
    ["leaves it to what has it", "if-free", { elsewhere: null }, []],
    ["finds it free", "if-free", {}, ["field"]],
    ["finds its person in the side panel", true, { elsewhere: {} }, []],
    ["is on a touch screen", true, { touch: true }, []],
  ])("opens in a box that %s", async (_which, autoFocus, at, given) => {
    const { elsewhere, touch } = at as { elsewhere?: object | null; touch?: true };
    const { activeElement } = document;
    if (elsewhere !== undefined)
      Object.assign(document, { activeElement: { closest: () => elsewhere } });
    desktop = !touch;
    const on = page();
    on.drafts.write("exchange:run_1", "Relis", "run_1");
    const box = await open("runs", {}, { autoFocus }, on);
    Object.assign(document, { activeElement });
    // Once per effect: React runs them twice here.
    expect([...new Set(box.focused())]).toEqual(given);
    expect(box.field().selectionStart).toBe(given.length && "Relis".length);
  });

  it.each(ALL)("is back in the field after a press, or a file gone: %s", async (surface) => {
    const box = await open(surface);
    await box.write("Relis");
    // Not through the menu of `＋`, which gives the focus back to its button a frame later.
    await box.drop(file("a.pdf"), file("b.pdf"));
    await box.press("settings:file.remove a.pdf");
    expect(box.focused()).toEqual(["field"]);
    await box.land(1);
    await box.submit();
    // A dialog's own action is not the box's.
    expect(box.focused()).toEqual(surface === "studio" ? [] : ["field"]);
    // On a touch screen it would raise the keyboard.
    desktop = false;
    await box.submit();
    await box.press("settings:file.remove b.pdf");
    expect(box.focused()).toEqual([]);
  });

  it.each(ALL)("is in the field after a press beside the controls: %s", async (surface) => {
    const box = await open(surface);
    const row = box.field().parentNode!.parentNode as Drawn;
    expect((await fire(row, "onMouseDown")).prevented).toBe(true);
    expect(box.focused()).toEqual(["field"]);
    expect((await fire(row, "onMouseDown", { button: 2 })).prevented).toBe(false);
    const { prevented } = await fire(box.control("composer.attach")!, "onMouseDown");
    expect([prevented, box.focused()]).toEqual([false, []]);
  });

  it.each<[Surface, string[]]>([
    ["studio", ["Message à Comparateur", "composer.attach", "Lancer"]],
    ["runs", ["Message à Comparateur", "Période", "composer.attach", "Paramètres", "Envoyer"]],
    ["agent", ["Message à Comparateur", "Période", "composer.attach", "Paramètres", "Envoyer"]],
    [
      "assistant",
      ["Message Appstrate…", "composer.attach", "Joindre", "Contexte", "Envoyer", "Arrêter"],
    ],
  ])("goes from one control to the next, each by a name of its own: %s", async (surface, own) => {
    const box = await open(surface, {}, { onOpenFile() {} });
    await box.attach(IN_MESSAGE, file("a.pdf"), file("b.zip"));
    await box.refuse(0);
    const head = { studio: [], runs: [], agent: ["À : Comparateur"], assistant: ["À : Assistant"] };
    const files = [
      "file.previewOf a.pdf",
      "settings:file.remove a.pdf",
      "settings:file.remove b.zip",
    ];
    expect(box.controls().map(nameOf)).toEqual([
      ...head[surface],
      ...files,
      "common:btn.retry",
      ...own,
    ]);
    // The action says what keeps it.
    if (surface !== "studio")
      expect(box.control("Envoyer")!.attributes.get("aria-describedby")).toBe(
        box.by("role", "status")[0]!.attributes.get("id")!,
      );
  });
});

describe("what the box says", () => {
  it("is why it needs a message, where its surface says so, then what else it lacks", async () => {
    const needed = "Cet agent a besoin d’un message.";
    const places = [MESSAGE, { ...CONTRACT, required: true }];
    const box = await open("studio", { needed, places });
    expect(box.says()).toEqual([`${needed} composer.missing Contrat`]);
    await box.write("Relis");
    expect(box.says()).toEqual(["composer.missing Contrat"]);
    await box.attach("Contrat", file("a.pdf"));
    await box.write(" ");
    expect(box.says()).toEqual([needed]);
    await box.write("Relis");
    await box.land(0);
    expect([box.says(), box.ready()]).toEqual([[""], true]);
  });

  it("is one thing at a time, the first to do, then its host's note", async () => {
    const note = "Suit le run 1.";
    const parameters = { missing: ["Période"], check };
    const given = { places: [CONTRACT, STATEMENTS], parameters, space: ACCOUNTS };
    const box = await open("agent", given, { note });
    expect(box.says()).toEqual(["composer.missing Période"]);
    await box.show({ parameters: FILLED });
    expect(box.says()).toEqual([note]);
    await box.show({ space: SALES });
    await box.attach("Contrat", file("a.csv"));
    await box.attach("Relevés", file("b.csv"));
    await box.drop(file("c.pdf"));
    await box.show({ blocked: "Le run est en cours." });
    expect(box.says()).toEqual(["Le run est en cours."]);
    await box.show();
    expect(box.says()).toEqual(["composer.files.remove 1"]);
    await box.press("settings:file.remove a.csv");
    expect(box.says()).toEqual(["composer.files.place 1"]);
    await box.menu()!.choose("Contrat");
    expect(box.says()).toEqual(["composer.files.add 2 Comptabilité"]);
    await box.press("composer.addHere");
    await box.refuse(2);
    expect(box.says()).toEqual(["composer.files.retry 1"]);
    await box.press("common:btn.retry");
    expect(box.says()).toEqual(["composer.missing Période"]);
    await box.show({ parameters: FILLED });
    expect(box.says()).toEqual(["composer.files.wait 2"]);
  });

  it("of a file is what its host knows of it, once nothing keeps it", async () => {
    const opened: string[] = [];
    const box = await open(
      "assistant",
      {},
      {
        noteOf: ({ source }) => `${source.name} n’est pas lu.`,
        mediaOf: ({ uri }) => <img alt={uri} />,
        onOpenFile: ({ name }) => opened.push(name),
      },
    );
    await act(async () => box.drafts.put(box.draftKey, { text: "", files: [STORED] }));
    await box.attach(IN_MESSAGE, file("a.pdf"));
    expect(box.chips()).toEqual([
      "bilan.pdf1 obilan.pdf n’est pas lu.",
      "settings:file.uploadinga.pdf1 o",
    ]);
    await box.land(0);
    expect(box.chips()[1]).toBe("a.pdf1 oa.pdf n’est pas lu.");
    await box.attach(IN_MESSAGE, file("gros.pdf", 101));
    expect(box.says()).toEqual([
      "bilan.pdf n’est pas lu.",
      "a.pdf n’est pas lu.",
      "composer.files.remove 1",
    ]);
    expect(box.by("role", "alert").map(nameOf)).toEqual(["gros.pdf. settings:file.tooLarge 100 o"]);
    expect(box.by("alt", STORED.uri)).toHaveLength(1);
    await box.press("file.previewOf a.pdf");
    expect(opened).toEqual(["a.pdf"]);
    // A page opens what it has itself.
    expect(box.control("file.previewOf bilan.pdf")).toBeUndefined();
  });

  it("of an image is the image, for as long as it is there", async () => {
    const made = spyOn(URL, "createObjectURL").mockReturnValue("blob:photo");
    const freed = spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const held = () => made.mock.calls.length - freed.mock.calls.length;
    const box = await open("studio");
    await box.attach(IN_MESSAGE, file("photo.png"));
    await box.land(0);
    expect([box.by("alt", "")[0]!.src, held()]).toEqual(["blob:photo", 1]);
    await box.press("settings:file.remove");
    expect(held()).toBe(0);
    made.mockRestore();
    freed.mockRestore();
  });

  it("is not sent by the form of a dialog opened from it", async () => {
    const box = await open("runs");
    await box.write("Relis");
    // React hands it on to the form the dialog was opened from.
    expect((await fire(box.control("Paramètres")!, "onSubmit")).prevented).toBe(false);
    expect(box.sent).toEqual([]);
  });
});
