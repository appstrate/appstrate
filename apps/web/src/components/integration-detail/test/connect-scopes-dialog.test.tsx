// SPDX-License-Identifier: Apache-2.0

/**
 * The scope form of "+ Ajouter": one checklist in groups. The `required_scopes`
 * baseline is locked under "always requested", the scopes of the default tools
 * start ticked in their own group, the rest of the catalog follows. The agent
 * quick-fill view lists the space's agents as boxes naming what each needs or
 * is missing, and says how the list loads or fails.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { render } from "../../../test/render.tsx";
import type { IntegrationManifestView } from "../../../hooks/use-integrations.ts";
import { ConnectScopesForm } from "../connect-scopes-dialog.tsx";
import { AgentQuickFillList } from "../agent-quick-fill.tsx";
import { scopeChoiceFor } from "../connect-scope-choice.ts";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const MANIFEST = {
  auths: {
    google: {
      type: "oauth2",
      required_scopes: ["openid", "gmail.readonly"],
      scope_catalog: [
        { value: "openid", label: "Identité" },
        { value: "gmail.readonly", label: "Lire les courriels" },
        { value: "gmail.compose", label: "Rédiger des brouillons" },
        { value: "gmail.send", label: "Envoyer des courriels" },
      ],
    },
  },
} as unknown as IntegrationManifestView;

const CHOICE = scopeChoiceFor(MANIFEST.auths?.google);
if (!CHOICE) throw new Error("expected a choice");
const TARGET = { packageId: "@acme/gmail", authKey: "google", manifest: MANIFEST, choice: CHOICE };

function renderForm(): string {
  return render(<ConnectScopesForm formId="f" onSubmit={() => {}} {...TARGET} />);
}

const T = (key: string) => i18n.t(`settings:integration.auth.scopeChoice.${key}`);
const checked = (html: string, id: string) =>
  new RegExp(
    `aria-checked="true"[^>]*(id|data-testid)="${id}"|(id|data-testid)="${id}"[^>]*aria-checked="true"`,
  ).test(html);

describe("ConnectScopesForm", () => {
  it("shows the baseline as locked, ticked rows under their own heading", () => {
    const html = renderForm();
    expect(html).toContain(T("groupAlways"));
    expect(html).toContain("Lire les courriels");
    expect(checked(html, "f-openid")).toBe(true);
    // Not a choice: the locked rows carry no option test id.
    expect(html).not.toContain('data-testid="f-openid"');
  });

  it("lists the rest of the catalog as the other permissions, unticked", () => {
    const html = renderForm();
    expect(html).toContain(T("groupOther"));
    expect(html).not.toContain(T("groupDefaultTools"));
    expect(html).toContain('data-testid="f-gmail.send"');
    expect(checked(html, "f-gmail\\.send")).toBe(false);
  });

  it("groups the scopes of the integration's default tools, ticked from the start", () => {
    const manifest = {
      ...MANIFEST,
      default_tools: ["send_email"],
      tools_policy: { send_email: { required_scopes: { google: ["gmail.send"] } } },
    } as typeof MANIFEST;
    const html = render(
      <ConnectScopesForm formId="f" onSubmit={() => {}} {...TARGET} manifest={manifest} />,
    );
    expect(html).toContain(T("groupDefaultTools"));
    expect(checked(html, "f-gmail\\.send")).toBe(true);
    expect(html.indexOf(T("groupDefaultTools"))).toBeLessThan(html.indexOf(T("groupOther")));
  });

  it("names the single group plainly, and says an empty choice requests nothing", () => {
    const manifest = {
      auths: { google: { ...MANIFEST.auths!.google, required_scopes: undefined } },
    } as unknown as IntegrationManifestView;
    const choice = scopeChoiceFor(manifest.auths?.google);
    if (!choice) throw new Error("expected a choice");
    const html = render(
      <ConnectScopesForm
        formId="f"
        onSubmit={() => {}}
        {...TARGET}
        manifest={manifest}
        choice={choice}
      />,
    );
    expect(html).toContain(T("groupAll"));
    expect(html).not.toContain(T("groupAlways"));
    expect(html).toContain(T("nothingRequested"));
  });

  it("does not warn about an empty choice while the baseline is requested", () => {
    expect(renderForm()).not.toContain(T("nothingRequested"));
  });
});

describe("AgentQuickFillList", () => {
  type Props = Parameters<typeof AgentQuickFillList>[0];
  const ROW: Props["rows"][number] = {
    id: "@acme/triage",
    name: "Tri",
    needs: ["Envoyer des courriels"],
    checked: false,
    missing: [],
  };
  const BOX = "connect-scopes-agent-google-@acme/triage";

  function renderList(rows: Props["rows"] = [ROW], list: Partial<Props["list"]> = {}): string {
    return render(
      <AgentQuickFillList
        authKey="google"
        list={{ isLoading: false, error: null, ...list }}
        rows={rows}
        onToggle={() => {}}
      />,
    );
  }

  it("lists each agent as an unticked box naming what it needs", () => {
    const html = renderList();
    expect(html).toContain(T("groupAgents"));
    expect(html).toContain("Envoyer des courriels");
    expect(checked(html, BOX)).toBe(false);
  });

  it("ticks a chosen agent, and names what it is missing instead of what it needs", () => {
    const html = renderList([{ ...ROW, checked: true, missing: ["Envoyer des courriels"] }]);
    expect(checked(html, BOX)).toBe(true);
    expect(html).toContain(`data-testid="${BOX}-missing"`);
  });

  it("says an agent needs nothing beyond what is always requested", () => {
    expect(renderList([{ ...ROW, needs: [] }])).toContain(T("agentNeedsNothing"));
  });

  it("locks an agent whose declaration is not read yet", () => {
    expect(renderList([{ ...ROW, needs: undefined }])).toMatch(
      /disabled=""[^>]*id="connect-scopes-agent-google-@acme\/triage"|id="connect-scopes-agent-google-@acme\/triage"[^>]*disabled=""/,
    );
  });

  it("says the agent list is loading, then that it failed", () => {
    expect(renderList([], { isLoading: true })).toContain(i18n.t("common:loading"));
    expect(renderList([], { error: new Error("boom") })).toContain(
      'data-testid="connect-scopes-agent-google-error"',
    );
  });

  it("renders nothing when no agent of the space declares the integration", () => {
    expect(renderList([])).toBe("");
  });
});
