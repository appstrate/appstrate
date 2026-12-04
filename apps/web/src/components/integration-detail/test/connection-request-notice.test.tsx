// SPDX-License-Identifier: Apache-2.0

/** The notice on top of the connect dialog a request opened. */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { render } from "../../../test/render.tsx";
import type { ConnectionRequest } from "../../../hooks/use-connection-requests.ts";
import { ConnectionRequestNotice } from "../connection-request-notice.tsx";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const REQUEST: ConnectionRequest = {
  id: "r1",
  integration_package_id: "@acme/gmail",
  auth_key: "google",
  scope_set: { id: "s1", name: "Envoi" },
  message: "Pour les relances du lundi",
  created_by_name: "Alice",
  createdAt: "2026-12-01T10:00:00Z",
  recipients: [],
};

describe("ConnectionRequestNotice", () => {
  it("says who asks and for which permission set, with their message", () => {
    const html = render(<ConnectionRequestNotice request={REQUEST} />);
    expect(html).toContain("Alice vous demande de connecter cette intégration avec le jeu");
    expect(html).toContain("Envoi");
    expect(html).toContain("Pour les relances du lundi");
  });

  it("names an administrator when the requester's account is gone, and shows no empty message", () => {
    const html = render(
      <ConnectionRequestNotice request={{ ...REQUEST, created_by_name: null, message: null }} />,
    );
    expect(html).toContain("Un administrateur vous demande");
    expect(html).not.toContain('data-slot="alert-description"');
  });
});
