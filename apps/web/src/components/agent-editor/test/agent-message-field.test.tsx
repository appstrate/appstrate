// SPDX-License-Identifier: Apache-2.0

/** The editor's message field: the manifest is its only state, so the form and the JSON agree. */

import { describe, expect, it } from "bun:test";
import type { ComponentProps } from "react";
import { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import type { OptionSelect } from "../../app-ui/option-select.tsx";
import { AgentMessageField } from "../agent-message-field.tsx";

await i18nReady;

type Manifest = Record<string, unknown>;

const INPUT = {
  schema: {
    type: "object",
    properties: {
      file: { type: "string", format: "uri", contentMediaType: "application/pdf" },
      request: { type: "string", title: "Demande" },
      urgent: { type: "boolean", title: "urgent" },
    },
  },
  property_order: ["request", "file", "urgent"],
};

/** The field over `manifest`: its select, and the manifest a choice leaves. */
function field(manifest: Manifest) {
  let select!: ComponentProps<typeof OptionSelect>;
  let next = manifest;
  function Probe() {
    const element = AgentMessageField({
      manifest,
      onChange: (patch) => (next = { ...manifest, ...patch }),
    });
    select = (element.props as { children: { props: typeof select } }).children.props;
    return element;
  }
  const html = render(<Probe />);
  return {
    html,
    select,
    pick: (value: string): Manifest => {
      select.onValueChange(value);
      return JSON.parse(JSON.stringify(next)) as Manifest;
    },
  };
}

const naming = (name: string, input: unknown = INPUT) => ({
  input,
  _meta: { "dev.appstrate/interaction": { message_field: name } },
});

describe("AgentMessageField", () => {
  it("offers « Aucun », then every input field in the form's order, its name where the title differs", () => {
    const { select } = field({ input: INPUT });
    expect([...select.leading!, ...select.options].map(({ label }) => label)).toEqual([
      "Aucun",
      "Demande (request)",
      "file",
      "urgent",
    ]);
    expect(select.disabled).toBe(false);
  });

  it("shows the field the manifest names, and « Aucun » for a name no field has", () => {
    const none = field({ input: INPUT }).select.value;
    expect(field({ input: INPUT }).select.leading![0]!.value).toBe(none!);
    expect(field(naming("file")).select.value).toBe("file");
    expect(field(naming("gone")).select.value).toBe(none);
  });

  it("returns to the manifest it started from once a field was named, then none", () => {
    const manifest = { input: INPUT, _meta: { "com.example/x": { kept: true } } };
    const { pick, select } = field(manifest);
    const named = pick("request");
    expect(field(named).select.value).toBe("request");
    expect(field(named).pick(select.leading![0]!.value)).toEqual(manifest);
  });

  it("is disabled and says why without an input field", () => {
    const { select, html } = field({});
    expect(select.disabled).toBe(true);
    expect(html).toMatch(/aucun champ d[^ ]+entrée/);
  });
});
