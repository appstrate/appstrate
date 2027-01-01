// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/** On what React really mounts: which control of a form takes the focus as it arrives. */

import { afterEach, beforeAll, expect, it } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { SchemaForm, type SchemaFormProps } from "../src/schema-form/index.tsx";
import { formFiles } from "./form-files.ts";
import { elementsOf, installPlainDocument, type Drawn } from "./plain-document.ts";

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
          files={formFiles()}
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
  ["a file", file, "BUTTON", "root_first"],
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

it.each([
  ["the button that takes away the file a field already holds", file, "upload://upl_1"],
  ["the zone of a field that takes none", { ...file, readOnly: true }, undefined],
])("passes over %s", (_, first, value) => {
  open({ first, second }, { formData: { first: value } });
  expect(focused.map((node) => node.attributes.get("id"))).toEqual(["root_second"]);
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
