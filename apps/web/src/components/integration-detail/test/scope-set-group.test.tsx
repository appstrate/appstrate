// SPDX-License-Identifier: Apache-2.0

/**
 * The permission sets group of the connect dialog: one box per set naming what it requests,
 * disabled when the dialog can offer none of its scopes, absent when the organization has no
 * set, and saying how the list loads or fails.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { render } from "../../../test/render.tsx";
import { ScopeSetList } from "../scope-set-group.tsx";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

type Props = Parameters<typeof ScopeSetList>[0];
const ROW: Props["rows"][number] = {
  id: "s1",
  name: "Envoi",
  description: null,
  labels: ["Rédiger des brouillons", "Envoyer des courriels"],
  checked: false,
};
const BOX = "connect-scopes-set-google-s1";
const DISABLED = new RegExp(`disabled=""[^>]*id="${BOX}"|id="${BOX}"[^>]*disabled=""`);

function renderList(rows: Props["rows"] = [ROW], list: Partial<Props["list"]> = {}): string {
  return render(
    <ScopeSetList
      authKey="google"
      list={{ isLoading: false, error: null, ...list }}
      rows={rows}
      onToggle={() => {}}
    />,
  );
}

describe("ScopeSetList", () => {
  it("lists each set as an unticked box naming the permissions it requests", () => {
    const html = renderList();
    expect(html).toContain(i18n.t("settings:integration.auth.scopeChoice.groupScopeSets"));
    expect(html).toContain("Envoi");
    expect(html).toContain("Rédiger des brouillons, Envoyer des courriels");
    expect(html).not.toMatch(DISABLED);
  });

  it("puts the set's description before its permissions", () => {
    expect(renderList([{ ...ROW, description: "Pour les relances" }])).toContain(
      "Pour les relances · Rédiger des brouillons, Envoyer des courriels",
    );
  });

  it("ticks a chosen set", () => {
    expect(renderList([{ ...ROW, checked: true }])).toMatch(
      new RegExp(`aria-checked="true"[^>]*id="${BOX}"|id="${BOX}"[^>]*aria-checked="true"`),
    );
  });

  it("disables a set the dialog can offer no scope of", () => {
    expect(renderList([{ ...ROW, labels: [] }])).toMatch(DISABLED);
  });

  it("says the list is loading, then that it failed", () => {
    expect(renderList([], { isLoading: true })).toContain(i18n.t("common:loading"));
    expect(renderList([], { error: new Error("boom") })).toContain(
      'data-testid="connect-scopes-set-google-error"',
    );
  });

  it("renders nothing when the organization has no set for the auth", () => {
    expect(renderList([])).toBe("");
  });
});
