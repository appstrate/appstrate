// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, afterEach } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { WidgetProps } from "@rjsf/utils";
import { SchemaForm } from "../src/schema-form/index.tsx";
import { MultiSelectWidget, SelectWidget } from "../src/schema-form/widgets.tsx";

const browserLanguages = Object.getOwnPropertyDescriptor(globalThis.navigator, "languages");

/** RJSF reads the decimal separator off `navigator.languages`. */
function setBrowserLanguages(languages: string[]): void {
  Object.defineProperty(globalThis.navigator, "languages", {
    value: languages,
    configurable: true,
  });
}

afterEach(() => {
  if (browserLanguages) {
    Object.defineProperty(globalThis.navigator, "languages", browserLanguages);
  } else {
    Reflect.deleteProperty(globalThis.navigator, "languages");
  }
});

/** The open tag of the input RJSF renders for the root property `field`. */
function inputTag(property: Record<string, unknown>): string {
  const html = renderToStaticMarkup(
    <SchemaForm
      wrapper={{ schema: { type: "object", properties: { field: property } } }}
      formData={{}}
    />,
  );
  const tag = /<input\b[^>]*id="root_field"[^>]*>/.exec(html)?.[0];
  expect(tag).toBeDefined();
  return tag!.toLowerCase();
}

describe("SchemaForm inputs", () => {
  it("leaves submission to the host even when uiSchema asks for an internal submit button", () => {
    const html = renderToStaticMarkup(
      <SchemaForm
        wrapper={{ schema: { type: "object", properties: { field: { type: "string" } } } }}
        uiSchema={{ "ui:submitButtonOptions": { norender: false, submitText: "Internal submit" } }}
        formData={{ field: "kept" }}
      />,
    );
    expect(html).toContain('value="kept"');
    expect(html).not.toContain('type="submit"');
    expect(html).not.toContain("Internal submit");
  });

  it("renders an integer as a numeric input", () => {
    setBrowserLanguages(["en-US"]);
    expect(inputTag({ type: "integer" })).toContain('type="number"');
  });

  it("leaves the schema's bounds to the validator, not to the browser's own bubble", () => {
    setBrowserLanguages(["en-US"]);
    const tag = inputTag({ type: "integer", minimum: 1, maximum: 5, multipleOf: 2 });
    expect(tag).toContain('step="any"');
    expect(tag).not.toContain(" min=");
    expect(tag).not.toContain(" max=");
  });

  it("renders a number as a numeric input where the decimal separator is a dot", () => {
    setBrowserLanguages(["en-US"]);
    const tag = inputTag({ type: "number" });
    expect(tag).toContain('type="number"');
    expect(tag).not.toContain("inputmode");
  });

  it("keeps a number as text under a comma locale, with the decimal keypad", () => {
    setBrowserLanguages(["fr-FR"]);
    const tag = inputTag({ type: "number" });
    expect(tag).toContain('type="text"');
    expect(tag).toContain('inputmode="decimal"');
  });

  it("leaves a string as free text", () => {
    const tag = inputTag({ type: "string" });
    expect(tag).toContain('type="text"');
    expect(tag).not.toContain("inputmode");
    expect(tag).not.toContain("step=");
  });
});

it("draws a long text on several lines, with its error's border", () => {
  const draw = (extraErrors?: object) =>
    renderToStaticMarkup(
      <SchemaForm
        wrapper={{
          schema: { type: "object", properties: { field: { type: "string", maxLength: 4000 } } },
        }}
        formData={{ field: "one\ntwo" }}
        extraErrors={extraErrors}
      />,
    );
  expect(draw()).toMatch(/<textarea[^>]*id="root_field"[^>]*>one\ntwo<\/textarea>/);
  expect(draw()).not.toContain("border-destructive");
  expect(draw({ field: { __errors: ["refused"] } })).toMatch(/<textarea[^>]*border-destructive/);
});

it("draws the files a field already holds, a stored one under the name it is given", () => {
  const file = { type: "string", format: "uri", contentMediaType: "application/pdf" } as const;
  const html = renderToStaticMarkup(
    <SchemaForm
      wrapper={{
        schema: { type: "object", properties: { field: { type: "array", items: file } } },
      }}
      formData={{ field: ["appfile://file_mars2026", "upload://upl_avril2026", "https://x.test"] }}
      fileNames={{ "appfile://file_mars2026": "mars.pdf" }}
    />,
  );
  expect([...html.matchAll(/aria-label="Remove ([^"]*)"/g)].map(([, name]) => name)).toEqual([
    "mars.pdf",
    "upl_avril2026",
  ]);
  expect(html).toContain(">mars.pdf<");
});

it.each([
  ["zone", "div", []],
  ["button that adds one", "button", ["upload://upl_1"]],
])(
  "gives a file field's id, title and error to its %s, its label to the hidden input",
  (_, tag, held) => {
    const items = { type: "string", format: "uri", contentMediaType: "application/pdf" } as const;
    const html = renderToStaticMarkup(
      <SchemaForm
        wrapper={{
          schema: {
            type: "object",
            properties: { field: { type: "array", title: "Pieces", items } },
          },
        }}
        formData={{ field: held }}
        extraErrors={{ field: { __errors: ["refused"] } } as never}
      />,
    );
    const control = html.match(/<[^>]* id="root_field"[^>]*>/g);
    expect(control).toHaveLength(1);
    expect(control![0]).toStartWith(`<${tag} `);
    expect(control![0]).toContain('aria-labelledby="root_field-label root_field"');
    expect(control![0]).toContain('aria-describedby="root_field__error"');
    expect(html).toMatch(/<label [^>]*id="root_field-label" for="root_field-file">Pieces</);
    expect(html).toMatch(/<ul id="root_field__error"[^>]*><li[^>]*>refused</);
    expect(html).toMatch(/<input id="root_field-file" type="file"/);
  },
);

describe("SelectWidget option matching", () => {
  const enumOptions = [
    { label: "Alpha", value: { a: 2, b: 1 } },
    { label: "Beta", value: { id: 2 } },
  ];
  const render = (Widget: typeof SelectWidget | typeof MultiSelectWidget, value: unknown) =>
    renderToStaticMarkup(
      <Widget {...({ id: "s", value, options: { enumOptions } } as unknown as WidgetProps)} />,
    );

  it("selects only the object option equal to the value", () => {
    const html = render(SelectWidget, { id: 2 });
    expect(html).toContain("Beta");
    expect(html).not.toContain("Alpha");
  });

  it("matches an object value whose keys are ordered differently", () => {
    const html = render(SelectWidget, { b: 1, a: 2 });
    expect(html).toContain("Alpha");
    expect(html).not.toContain("Beta");
  });

  it("matches multi-select object values regardless of key order", () => {
    const html = render(MultiSelectWidget, [{ b: 1, a: 2 }]);
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(html.indexOf("Alpha")).toBeLessThan(html.indexOf('aria-checked="false"'));
  });
});
