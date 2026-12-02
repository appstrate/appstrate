// SPDX-License-Identifier: Apache-2.0

/**
 * The connection request fields: the auth is asked only when several offer sets, the chosen set
 * names the permissions it requests, the recipients are the boxes the server offered, and what
 * the recipients' read or the submission says is shown under them.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { render } from "../../../test/render.tsx";
import { ApiError } from "../../../api/errors";
import type { ConnectionRequestCandidate } from "../../../hooks/use-connection-requests.ts";
import type { IntegrationManifestView } from "../../../hooks/use-integrations.ts";
import { errorMessage } from "../../../lib/mutation-error";
import { ConnectionRequestFields, type RequestAuthOption } from "../connection-request-modal.tsx";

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

const candidate = (userId: string, name: string): ConnectionRequestCandidate => ({
  user_id: userId,
  name,
  email: `${name.toLowerCase()}@acme.test`,
});

const CANDIDATES = [candidate("u1", "Bob"), candidate("u2", "Carol")];

const T = (key: string) => i18n.t(`settings:integration.connectionRequests.${key}`);

const VALUES = { authKey: "google", scopeSetId: "s1", recipientIds: [] as string[], message: "" };

function renderFields(props: Partial<Parameters<typeof ConnectionRequestFields>[0]> = {}): string {
  return render(
    <ConnectionRequestFields
      formId="f"
      manifest={MANIFEST}
      auths={AUTHS}
      values={VALUES}
      attempted={false}
      recipients={{ candidates: CANDIDATES, isLoading: false, error: null }}
      onChange={() => {}}
      onRecipientsChange={() => {}}
      onAuthChange={() => {}}
      {...props}
    />,
  );
}

const ticked = (html: string, id: string) =>
  new RegExp(
    `aria-checked="true"[^>]*data-testid="${id}"|data-testid="${id}"[^>]*aria-checked="true"`,
  ).test(html);

describe("ConnectionRequestFields", () => {
  it("does not ask the auth when only one offers sets", () => {
    expect(renderFields()).not.toContain(T("auth"));
  });

  it("asks the auth when several offer sets", () => {
    const html = renderFields({
      auths: [...AUTHS, { authKey: "other", label: "Clé API", sets: [SET] }],
    });
    expect(html).toContain(T("auth"));
  });

  it("names the permissions the chosen set requests under the set", () => {
    expect(renderFields()).toContain("Envoyer des courriels");
  });

  it("lists the members the server offered as boxes, ticking the chosen ones", () => {
    const html = renderFields({ values: { ...VALUES, recipientIds: ["u1"] } });
    expect(html).toContain("Bob");
    expect(html).toContain("carol@acme.test");
    expect(ticked(html, "f-recipient-u1")).toBe(true);
    expect(ticked(html, "f-recipient-u2")).toBe(false);
  });

  it("says when the server offers no member", () => {
    expect(
      renderFields({ recipients: { candidates: [], isLoading: false, error: null } }),
    ).toContain(T("noMembers"));
  });

  it("draws the skeleton while the members load", () => {
    const html = renderFields({
      recipients: { candidates: undefined, isLoading: true, error: null },
    });
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain("f-recipient-u1");
    expect(html).not.toContain(T("noMembers"));
  });

  it("shows the failure of the members' read, never the empty sentence", () => {
    const error = new ApiError("forbidden", "no", 403);
    const html = renderFields({ recipients: { candidates: undefined, isLoading: false, error } });
    expect(html).toContain(errorMessage(error));
    expect(html).not.toContain(T("noMembers"));
  });

  it("blames what a tried submission lacks", () => {
    const html = renderFields({
      attempted: true,
      values: { ...VALUES, scopeSetId: "" },
    });
    expect(html).toContain(T("noSet"));
    expect(html).toContain(T("noRecipients"));
  });

  it("shows the server's refusal of the recipients under them", () => {
    expect(renderFields({ recipientError: "Refusé par le serveur" })).toContain(
      "Refusé par le serveur",
    );
  });

  it("holds the message to the server's limit", () => {
    expect(renderFields()).toContain('maxLength="500"');
  });
});
