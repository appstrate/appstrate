// SPDX-License-Identifier: Apache-2.0

/** The library's Lexical field over the page's drafts, mounted with what the composer gives it. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useAui } from "@assistant-ui/react";
import { LexicalComposerInput } from "@assistant-ui/react-lexical";
import { HistoryExtension } from "@lexical/history";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $getRoot,
  $isElementNode,
  $isTextNode,
  CONTROLLED_TEXT_INSERTION_COMMAND,
  KEY_ESCAPE_COMMAND,
  SKIP_DOM_SELECTION_TAG,
  UNDO_COMMAND,
  configExtension,
  type LexicalCommand,
  type LexicalEditor,
} from "lexical";
import type { Drafts } from "@appstrate/ui/composer/drafts";
import { markdownDirectiveFormatter } from "@appstrate/shared-types/chat/directives";
import { installPlainDocument } from "../../ui/test/plain-document.ts";
import { ComposerDirectiveChip } from "../src/ui/directive-chip.tsx";
import { DraftComposerScope } from "../src/ui/draft-composer.tsx";
import { KeepPlace } from "../src/ui/keep-place.tsx";
import { testDrafts } from "./test-host.ts";
import { ThreadRuntime } from "./thread-fixture.tsx";

/** What Lexical asks of a node beyond what React does. */
const LEXICAL_NODE = {
  parentElement: {
    configurable: true,
    get(this: Node) {
      return this.parentNode;
    },
  },
  nextSibling: {
    configurable: true,
    get(this: ChildNode) {
      const beside = [...(this.parentNode?.childNodes ?? [])];
      return beside[beside.indexOf(this) + 1] ?? null;
    },
  },
  remove: {
    configurable: true,
    value(this: ChildNode) {
      this.parentNode?.removeChild(this);
    },
  },
  replaceChild: {
    configurable: true,
    value(this: Node, child: Node, old: Node) {
      this.insertBefore(child, old);
      return this.removeChild(old);
    },
  },
};
// Before the document's own, which takes `Node` away.
afterAll(() => {
  for (const name of Object.keys(LEXICAL_NODE)) Reflect.deleteProperty(Node.prototype, name);
  Reflect.deleteProperty(MutationObserver.prototype, "takeRecords");
});
const newRoot = installPlainDocument();
beforeAll(() => {
  Object.defineProperties(Node.prototype, LEXICAL_NODE);
  Object.assign(MutationObserver.prototype, { takeRecords: () => [] });
  Object.assign(document, { defaultView: window });
});

let root: Root;
let drafts: Drafts;
let editor: LexicalEditor;
/** The client the field reads, and the one its page has outside the scope. */
let field: ReturnType<typeof useAui>;
let page: ReturnType<typeof useAui>;
/** Lexical draws again whole after an error it only prints. */
let printed: ReturnType<typeof spyOn>;

beforeEach(() => {
  root = createRoot(newRoot());
  drafts = testDrafts().drafts;
  printed = spyOn(console, "error");
});
afterEach(async () => {
  await act(async () => root.unmount());
  const errors = [...printed.mock.calls];
  printed.mockRestore();
  expect(errors).toEqual([]);
});

/** The library's own undo, which it leaves out when it is loaded with no window. */
const EXTENSIONS = [configExtension(HistoryExtension, { disabled: false })];

function InField() {
  const [held] = useLexicalComposerContext();
  editor = held;
  field = useAui();
  return null;
}
function OnPage() {
  page = useAui();
  return null;
}

/** The box of the draft `at`, on a page that keys it by its draft. */
const show = (at: string, escape?: () => void) =>
  act(async () =>
    root.render(
      <ThreadRuntime messages={[]}>
        <OnPage />
        <DraftComposerScope
          key={at}
          subscribe={drafts.subscribe}
          read={() => drafts.get(at).text}
          write={(text) => drafts.write(at, text, null)}
          escape={escape}
        >
          <LexicalComposerInput
            autoFocus={false}
            submitMode="none"
            formatter={markdownDirectiveFormatter}
            directiveChip={ComposerDirectiveChip}
            extensions={EXTENSIONS}
          >
            <KeepPlace />
            <InField />
          </LexicalComposerInput>
        </DraftComposerScope>
      </ThreadRuntime>,
    ),
  );

/** `command` as a key gives it: the field goes by its own caret then, and this document has none. */
function press<P>(command: LexicalCommand<P>, payload: P) {
  Object.assign(window, { event: { type: "keydown", key: "a" } });
  editor.dispatchCommand(command, payload);
  Object.assign(window, { event: undefined });
}
const type = (text: string) => press(CONTROLLED_TEXT_INSERTION_COMMAND, text);
/** Puts the caret after `offset` characters of the first line. */
const caretTo = (offset: number) =>
  editor.update(() => {
    const line = $getRoot().getFirstChildOrThrow();
    const text = $isElementNode(line) ? line.getFirstChild() : null;
    if ($isTextNode(text)) text.select(offset, offset);
    else $getRoot().selectEnd();
  });
const shown = () =>
  editor.getEditorState().read(() =>
    $getRoot()
      .getChildren()
      .map((line) => line.getTextContent())
      .join("\n"),
  );

const CHIP = markdownDirectiveFormatter.serialize({
  id: "@acme/devis",
  type: "skill",
  label: "devis",
});

describe("the field over a draft of the page", () => {
  it("opens on the draft, holds each key in it, and shows what the page writes there", async () => {
    drafts.write("a", "bon", null);
    await show("a");
    expect(shown()).toBe("bon");
    await act(async () => caretTo(3));
    await act(async () => type("jour"));
    expect([drafts.get("a").text, shown()]).toEqual(["bonjour", "bonjour"]);
    await act(async () => drafts.write("a", "au\nrevoir", null));
    expect(shown()).toBe("au\nrevoir");
    expect(field.composer.getState()).toMatchObject({ text: "au\nrevoir", isEmpty: false });
  });

  it("leaves the library's own composer empty", async () => {
    await show("a");
    await act(async () => caretTo(0));
    await act(async () => type("bonjour"));
    expect([drafts.get("a").text, page.composer.getState().text]).toEqual(["bonjour", ""]);
  });

  it("loses nothing the page writes between two keys", async () => {
    await show("a");
    await act(async () => caretTo(0));
    // As a browser runs it: React draws in its own time, the next key comes before the next task.
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    const microtasks = async () => {
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    };
    type("un");
    await microtasks();
    drafts.put("a", { text: "deux" });
    await microtasks();
    type("!");
    await Bun.sleep(5);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    expect([drafts.get("a").text, shown()]).toEqual(["un!\n\ndeux", "un!\n\ndeux"]);
  });

  it("keeps the caret where it is, and out of a page whose focus is elsewhere", async () => {
    await show("a");
    await act(async () => caretTo(0));
    await act(async () => type("bonjour"));
    await act(async () => caretTo(3));
    const tags: string[] = [];
    const off = editor.registerUpdateListener((update) => void tags.push(...update.tags));
    await act(async () => drafts.put("a", { text: "à demain" }));
    off();
    expect(tags).toContain(SKIP_DOM_SELECTION_TAG);
    await act(async () => type("!"));
    expect(drafts.get("a").text).toBe("bon!jour\n\nà demain");
    // Another text altogether has no such place: its end.
    await act(async () => drafts.write("a", "au revoir", null));
    await act(async () => type("!"));
    expect(drafts.get("a").text).toBe("au revoir!");
  });

  it("stands after what the page writes in an empty field", async () => {
    await show("a");
    await act(async () => caretTo(0));
    await act(async () => drafts.put("a", { text: "à demain" }));
    await act(async () => type("!"));
    expect(drafts.get("a").text).toBe("à demain!");
  });

  it("keeps it beside a chip and on an empty line too", async () => {
    const text = `à ${CHIP}${CHIP} et\n\n${CHIP}`;
    /** Where the caret may stand: in a line, before one of its children, or in a text. */
    const places: [line: number, child: number, offset: number | null][] = [
      [0, 0, 0],
      [0, 0, 2],
      [0, 1, null],
      [0, 2, null],
      [0, 3, 0],
      [0, 3, 3],
      [1, 0, null],
      [2, 0, null],
      [2, 1, null],
    ];
    const typedAt = async ([line, child, offset]: (typeof places)[number], written: string) => {
      const at = `${line}:${child}:${offset}:${written}`;
      drafts.write(at, text, null);
      await show(at);
      await act(async () =>
        editor.update(() => {
          const held = $getRoot().getChildAtIndex(line);
          const inside = $isElementNode(held) ? held.getChildAtIndex(child) : null;
          if (offset !== null && $isTextNode(inside)) inside.select(offset, offset);
          else if ($isElementNode(held)) held.select(child, child);
        }),
      );
      await act(async () => drafts.put(at, { text: written }));
      await act(async () => type("!"));
      return drafts.get(at).text;
    };
    for (const place of places) {
      const alone = await typedAt(place, "");
      expect(alone).toHaveLength(text.length + 1);
      expect(await typedAt(place, "suite")).toBe(`${alone}\n\nsuite`);
    }
  });

  it("gives Escape to what it stops, and to the page when it stops nothing", async () => {
    let [taken, stopped] = [0, 0];
    const key = { preventDefault: () => void taken++ } as KeyboardEvent;
    await show("a");
    await act(async () => press(KEY_ESCAPE_COMMAND, key));
    expect([taken, stopped]).toEqual([0, 0]);
    await show("a", () => stopped++);
    await act(async () => press(KEY_ESCAPE_COMMAND, key));
    expect([taken, stopped]).toEqual([1, 1]);
  });

  it("refuses what the draft does not hold", async () => {
    await show("a");
    const { composer } = field;
    for (const call of [
      () => composer.send(),
      () => composer.reset(),
      () => composer.addAttachment(new File([], "a.txt")),
      () => composer.setQuote(undefined),
    ])
      expect(call).toThrow("the page's draft holds this");
  });

  it("undoes what the page writes later, and never the text it opened on", async () => {
    for (const opened of ["", "bon", `à ${CHIP}`]) {
      drafts.write(opened, opened, null);
      await show(opened);
      await act(async () => press(UNDO_COMMAND, undefined));
      expect([drafts.get(opened).text, shown()]).toEqual([opened, opened]);
      await act(async () => drafts.put(opened, { text: "suite" }));
      expect(shown()).toBe(opened ? `${opened}\n\nsuite` : "suite");
      await act(async () => press(UNDO_COMMAND, undefined));
      expect([drafts.get(opened).text, shown()]).toEqual([opened, opened]);
    }
  });

  it("never gives back another draft's text by undo", async () => {
    drafts.write("b", "deuxième", null);
    await show("a");
    await act(async () => caretTo(0));
    await act(async () => type("premier"));
    await show("b");
    await act(async () => press(UNDO_COMMAND, undefined));
    expect([drafts.get("a").text, drafts.get("b").text]).toEqual(["premier", "deuxième"]);
    expect(shown()).toBe("deuxième");
    await act(async () => caretTo(8));
    await act(async () => type(" essai"));
    await act(async () => press(UNDO_COMMAND, undefined));
    expect([drafts.get("b").text, shown()]).toEqual(["deuxième", "deuxième"]);
  });
});
