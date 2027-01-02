// SPDX-License-Identifier: Apache-2.0

import { expect, it } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SchemaForm, type SchemaWrapper } from "../src/schema-form/index.tsx";
import { FORM_FIELD_CLASS, SchemaFormOutline } from "../src/schema-form/outline.tsx";
import { formFiles } from "./form-files.ts";

const wrapper: SchemaWrapper = {
  schema: {
    type: "object",
    required: ["subject", "tone", "urgent", "channels", "tags", "contact", "report"],
    properties: {
      plain: { type: "string" },
      count: { type: "integer", title: "Count" },
      day: { type: "string", format: "date", description: "In the week" },
      subject: { type: "string", title: "Subject", description: "Said first" },
      request: { type: "string", maxLength: 4000, title: "Request", description: "In full" },
      tone: { type: "string", enum: ["calm", "warm"], description: "How it is said" },
      size: { type: "string", oneOf: [{ const: "s", title: "Small" }] },
      urgent: { type: "boolean", title: "Urgent", description: "Sent at once" },
      channels: {
        type: "array",
        items: { type: "string", enum: ["mail", "chat"] },
        description: "Where it goes",
      },
      tags: { type: "array", items: { type: "string" }, title: "Tags", description: "To sort it" },
      contact: {
        type: "object",
        title: "Contact",
        description: "Who answers",
        required: ["name", "main"],
        properties: {
          name: { type: "string", title: "Name", description: "As it is signed" },
          notes: { type: "string", maxLength: 4000 },
          role: { type: "string", enum: ["buyer", "seller"] },
          main: { type: "boolean" },
          phones: { type: "array", items: { type: "string" } },
          address: { type: "object", properties: { city: { type: "string" } } },
        },
      },
      report: {
        type: "string",
        format: "uri",
        contentMediaType: "application/pdf",
        description: "Read with it",
      },
      photos: {
        type: "array",
        items: { type: "string", format: "uri", contentMediaType: "application/octet-stream" },
      },
    },
  },
  file_constraints: { report: { max_size: 1000 } },
  property_order: ["report", "subject", "contact", "tags"],
};

/** What makes the height of a form, in order: its tags with their classes and rows, and its texts. */
const boxes = (drawn: ReactNode) =>
  renderToStaticMarkup(drawn)
    // What the button of a choice holds makes none.
    .replace(/(role="combobox"[^>]*>).*?(?=<\/button>)/g, "$1")
    .replace(/<\/\w+>| (?!class=|rows=)[\w:-]+="[^"]*"| (rjsf|hover:|cursor-)[^ "]*/g, "")
    .split(/(?=<)/)
    .filter((tag) => tag !== "<div>" && !tag.includes("empty:hidden"));

it("draws every kind of field in the boxes of the form", () => {
  const given = { wrapper, files: formFiles(), labels: { addItem: "Add" } };
  const outline = (
    <form className="rjsf">
      <div className={FORM_FIELD_CLASS}>
        <SchemaFormOutline {...given} />
      </div>
    </form>
  );
  expect(boxes(outline)).toEqual(boxes(<SchemaForm {...given} />));
});
