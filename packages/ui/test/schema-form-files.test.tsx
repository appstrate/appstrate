// SPDX-License-Identifier: Apache-2.0

/**
 * The file field of a form: what it says, what it takes, and what it writes among the form's values.
 * Whether it has the focus as the form arrives is in `schema-form-focus.test.tsx`.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { strippedDataUri } from "@appstrate/core/file-uri";
import { UPLOAD_MAX_BYTES } from "@appstrate/core/storage";
import { SchemaForm, type SchemaFormProps } from "../src/schema-form/index.tsx";
import { dropOn, fire, installComposerDocument } from "./composer-document.ts";
import { formFiles } from "./form-files.ts";
import { elementsOf, installPlainDocument, propsOf, type Drawn } from "./plain-document.ts";

const container = installPlainDocument();
const { picker, choose } = installComposerDocument();

const mounted: (() => void)[] = [];
afterEach(() => mounted.splice(0).forEach((leave) => leave()));

const ONE = { type: "string", format: "uri", contentMediaType: "application/pdf" };
const LIST = { type: "array", items: ONE };

const pdf = (name: string) => new File(["x"], `${name}.pdf`, { type: "application/pdf" });
const notes = new File(["x"], "notes.txt", { type: "text/plain" });
const NOT_A_PDF = "notes.txt: settings:file.formats .pdf";

interface Values {
  field?: unknown;
  note?: string;
}

/** A form of one file field and a text. Its uploads are answered by hand, by the name of their file. */
async function open(
  field: object,
  value?: unknown,
  { constraint, ...props }: Partial<SchemaFormProps> & { constraint?: object } = {},
) {
  const sent = new Map<string, PromiseWithResolvers<string> & { signal: AbortSignal }>();
  const files = formFiles({
    upload: (file, signal) => {
      const answer = Promise.withResolvers<string>();
      signal.addEventListener("abort", () => answer.reject(signal.reason));
      sent.set(file.name, { ...answer, signal });
      return answer.promise;
    },
  });
  const wrapper = {
    schema: { type: "object", properties: { field, note: { type: "string" } } },
    file_constraints: constraint && { field: constraint },
  } as SchemaFormProps["wrapper"];
  const written: Values[] = [];
  let set!: (values: Values) => void;
  function Form(given: Partial<SchemaFormProps>) {
    const [values, setValues] = useState<Values>({ field: value });
    set = setValues;
    return (
      <SchemaForm
        wrapper={wrapper}
        files={files}
        formData={values}
        onChange={({ formData }) => {
          written.push(formData as Values);
          setValues(formData as Values);
        }}
        {...props}
        {...given}
      />
    );
  }
  const at = container();
  const root = createRoot(at);
  const leave = () => act(() => root.unmount());
  mounted.push(leave);
  const show = (given: Partial<SchemaFormProps> = {}) =>
    act(async () => root.render(<Form {...given} />));
  await show();

  const byId = (id: string) => elementsOf(at).find((node) => node.attributes.get("id") === id);
  const removals = () => elementsOf(at).filter((node) => node.attributes.has("data-remove-file"));
  const nameOf = (removal: Drawn) =>
    removal.attributes.get("aria-label")!.replace("settings:file.remove ", "");
  const control = () => byId("root_field");
  return {
    at,
    sent,
    byId,
    /** What was written in the field. */
    written: () => written.map((values) => values.field),
    values: () => written.at(-1),
    leave,
    show,
    control,
    removals,
    /** The files drawn: the name of each, then that it goes up, or what refuses it. */
    drawn: () =>
      removals().map((removal) => {
        const reason = byId(removal.attributes.get("aria-describedby") ?? "")?.textContent;
        const going = removal.parentNode!.textContent!.startsWith("settings:file.uploading");
        return [nameOf(removal), going ? "going" : reason].filter(Boolean).join(": ");
      }),
    set: (values: Values) => act(async () => set(values)),
    type: (note: string) =>
      act(async () => propsOf(byId("root_note")!).onChange({ target: { value: note } })),
    take: async (...chosen: File[]) => {
      await fire(control()!, "onClick");
      await choose(...chosen);
    },
    remove: (name: string) =>
      fire(
        removals().find((removal) => nameOf(removal) === name)!,
        "onClick",
      ),
    land: (name: string) => act(async () => sent.get(`${name}.pdf`)!.resolve(`upload://${name}`)),
    fail: (name: string, code?: string) =>
      act(async () => sent.get(`${name}.pdf`)!.reject(Object.assign(new Error(), { code }))),
  };
}

describe("what a file field says", () => {
  it.each([
    ["the zone of a single one", ONE, undefined],
    ["the zone of an empty list", LIST, []],
    ["the button of a list that holds one", LIST, ["upload://a"]],
  ])("is its label, its description and its error, tied to %s", (_, field, value) => {
    const wrapper = {
      schema: {
        type: "object",
        properties: { field: { ...field, title: "Pieces", description: "Signed." } },
        required: ["field"],
      },
    } as SchemaFormProps["wrapper"];
    const html = renderToStaticMarkup(
      <SchemaForm
        wrapper={wrapper}
        files={formFiles()}
        formData={{ field: value }}
        extraErrors={{ field: { __errors: ["refused"] } } as never}
      />,
    );
    const control = html.match(/<[^>]* id="root_field"[^>]*>/g);
    expect(control).toHaveLength(1);
    expect(control![0]).toMatch(/^<button .*type="button"/);
    expect(control![0]).toContain('aria-labelledby="root_field-label root_field"');
    // Its own name, after the label's: never the formats and the size a zone holds.
    expect(html.match(/settings:file\.addFile/g)).toHaveLength(1);
    expect(control![0]).toContain('aria-describedby="root_field__error"');
    expect(html.match(/<label [^>]*>[^<]*</g)).toEqual([
      expect.stringMatching(/id="root_field-label" for="root_field">Pieces \*<$/),
    ]);
    expect(html.match(/>Signed\.</g)).toHaveLength(1);
    expect(html).toMatch(/<ul id="root_field__error"[^>]*><li[^>]*>refused</);
  });

  it("is its label over the whole of it, a full one included, which has no control left", async () => {
    const { at, byId, control } = await open({ ...ONE, title: "Pieces" }, "upload://a");
    expect(control()).toBeUndefined();
    const group = elementsOf(at).find((node) => node.attributes.get("role") === "group")!;
    expect(byId(group.attributes.get("aria-labelledby")!)!.textContent).toBe("Pieces");
    expect(group.textContent).toBe("a");
  });

  it("is in an empty zone the formats and the size it takes, the platform's at most", async () => {
    const said = async (constraint?: object, field = ONE) =>
      (await open(field, undefined, { constraint })).control()!.textContent;
    const ANY = { ...ONE, contentMediaType: "application/octet-stream" };
    expect(await said(undefined, ANY)).toBe("settings:file.dragDrop");
    expect(await said()).toBe("settings:file.dragDropsettings:file.formats .pdf");
    expect(await said({ max_size: 2048 }, ANY)).toBe(
      "settings:file.dragDropsettings:file.maxSize 2.0 KB",
    );
    expect(await said({ max_size: 2 * UPLOAD_MAX_BYTES }, ANY)).toBe(
      "settings:file.dragDropsettings:file.maxSize 100 MB",
    );
  });

  it("is what its host knows of each file it holds, whoever that host is by then", async () => {
    const stored = "appfile://file_1";
    const own = "upload://2";
    const inline = strippedDataUri("application/pdf", "bail.pdf");
    const { at, show, drawn } = await open(LIST, [stored, own, "https://x.test", inline]);
    expect(drawn()).toEqual(["file_1", "2", "bail.pdf"]);
    const known: Record<string, ReturnType<ReturnType<typeof formFiles>["fileOf"]>> = {
      [stored]: { uri: stored, name: "mars.pdf", type: "application/pdf", size: 2048 },
      [own]: new File(["x"], "scan.png", { type: "image/png" }),
    };
    await show({ files: formFiles({ fileOf: (uri) => known[uri] }) });
    expect(drawn()).toEqual(["mars.pdf", "scan.png", "bail.pdf"]);
    expect(at.textContent).toContain("mars.pdf2.0 KB");
    // The picture of the one whose bytes are here.
    expect(elementsOf(at).filter(({ tagName }) => tagName === "IMG")).toHaveLength(1);
  });
});

describe("the value of the form", () => {
  it("is what the field shows, set or reset from outside", async () => {
    const { set, drawn } = await open(LIST, ["upload://a"]);
    await set({ field: ["upload://b", "upload://c"] });
    expect(drawn()).toEqual(["b", "c"]);
    await set({});
    expect(drawn()).toEqual([]);
  });

  it("takes the files of a choice together, once all are up, in the order they were chosen", async () => {
    const { take, land, drawn, written } = await open(LIST, ["upload://kept"]);
    await take(pdf("a"), pdf("b"), pdf("c"));
    expect(drawn()).toEqual(["kept", "a.pdf: going", "b.pdf: going", "c.pdf: going"]);
    await land("c");
    await land("a");
    expect(written()).toEqual([]);
    await land("b");
    expect(written()).toEqual([["upload://kept", "upload://a", "upload://b", "upload://c"]]);
    expect(drawn()).toEqual(["kept", "a", "b", "c"]);
  });

  it("keeps the file it is given while another goes up", async () => {
    const { take, set, land, written } = await open(LIST, ["upload://a"]);
    await take(pdf("b"));
    await set({ field: ["upload://a", "upload://c"] });
    await land("b");
    expect(written()).toEqual([["upload://a", "upload://c", "upload://b"]]);
  });

  it("keeps what is typed elsewhere in the form while a file goes up", async () => {
    const { take, type, land, values } = await open(ONE);
    await take(pdf("a"));
    await type("typed");
    await land("a");
    expect(values()).toEqual({ field: "upload://a", note: "typed" });
  });

  it("loses the file taken away: one of a list, or the only one", async () => {
    const list = await open(LIST, ["upload://a", "upload://b"]);
    await list.remove("a");
    expect(list.written()).toEqual([["upload://b"]]);
    const one = await open(ONE, "upload://a");
    await one.remove("a");
    expect(one.values()).toEqual({});
    expect(one.control()).toBeDefined();
  });
});

describe("a choice of files", () => {
  it("is offered while there is room", async () => {
    const { control, take, land, remove } = await open({ ...LIST, maxItems: 2 }, ["upload://a"]);
    await take(pdf("b"));
    await land("b");
    expect(control()).toBeUndefined();
    await remove("a");
    expect(control()).toBeDefined();
    expect((await open(ONE, "upload://a")).control()).toBeUndefined();
  });

  it("has each judged by itself: the refused ones are not sent, and go at the next one", async () => {
    const { take, land, remove, drawn, sent } = await open(LIST);
    await take(notes, pdf("a"));
    expect(drawn()).toEqual([NOT_A_PDF, "a.pdf: going"]);
    await land("a");
    expect(drawn()).toEqual(["a", NOT_A_PDF]);
    await take(pdf("b"), notes);
    expect(drawn()).toEqual(["a", "b.pdf: going", NOT_A_PDF]);
    await land("b");
    expect([...sent.keys()]).toEqual(["a.pdf", "b.pdf"]);
    await remove("a");
    expect(drawn()).toEqual(["b"]);
    await take(notes);
    await remove("notes.txt");
    expect(drawn()).toEqual(["b"]);
  });

  it("has none above what the platform takes, whatever the field declares", async () => {
    const { take, drawn, sent } = await open(ONE, undefined, {
      constraint: { max_size: 2 * UPLOAD_MAX_BYTES },
    });
    await take(Object.defineProperty(pdf("a"), "size", { value: UPLOAD_MAX_BYTES + 1 }));
    expect(drawn()).toEqual(["a.pdf: settings:file.tooLarge 100 MB"]);
    expect(sent.size).toBe(0);
  });

  it("is held to the room that is left, and says what it does not take", async () => {
    const one = await open(ONE);
    await one.take(pdf("a"), pdf("b"));
    expect(one.drawn()).toEqual(["a.pdf: going", "b.pdf: settings:file.maxFiles 1"]);
    await one.land("a");
    expect(one.written()).toEqual(["upload://a"]);
    const list = await open({ ...LIST, maxItems: 2 }, ["upload://kept"]);
    await list.take(pdf("a"), pdf("b"));
    expect(list.drawn()).toEqual(["kept", "a.pdf: going", "b.pdf: settings:file.maxFiles 2"]);
  });

  it("keeps the files that are up when another fails, whose reason is said at once", async () => {
    const { take, land, fail, drawn, written } = await open(LIST, ["upload://kept"]);
    await take(pdf("a"), pdf("b"), pdf("c"));
    await fail("a", "internal_error");
    const broken = expect.stringMatching(/^a\.pdf: common:apiError\.internal_error /);
    expect(drawn()).toEqual(["kept", broken, "b.pdf: going", "c.pdf: going"]);
    await land("b");
    await fail("c");
    expect(written()).toEqual([["upload://kept", "upload://b"]]);
    expect(drawn()).toEqual(["kept", "b", broken, "c.pdf: settings:file.failed"]);
  });

  it("writes nothing when none of it is taken", async () => {
    const { take, fail, written } = await open(LIST);
    await take(notes);
    await take(pdf("a"));
    await fail("a");
    expect(written()).toEqual([]);
  });
});

describe("a file on its way", () => {
  it("can be taken away, which stops it and leaves the others on theirs", async () => {
    const { take, remove, land, drawn, sent, written } = await open(LIST);
    await take(pdf("a"), notes, pdf("b"), pdf("c"));
    await land("a");
    // One that is up, and waits for the others, as well.
    await remove("a.pdf");
    await remove("b.pdf");
    expect(sent.get("b.pdf")!.signal.aborted).toBe(true);
    expect(sent.get("c.pdf")!.signal.aborted).toBe(false);
    expect(drawn()).toEqual(["c.pdf: going"]);
    await land("c");
    expect(written()).toEqual([["upload://c"]]);
  });

  it("stops as the field leaves the screen, which writes nothing", async () => {
    const { take, land, leave, sent, written } = await open(LIST);
    await take(pdf("a"), pdf("b"));
    await land("a");
    leave();
    await act(async () => {});
    expect(sent.get("b.pdf")!.signal.aborted).toBe(true);
    expect(written()).toEqual([]);
  });

  it("is none for a picker that answers once its field has left the screen", async () => {
    const { control, leave, sent } = await open(ONE);
    await fire(control()!, "onClick");
    leave();
    await choose(pdf("a"));
    expect(sent.size).toBe(0);
  });

  it("holds every other change of its field until it is up", async () => {
    const { take, land, show, control, removals } = await open(LIST, ["upload://kept"]);
    const held = () => [control()!, ...removals()].map((node) => node.attributes.has("disabled"));
    expect(held()).toEqual([false, false]);
    await take(pdf("a"));
    expect(held()).toEqual([true, true, false]);
    // Its form is being saved, say: nothing of it moves.
    await show({ disabled: true });
    expect(held()).toEqual([true, true, true]);
    await show();
    await land("a");
    expect(held()).toEqual([false, false, false]);
  });
});

describe("a field that takes nothing", () => {
  it.each([
    ["disabled", { disabled: true }],
    ["read-only", { readonly: true }],
  ])("lets no one change it when it is %s", async (_, props) => {
    const list = await open(LIST, ["upload://a"], props);
    const all = [list.control()!, ...list.removals()];
    expect(all.map((node) => node.attributes.has("disabled"))).toEqual([true, true]);
    const zone = (await open(ONE, undefined, props)).control()!;
    expect(zone.attributes.get("aria-disabled")).toBe("true");
    await fire(zone, "onClick");
    expect(picker()).toBeUndefined();
  });

  // Else the browser opens the file in place of the page.
  it.each([
    ["a single one that holds its file", ONE, "upload://a", {}],
    ["a list that is full", { ...LIST, maxItems: 1 }, ["upload://a"], {}],
    ["a disabled one", LIST, ["upload://a"], { disabled: true }],
  ])("refuses what is dropped on %s", async (_, field, value, props) => {
    const { removals, control, sent } = await open(field, value, props);
    for (const node of [removals()[0]!.parentNode as Drawn, control()].filter((each) => each))
      expect(await dropOn(node!, pdf("b"))).toEqual({ prevented: true, effect: "none" });
    expect(sent.size).toBe(0);
  });
});

describe("a file dropped on a field", () => {
  it("goes up from its empty zone, which takes no other meanwhile, nor loses the focus", async () => {
    const { control, sent } = await open(ONE);
    const zone = control()!;
    expect(await dropOn(zone, pdf("a"))).toEqual({ prevented: true, effect: "copy" });
    expect(await dropOn(zone, pdf("b"))).toEqual({ prevented: true, effect: "none" });
    expect([...sent.keys()]).toEqual(["a.pdf"]);
    expect(zone.attributes.has("disabled")).toBe(false);
  });

  it("goes up from the files it holds, and from the button under them", async () => {
    const { control, removals, land, drawn } = await open(LIST, ["upload://a"]);
    for (const [name, node] of [
      ["b", () => removals()[0]!.parentNode as Drawn],
      ["c", () => control()!],
    ] as const) {
      expect(await dropOn(node(), pdf(name))).toEqual({ prevented: true, effect: "copy" });
      await land(name);
    }
    expect(drawn()).toEqual(["a", "b", "c"]);
  });
});
