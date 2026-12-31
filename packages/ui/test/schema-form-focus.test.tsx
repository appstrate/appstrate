// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/** On what React really mounts: which control of a form takes the focus as it arrives, a file's zone. */

import { afterEach, beforeAll, expect, it } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { SchemaForm, type SchemaFormProps } from "../src/schema-form/index.tsx";
import { dropOn } from "./composer-document.ts";
import { elementsOf, installPlainDocument, propsOf, type Drawn } from "./plain-document.ts";

const container = installPlainDocument();

let focused: Drawn[] = [];

/** Bun's own selector engine, on the elements under `at` written side by side. */
function firstMatch(at: HTMLElement, selector: string) {
  const nodes = elementsOf(at);
  const html = nodes.map(({ tagName, attributes, type }, index) => {
    const written = [...attributes, ["type", type ?? ""], ["data-at", index]];
    return `<${tagName} ${written.map(([name, value]) => `${name}="${value}"`).join(" ")}>`;
  });
  let first: number | undefined;
  new HTMLRewriter()
    .on(selector, { element: (e) => void (first ??= Number(e.getAttribute("data-at"))) })
    .transform(html.join(""));
  return first === undefined ? null : nodes[first]!;
}

beforeAll(() => {
  window.matchMedia = () =>
    ({ matches: false, addEventListener() {}, removeEventListener() {} }) as never;
  const create = document.createElement;
  document.createElement = (name: string) => {
    const node = create(name) as Drawn;
    return Object.assign(node, {
      focus: () => void focused.push(node),
      click() {},
      querySelector: (selector: string) => firstMatch(node, selector),
    });
  };
});

const mounted: (() => void)[] = [];
afterEach(() => {
  mounted.splice(0).forEach((leave) => leave());
  focused = [];
});

function open(properties: object, props: Partial<SchemaFormProps> = {}) {
  const root = createRoot(container());
  mounted.push(() => act(() => root.unmount()));
  const show = (over: Partial<SchemaFormProps> = {}) =>
    act(() =>
      root.render(
        <SchemaForm
          wrapper={{ schema: { type: "object", properties } } as SchemaFormProps["wrapper"]}
          autoFocus
          {...props}
          {...over}
        />,
      ),
    );
  show();
  return show;
}

const second = { type: "string" };
const file = { type: "string", format: "uri", contentMediaType: "application/pdf" };

it.each([
  ["a text", { type: "string" }, "INPUT", "root_first"],
  ["a number", { type: "integer" }, "INPUT", "root_first"],
  ["a choice", { type: "string", enum: ["a", "b"] }, "BUTTON", "root_first"],
  ["a box", { type: "boolean" }, "BUTTON", "root_first"],
  [
    "several choices",
    { type: "array", uniqueItems: true, items: { type: "string", enum: ["a", "b"] } },
    "BUTTON",
    "root_first-0",
  ],
  ["a list", { type: "array", items: { type: "string" } }, "BUTTON", undefined],
  ["a file", file, "DIV", "root_first"],
  ["a group", { type: "object", properties: { in: second } }, "INPUT", "root_first_in"],
])("gives the focus to its first field when it is %s", (_, first, tagName, id) => {
  open({ first, second });
  expect(focused.map((node) => [node.tagName, node.attributes.get("id")])).toEqual([[tagName, id]]);
});

it("follows the order drawn, and passes over a field that only shows its value", () => {
  open(
    {},
    {
      wrapper: {
        schema: {
          type: "object",
          properties: {
            subject: { type: "string" },
            request: { type: "string", maxLength: 4000 },
            shown: { type: "string", readOnly: true },
          },
        },
        property_order: ["shown", "request", "subject"],
      },
    },
  );
  expect(focused.map((node) => node.attributes.get("id"))).toEqual(["root_request"]);
});

it("passes over the button that takes away the file a field already holds", () => {
  const formData = { first: "upload://upl_1" };
  open({ first: file, second }, { formData });
  expect(focused.map((node) => node.attributes.get("id"))).toEqual(["root_second"]);
});

it("leaves Enter with Cmd or Ctrl to the form in an empty file's zone", () => {
  open({ first: file });
  const pressed = (keys: object) => {
    let taken = false;
    propsOf(focused[0]!).onKeyDown({ key: "Enter", preventDefault: () => (taken = true), ...keys });
    return taken;
  };
  expect([{}, { metaKey: true }, { ctrlKey: true }].map(pressed)).toEqual([true, false, false]);
});

it("refuses what is dropped on a file's zone while another goes up", async () => {
  const uploaded: string[] = [];
  const upload = (dropped: File) => {
    uploaded.push(dropped.name);
    return new Promise<string>(() => {});
  };
  open({ first: file }, { upload });
  const zone = focused[0]!;
  const drop = (name: string) => dropOn(zone, new File(["x"], name, { type: "application/pdf" }));
  expect(await drop("a.pdf")).toEqual({ prevented: true, effect: "copy" });
  expect(await drop("b.pdf")).toEqual({ prevented: true, effect: "none" });
  expect(uploaded).toEqual(["a.pdf"]);
  // Else the browser gives the drop to what is behind, and opens the file.
  expect(propsOf(zone)).not.toHaveProperty(
    "className",
    expect.stringContaining("pointer-events-none"),
  );
});

it("takes the focus once, as it arrives, and only when asked", () => {
  const show = open({ first: second });
  show({ extraErrors: { first: { __errors: ["refused"] } } as never });
  show({ wrapper: { schema: { type: "object", properties: { other: second } } } as never });
  expect(focused).toHaveLength(1);
  open({ first: second }, { autoFocus: false });
  open({});
  expect(focused).toHaveLength(1);
});
