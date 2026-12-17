// SPDX-License-Identifier: Apache-2.0

/**
 * The rename form, read through its body (the dialog chrome is a portal, which renders nothing
 * without a DOM). The write/skip/refusal decision is `commitRename`'s, covered in
 * `lib/test/commit-rename.test.ts`.
 */

import { describe, it, expect } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import commonFr from "../../locales/fr/common.json";
import { render } from "../../test/render.tsx";
import { RenameBody } from "../rename-modal.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const body = (props: { label?: string; placeholder?: string } = {}) =>
  render(
    <RenameBody
      value="Perso"
      onSave={() => {}}
      onCancel={() => {}}
      onSaved={() => {}}
      {...props}
    />,
  );

describe("RenameBody", () => {
  it("opens on the current name, in a field named « Nom »", () => {
    const html = body();
    expect(html).toContain('value="Perso"');
    expect(html).toContain(commonFr["rename.field"]);
  });

  it("takes the caller's label and placeholder, with Cancel and Save", () => {
    const html = body({ label: "Surnom", placeholder: "Ex : Boulot" });
    expect(html).toContain("Surnom");
    expect(html).toContain('placeholder="Ex : Boulot"');
    expect(html).toContain(commonFr["btn.cancel"]);
    expect(html).toContain(commonFr["btn.save"]);
  });
});
