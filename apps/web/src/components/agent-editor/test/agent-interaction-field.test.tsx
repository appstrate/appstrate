// SPDX-License-Identifier: Apache-2.0

/** The editor's Conversation mark: the manifest is its only state, so the form and the JSON agree. */

import { describe, expect, it } from "bun:test";
import { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { AgentInteractionField } from "../agent-interaction-field.tsx";

await i18nReady;

type Manifest = Record<string, unknown>;

/** The field over `manifest`: whether it is ticked, and the manifest a click leaves. */
function field(manifest: Manifest) {
  let props!: { checked: boolean; onCheckedChange: (checked: boolean) => void };
  let next = manifest;
  function Probe() {
    const element = AgentInteractionField({
      manifest,
      onChange: (patch) => (next = { ...manifest, ...patch }),
    });
    props = element.props as typeof props;
    return element;
  }
  const html = render(<Probe />);
  return {
    html,
    checked: props.checked,
    set: (checked: boolean): Manifest => {
      props.onCheckedChange(checked);
      return JSON.parse(JSON.stringify(next)) as Manifest;
    },
  };
}

describe("AgentInteractionField", () => {
  it("shows what the manifest says, an unknown mode as no mark", () => {
    const marked = (mode: string) => ({ _meta: { "dev.appstrate/interaction": { mode } } });
    expect(field({}).checked).toBe(false);
    expect(field(marked("conversation")).checked).toBe(true);
    expect(field(marked("form")).checked).toBe(false);
  });

  it("returns to the manifest it started from once ticked then unticked", () => {
    const manifest = { name: "@acme/reporter", _meta: { "com.example/x": { kept: true } } };
    const ticked = field(manifest).set(true);
    expect(field(ticked).checked).toBe(true);
    expect(field(ticked).set(false)).toEqual(manifest);
  });
});
