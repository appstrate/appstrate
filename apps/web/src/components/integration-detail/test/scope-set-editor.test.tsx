// SPDX-License-Identifier: Apache-2.0

/**
 * The permission set editor's form: the connect dialog's panes without the sets group, the
 * stored scopes ticked on an edition, the baseline locked.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { render } from "../../../test/render.tsx";
import type { IntegrationManifestView } from "../../../hooks/use-integrations.ts";
import type { IntegrationScopeSet } from "../../../hooks/use-scope-sets.ts";
import { scopeChoiceFor, toolOptions, type ScopeTarget } from "../connect-scope-choice.ts";
import { ScopeSetForm } from "../scope-set-editor.tsx";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const MANIFEST = {
  auths: {
    google: {
      type: "oauth2",
      required_scopes: ["openid"],
      scope_catalog: [
        { value: "openid", label: "Identité" },
        { value: "gmail.compose", label: "Rédiger des brouillons" },
        { value: "gmail.send", label: "Envoyer des courriels" },
      ],
    },
  },
} as unknown as IntegrationManifestView;

const CHOICE = scopeChoiceFor(MANIFEST.auths?.google);
if (!CHOICE) throw new Error("expected a choice");
const TARGET: ScopeTarget = {
  packageId: "@acme/gmail",
  authKey: "google",
  manifest: MANIFEST,
  choice: CHOICE,
  tools: [],
};

const SET: IntegrationScopeSet = {
  id: "s1",
  auth_key: "google",
  name: "Envoi",
  description: "Pour les relances",
  scopes: ["gmail.send", "gmail.gone"],
  unknown_scopes: ["gmail.gone"],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};

const checked = (html: string, id: string) =>
  new RegExp(
    `aria-checked="true"[^>]*(id|data-testid)="${id}"|(id|data-testid)="${id}"[^>]*aria-checked="true"`,
  ).test(html);

function renderForm(set?: IntegrationScopeSet): string {
  return render(
    <ScopeSetForm
      formId="f"
      target={TARGET}
      options={toolOptions(TARGET)}
      set={set}
      onSubmit={() => {}}
    />,
  );
}

describe("ScopeSetForm", () => {
  it("opens empty on a creation: nothing ticked beyond the locked baseline", () => {
    const html = renderForm();
    expect(html).toContain(i18n.t("settings:integration.scopeSets.editor.help"));
    expect(checked(html, "f-gmail\\.send")).toBe(false);
    expect(checked(html, "f-openid")).toBe(true);
    expect(html).toContain(i18n.t("settings:integration.auth.scopeChoice.always"));
  });

  it("opens on the stored name, description and scopes on an edition, a lost scope dropped", () => {
    const html = renderForm(SET);
    expect(html).toContain('value="Envoi"');
    expect(html).toContain("Pour les relances");
    expect(checked(html, "f-gmail\\.send")).toBe(true);
    expect(checked(html, "f-gmail\\.compose")).toBe(false);
  });

  it("composes from tools and agents, never from the sets", () => {
    const html = renderForm();
    expect(html).not.toContain("connect-scopes-set-google");
    expect(html).not.toContain(i18n.t("settings:integration.auth.scopeChoice.groupScopeSets"));
  });

  it("does not refuse an empty choice before a submission", () => {
    expect(renderForm()).not.toContain(i18n.t("settings:integration.scopeSets.noScope"));
  });

  it("does not tell the person a connection would request nothing", () => {
    const manifest = {
      auths: { google: { ...MANIFEST.auths!.google, required_scopes: undefined } },
    } as unknown as IntegrationManifestView;
    const choice = scopeChoiceFor(manifest.auths?.google);
    if (!choice) throw new Error("expected a choice");
    const target = { ...TARGET, manifest, choice };
    const html = render(
      <ScopeSetForm formId="f" target={target} options={toolOptions(target)} onSubmit={() => {}} />,
    );
    expect(html).not.toContain("f-nothing-requested");
  });
});
