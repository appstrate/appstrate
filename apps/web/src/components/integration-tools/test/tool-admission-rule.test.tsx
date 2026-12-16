// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../../test/theme-env.ts";

installThemeEnv();

const { i18nReady } = await import("../../../i18n.ts");
const { render } = await import("../../../test/render.tsx");
const { ToolAdmissionRule } = await import("../tool-admission-rule.tsx");

await i18nReady;

const noop = () => {};

describe("ToolAdmissionRule", () => {
  it("offers the three rules, the recommended one marked, the one in force checked", () => {
    const html = render(<ToolAdmissionRule value="read_only" open={false} onChange={noop} />);
    expect(html).toContain("Quand le serveur ajoute ou modifie un outil");
    expect(html).toContain("Vaut pour tous les espaces de l’organisation.");
    for (const title of [
      "Retenir pour examen",
      "Autoriser les lectures seules",
      "Tout autoriser",
    ]) {
      expect(html).toContain(title);
    }
    expect(html).toContain("Recommandé");
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*id="[^"]*-read_only"/);
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(html).not.toContain('data-testid="tool-admission-disabled"');
  });

  it("says why a reader who does not decide cannot change it", () => {
    const html = render(
      <ToolAdmissionRule value={null} open={false} disabledReason="Pas vous." onChange={noop} />,
    );
    expect(html).toContain('data-testid="tool-admission-disabled"');
    expect(html).toContain("Pas vous.");
  });

  it("replaces the choice by a notice on an open catalog: the rule does not apply", () => {
    const html = render(<ToolAdmissionRule value="review" open onChange={noop} />);
    expect(html).toContain('data-testid="tool-admission-open-catalog"');
    expect(html).toContain("Cette règle ne s’applique pas.");
    expect(html).not.toContain("Retenir pour examen");
  });
});
