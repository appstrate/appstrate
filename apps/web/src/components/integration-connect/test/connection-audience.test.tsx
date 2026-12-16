// SPDX-License-Identifier: Apache-2.0

/**
 * The people a connection reaches on its share button, named as a list names spaces and
 * integrations: their faces, the first named one's name, the others counted with every name in
 * the count's title; counted in words when nobody is named, the whole organization in words alone.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import type { AudienceSummary } from "../../../lib/connection-audience.ts";
import { AudienceName } from "../connection-audience.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const summary = (over: Partial<AudienceSummary>): AudienceSummary => ({
  named: [],
  total: 0,
  exact: true,
  wholeOrg: false,
  open: false,
  ...over,
});

const alice = { id: "u_alice", name: "Alice" };
const bob = { id: "u_bob", name: "Bob" };

describe("AudienceName", () => {
  it("names the first person after the faces and counts the others, every name in the title", () => {
    const html = render(
      <AudienceName summary={summary({ named: [alice, bob], total: 4 })} whenEmpty="Personne" />,
    );
    expect(html).toContain('title="Alice">Alice</span>');
    expect(html).toMatch(/<span aria-hidden="true"[^>]*>\+3<\/span>/);
    expect(html).toContain('title="Alice, Bob et 2 autres"');
    // No focusable trigger: it sits in the share button.
    expect(html).not.toContain("tabindex");
  });

  it("counts in words when the owner may name nobody", () => {
    const html = render(<AudienceName summary={summary({ total: 3 })} whenEmpty="Personne" />);
    expect(html).toContain(">3 personnes</span>");
    expect(html).not.toContain("+");
  });

  it("says the whole organization and nobody in words alone, without faces", () => {
    const whole = render(
      <AudienceName summary={summary({ wholeOrg: true })} whenEmpty="Personne" />,
    );
    expect(whole).toContain(">Toute l'organisation</span>");
    expect(whole).not.toContain("rounded-full");
    const nobody = render(<AudienceName summary={summary({})} whenEmpty="Personne" />);
    expect(nobody).toContain(">Personne</span>");
  });
});
