// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { useConvertSpaceToTeam } from "../../hooks/use-spaces.ts";
import { render } from "../../test/render.tsx";
import i18n, { i18nReady } from "../../i18n.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";
import { SpaceConvertForm } from "../org-settings/space-convert-modal.tsx";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

await i18nReady;
await i18n.changeLanguage("fr");

function Host() {
  const convert = useConvertSpaceToTeam();
  return <SpaceConvertForm spaceId="spc_orphan" convert={convert} onClose={() => {}} />;
}

describe("the conversion of an orphaned personal space", () => {
  it("asks for the team space's name, empty, before converting", () => {
    const html = render(<Host />);
    const input = html.match(/<input[^>]*id="space-convert-name"[^>]*>/)?.[0];
    expect(input).toBeDefined();
    // Empty: the personal name is never shown, so there is none to start from.
    expect(input).not.toContain('value="');
    expect(html).toContain('for="space-convert-name"');
    expect(html).toContain(">Nom<");
    expect(html).toContain('data-testid="space-convert-submit"');
    expect(html).toContain("Convertir en espace d'équipe");
  });
});
