// SPDX-License-Identifier: Apache-2.0

/**
 * The picker blocked by the reader's role names that role on its button and says the whole
 * refusal in its tooltip; blocked by the admin's policy, it names no role.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { BlockedPicker } = await import("../connection-picker-states.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");

const OPERATOR = { preset_role: "operator", name: "operator" };

function renderIn(canConnect: boolean, role: typeof OPERATOR | null = OPERATOR) {
  const space = { ...testSpace("spc_a", canConnect ? ["integrations:connect"] : []), role };
  return renderInSpace(<BlockedPicker integrationId="@acme/gmail" canConnect={canConnect} />, {
    overview: false,
    queryClient: memberSpaceClient([space]),
  });
}

/** The button's own label, apart from the tooltip's screen-reader text. */
const label = (html: string) => /<span class="truncate">([^<]*)<\/span>/.exec(html)?.[1];
const tooltip = (html: string) => /<span class="sr-only">([^<]*)<\/span>/.exec(html)?.[1];

describe("BlockedPicker", () => {
  it("names the reader's role on the button and says the whole refusal in the tooltip", () => {
    const html = renderIn(false);
    expect(label(html)).toBe("Votre rôle (Opérateur) ne permet pas d'ajouter de connexion");
    expect(tooltip(html)).toBe(
      "Votre rôle (Opérateur) ne permet pas d'ajouter de connexion. Demandez à un administrateur de l'espace.",
    );
  });

  it("names no role where the reader holds none", () => {
    const html = renderIn(false, null);
    expect(html).not.toContain("Votre rôle");
    expect(label(html)).toBe("Indisponible dans Atelier");
  });

  it("CONTROL: blocked by the admin's policy, names no role and has no tooltip", () => {
    const html = renderIn(true);
    expect(label(html)).toBe(
      i18n.t("detail.integrationMemberPicker.blockedByAdmin", { ns: "agents" }),
    );
    expect(tooltip(html)).toBeUndefined();
  });
});
