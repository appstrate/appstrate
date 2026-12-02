// SPDX-License-Identifier: Apache-2.0

/**
 * The connection request form: the auth is asked only when several offer sets, the set names the
 * permissions it requests, the members are boxes, and the server's refusal of a recipient reads
 * under them.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { render } from "../../../test/render.tsx";
import type { IntegrationManifestView } from "../../../hooks/use-integrations.ts";
import type { SpaceMemberObject } from "../../../hooks/use-space-members.ts";
import { ConnectionRequestForm, type RequestAuthOption } from "../connection-request-modal.tsx";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const MANIFEST = {
  auths: {
    google: {
      type: "oauth2",
      scope_catalog: [{ value: "gmail.send", label: "Envoyer des courriels" }],
    },
  },
} as unknown as IntegrationManifestView;

const SET = {
  id: "s1",
  auth_key: "google",
  name: "Envoi",
  description: null,
  scopes: ["gmail.send"],
  unknown_scopes: [],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};

const AUTHS: RequestAuthOption[] = [{ authKey: "google", label: "OAuth2", sets: [SET] }];

const member = (userId: string, name: string): SpaceMemberObject => ({
  object: "space_member",
  userId,
  name,
  email: `${name.toLowerCase()}@acme.test`,
  org_role: "member",
  source: "explicit",
  role: { preset_role: "runner", name: "Runner" },
  createdAt: null,
});

const MEMBERS = [member("u1", "Bob"), member("u2", "Carol")];

const T = (key: string) => i18n.t(`settings:integration.connectionRequests.${key}`);

function renderForm(props: Partial<Parameters<typeof ConnectionRequestForm>[0]> = {}): string {
  return render(
    <ConnectionRequestForm
      formId="f"
      packageId="@acme/gmail"
      manifest={MANIFEST}
      auths={AUTHS}
      members={MEMBERS}
      membersPending={false}
      onSubmit={() => {}}
      {...props}
    />,
  );
}

describe("ConnectionRequestForm", () => {
  it("does not ask the auth when only one offers sets", () => {
    const html = renderForm();
    expect(html).not.toContain(T("auth"));
    expect(html).toContain(T("set"));
  });

  it("asks the auth when several offer sets", () => {
    const html = renderForm({
      auths: [...AUTHS, { authKey: "other", label: "Clé API", sets: [SET] }],
    });
    expect(html).toContain(T("auth"));
  });

  it("lists the members as unticked boxes under the recipients", () => {
    const html = renderForm();
    expect(html).toContain("Bob");
    expect(html).toContain("carol@acme.test");
    expect(html).toContain('data-testid="f-recipient-u1"');
    expect(html).not.toMatch(/aria-checked="true"[^>]*data-testid="f-recipient-u1"/);
  });

  it("says when no member can connect, and shows a skeleton while they load", () => {
    expect(renderForm({ members: [] })).toContain(T("noMembers"));
    const loading = renderForm({ members: [], membersPending: true });
    expect(loading).not.toContain(T("noMembers"));
    expect(loading).not.toContain('data-testid="f-recipient-u1"');
  });

  it("blames nothing before a submission", () => {
    const html = renderForm();
    expect(html).not.toContain(T("noSet"));
    expect(html).not.toContain(T("noRecipients"));
  });

  it("shows no refusal for recipients that were not submitted", () => {
    // The refusal belongs to the recipients last sent; a form that was not submitted holds none.
    expect(renderForm({ recipientError: "Refusé par le serveur" })).not.toContain(
      "Refusé par le serveur",
    );
  });

  it("holds the message to the server's limit", () => {
    expect(renderForm()).toContain('maxLength="500"');
  });
});
