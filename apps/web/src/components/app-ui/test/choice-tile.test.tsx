// SPDX-License-Identifier: Apache-2.0

/** A choice tile's radio is named by its title; the description and the extras describe it. */

import { describe, it, expect } from "bun:test";
import { KeyRound } from "lucide-react";
import { RadioGroup } from "@appstrate/ui/components/radio-group";
import { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { ChoiceTile } from "../choice-tile.tsx";

// `render` mounts the translated design-system labels, which suspend until the bundle is loaded.
await i18nReady;

const tile = (extra?: string) =>
  render(
    <RadioGroup value={null}>
      <ChoiceTile
        id="tile"
        value="a"
        icon={KeyRound}
        title="Clé API"
        description="Saisissez une clé"
      >
        {extra}
      </ChoiceTile>
    </RadioGroup>,
  );

/** The `id` of the element holding `text`. */
const idOf = (html: string, text: string): string => {
  const match = html.match(new RegExp(`id="([^"]+)"[^>]*>${text}<`));
  if (!match?.[1]) throw new Error(`no element with an id holds "${text}"`);
  return match[1];
};

describe("ChoiceTile", () => {
  it("names the radio by the title alone", () => {
    const html = tile();
    expect(html).toContain(`aria-labelledby="${idOf(html, "Clé API")}"`);
  });

  it("describes the radio by the description alone when there is nothing below it", () => {
    const html = tile();
    expect(html).toContain(`aria-describedby="${idOf(html, "Saisissez une clé")}"`);
  });

  it("describes the radio by the description and what the caller lists below", () => {
    const html = tile("Payé par l’équipe");
    const description = idOf(html, "Saisissez une clé");
    const extra = idOf(html, "Payé par l’équipe");
    expect(html).toContain(`aria-describedby="${description} ${extra}"`);
  });
});
