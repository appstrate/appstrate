// SPDX-License-Identifier: Apache-2.0

/**
 * A reply names the conversation's files: an inline code that is a file's name, or a link to its
 * `appfile://` address, opens it. Rendered through `MarkdownText`, mounted on a document reduced to
 * what react-dom writes, so a click runs the handler the reader's would.
 */

import { afterEach, beforeAll, afterAll, describe, expect, it } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { TextMessagePartProvider } from "@assistant-ui/react";
import { MarkdownText } from "../src/ui/markdown-text.tsx";
import { hasReply, replyFilesOf, ReplyFilesProvider } from "../src/ui/reply-files.ts";
import {
  ChatHostProvider,
  type ConversationFile,
  type OpenFile,
  type OpenFileTarget,
} from "../src/ui/runtime-context.ts";
import { testHost } from "./test-host.ts";
import { assistantEntry, stepEntry, userEntry } from "./thread-fixture.tsx";

const NEW = { id: "file_report_new", name: "report.md", spaceId: "spc_b" };
const OLD = { id: "file_report_old", name: "report.md", spaceId: "spc_a" };
const NOTES = { id: "file_notes_001", name: "mes notes.md", spaceId: "spc_a" };
const FILES: ConversationFile[] = [NEW, NOTES, OLD];

describe("replyFilesOf", () => {
  const files = replyFilesOf(FILES);

  it("finds a file by its whole name, trimmed, the most recent of that name", () => {
    expect(files.named("report.md")).toBe(NEW);
    expect(files.named("  mes notes.md ")).toBe(NOTES);
    expect(files.byId(OLD.id)).toBe(OLD);
  });

  it("finds a name written in the other Unicode form, both ways", () => {
    const [nfc, nfd] = ["r\u00e9sum\u00e9.md", "re\u0301sume\u0301.md"];
    for (const [stored, written] of [
      [nfd, nfc],
      [nfc, nfd],
    ] as const) {
      const file = { id: "file_accents1", name: stored };
      expect(replyFilesOf([file]).named(written)).toBe(file);
    }
  });

  it("finds a file stored with spaces around its name", () => {
    const file = { id: "file_spaces_01", name: " devis.pdf " };
    expect(replyFilesOf([file]).named("devis.pdf")).toBe(file);
  });

  it("finds none for a path, a part of a name, another case or nothing", () => {
    for (const text of ["/workspace/report.md", "src/report.md", "report", "Report.md", " "]) {
      expect(files.named(text)).toBeUndefined();
    }
    expect(replyFilesOf([{ id: "file_unnamed1", name: "" }]).named(" ")).toBeUndefined();
  });
});

describe("hasReply", () => {
  it("is false until the assistant wrote something, stored or being written", () => {
    const entries = [userEntry("1", "bonjour"), stepEntry("2", "retry")];
    expect(hasReply({ entries, live: [] })).toBe(false);
    expect(hasReply({ entries: [...entries, assistantEntry("3", "oui")], live: [] })).toBe(true);
    const live = [{ turn_id: "trn_1", message: "m", seq: 1, parts: [] }];
    expect(hasReply({ entries, live })).toBe(true);
  });
});

function reply(
  text: string,
  files: readonly ConversationFile[] | null,
  openFile: OpenFile = () => {},
) {
  const host = testHost({
    openFile,
    useConversationFiles: () => files,
    t: (key, params) => (params ? `${key} ${params.name}` : key),
  });
  return (
    <ChatHostProvider value={host}>
      <ReplyFilesProvider conversationId="chs_1" active>
        <TextMessagePartProvider text={text}>
          <MarkdownText />
        </TextMessagePartProvider>
      </ReplyFilesProvider>
    </ChatHostProvider>
  );
}
const html = (text: string, files: readonly ConversationFile[] | null = FILES) =>
  renderToStaticMarkup(reply(text, files)).replace(/^<div[^>]*>|<\/div>$/g, "");

describe("a file's name in a reply", () => {
  it("is a button said by its own text, still inline code", () => {
    const out = html("Voir `report.md`.");
    expect(out).toMatch(
      /^<p>Voir <button type="button" title="file\.previewOf report\.md"[^>]*><code>report\.md<\/code><\/button>\.<\/p>$/,
    );
    expect(out).not.toContain("aria-label");
  });

  it("reads as the text around it, underlined on every pointer", () => {
    for (const text of ["Voir `report.md`.", `Voir [le rapport](appfile://${NEW.id}).`]) {
      const classes = html(text)
        .match(/<button[^>]* class="([^"]*)"/)![1]!
        .split(" ");
      expect(classes).toEqual(
        expect.arrayContaining([
          "inline-block",
          "max-w-full",
          "text-[length:inherit]",
          "leading-[inherit]",
          "underline",
        ]),
      );
      expect(classes.filter((name) => name.startsWith("desktop-pointer:"))).toEqual([]);
    }
  });

  it("stays code when it is a path, a command or an unknown name", () => {
    for (const text of ["/workspace/audit/report.md", "cat report.md", "other.md"]) {
      expect(html(`Voir \`${text}\`.`)).toBe(`<p>Voir <code>${text}</code>.</p>`);
    }
  });

  it("stays plain outside code and in a code block", () => {
    expect(html("Voir report.md, **report.md**.")).not.toContain("<button");
    for (const block of ["```\nreport.md\n```", "```md\nreport.md\n```", "    report.md"]) {
      expect(html(block)).toContain("<pre");
      expect(html(block)).not.toContain("<button");
    }
  });

  it("is plain code for a reader of no file", () => {
    expect(html("Voir `report.md`.", null)).toBe("<p>Voir <code>report.md</code>.</p>");
  });

  it("becomes a button once its closing backtick is written, never on the name's first letters", () => {
    // `report.md` is a file, and so is what is written of it at one point.
    const files = [...FILES, { id: "file_prefix_01", name: "report" }];
    const text = "Voir `report.md` puis";
    const closed = text.indexOf("` ") + 1;
    for (let length = 1; length <= text.length; length++) {
      expect(html(text.slice(0, length), files).includes("<button")).toBe(length >= closed);
    }
  });
});

describe("a link to a file's address", () => {
  it("is a button said by its own text", () => {
    const out = html(`[le rapport](appfile://${NEW.id})`);
    expect(out).toMatch(/^<p><button type="button" title="file\.previewOf report\.md"/);
    expect(out).toContain(">le rapport</button>");
    expect(out).not.toContain("aria-label");
    expect(out).not.toContain("appfile:");
  });

  it("holds no control of its own: a file's name or an image in a link", () => {
    const out = html(
      `[\`report.md\` ![vue](https://a.example/i.png)](appfile://${NEW.id}) [\`report.md\`](https://a.example/)`,
    );
    expect(out.match(/<button/g)).toHaveLength(1);
    expect(out.match(/<a /g)).toHaveLength(1);
  });

  it("without a text, is named after its file, and nothing when the list does not hold it", () => {
    for (const blank of ["", " "]) {
      expect(html(`[${blank}](appfile://${NEW.id})`)).toContain(">report.md</button>");
      expect(html(`Voir [${blank}](appfile://file_elsewhere).`)).toBe("<p>Voir .</p>");
    }
    expect(html(`Voir [](appfile://${NEW.id}).`, null)).toBe("<p>Voir .</p>");
  });

  it("is its text for a reader of no file", () => {
    expect(html(`[le rapport](appfile://${NEW.id})`, null)).toBe("<p>le rapport</p>");
  });

  it("lets no other address through: a script, data, a malformed or an image's file address", () => {
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,x",
      "appfile://file_x",
      `appfile://${NEW.id}/../x`,
      `appfile:javascript:${NEW.id}`,
      `APPFILE://${NEW.id}`,
    ]) {
      expect(html(`[lien](${url})`)).toBe("<p>lien</p>");
    }
    expect(html(`![vue](appfile://${NEW.id})`)).toBe("<p><span>vue</span></p>");
    expect(html("[site](https://a.example/)")).toContain('href="https://a.example/"');
  });
});

/** The nodes react-dom writes: no layout, no event dispatch, no parsing. */
class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  nodeValue = "";
  style = {};
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    readonly ownerDocument: unknown,
  ) {}
  get tagName() {
    return this.nodeName;
  }
  get textContent(): string {
    return this.nodeType === 3
      ? this.nodeValue
      : this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value) this.appendChild(text(value));
  }
  appendChild(node: FakeNode) {
    return this.insertBefore(node, null);
  }
  insertBefore(node: FakeNode, before: FakeNode | null) {
    node.parentNode?.removeChild(node);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : Infinity, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node: FakeNode) {
    this.childNodes = this.childNodes.filter((child) => child !== node);
    node.parentNode = null;
    return node;
  }
  setAttribute() {}
  removeAttribute() {}
  addEventListener() {}
  removeEventListener() {}
  /** The handler React holds for the first element of this tag, called as its click would. */
  click(tag: string) {
    const target = this.all(tag)[0];
    if (!target) throw new Error(`no ${tag}`);
    const key = Object.keys(target).find((name) => name.startsWith("__reactProps$"))!;
    (target as unknown as Record<string, { onClick: () => void }>)[key]!.onClick();
  }
  all(tag: string): FakeNode[] {
    return this.childNodes.flatMap((node) => [
      ...(node.nodeName === tag.toUpperCase() ? [node] : []),
      ...node.all(tag),
    ]);
  }
}
const doc = {
  nodeType: 9,
  activeElement: null,
  addEventListener() {},
  removeEventListener() {},
  createElement: (tag: string) => new FakeNode(1, tag.toUpperCase(), doc),
  createTextNode: (value: string) => text(value),
} as Record<string, unknown>;
const text = (value: string) => Object.assign(new FakeNode(3, "#text", doc), { nodeValue: value });

describe("opening a file from a reply", () => {
  const globals = globalThis as Record<string, unknown>;
  const names = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"];
  const saved = names.map((name) => Object.getOwnPropertyDescriptor(globals, name));
  beforeAll(() => {
    const window = { document: doc, HTMLIFrameElement: class {} };
    Object.assign(globals, { window, document: doc, IS_REACT_ACT_ENVIRONMENT: true });
  });
  afterAll(() =>
    names.forEach((name, i) => {
      if (saved[i]) Object.defineProperty(globals, name, saved[i]);
      else delete globals[name];
    }),
  );
  let root: Root | undefined;
  afterEach(async () => {
    await act(async () => root?.unmount());
  });

  const mount = async (node: React.ReactNode) => {
    const body = new FakeNode(1, "DIV", doc);
    root = createRoot(body as unknown as HTMLElement);
    await act(async () => root!.render(node));
    return body;
  };
  const opened = async (markdown: string) => {
    const targets: OpenFileTarget[] = [];
    const body = await mount(reply(markdown, FILES, (file) => targets.push(file)));
    body.click("button");
    return targets;
  };

  it("hands the host the most recent file of that name, with its space", async () => {
    expect(await opened("Voir `report.md`.")).toEqual([NEW]);
  });

  it("hands it the listed file a link names", async () => {
    expect(await opened(`[l'ancien](appfile://${OLD.id})`)).toEqual([OLD]);
  });

  it("hands it a file the list does not hold by its id, under the link's text", async () => {
    expect(await opened("[un vieux rapport](appfile://file_elsewhere)")).toEqual([
      { id: "file_elsewhere", name: "un vieux rapport" },
    ]);
  });

  it("turns a name into a button as its file joins the list, and draws nothing for the same list", async () => {
    let list: ConversationFile[] = [];
    // The button asks for its label each time it is drawn.
    let draws = 0;
    const t = (key: string) => (draws++, key);
    const host = testHost({ useConversationFiles: () => list, t });
    const part = (
      <TextMessagePartProvider text="Voir `report.md`.">
        <MarkdownText />
      </TextMessagePartProvider>
    );
    const page = () => (
      <ChatHostProvider value={host}>
        <ReplyFilesProvider conversationId="chs_1" active>
          {part}
        </ReplyFilesProvider>
      </ChatHostProvider>
    );
    const body = await mount(page());
    expect(body.all("button")).toHaveLength(0);
    list = [NEW];
    await act(async () => root!.render(page()));
    expect(body.all("button")).toHaveLength(1);
    expect(body.textContent).toBe("Voir report.md.");
    const settled = draws;
    expect(settled).toBeGreaterThan(0);
    await act(async () => root!.render(page()));
    expect(draws).toBe(settled);
  });
});
