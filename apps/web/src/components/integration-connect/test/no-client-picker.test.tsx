// SPDX-License-Identifier: Apache-2.0

/** The picker's « no OAuth client » hint says why in the caller's own personal space. */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { NoClientPicker } = await import("../connection-picker-states.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");

const tr = (key: string) => i18n.t(key, { ns: "settings" });

function renderIn(personal: boolean) {
  const space = { ...testSpace("spc_a", ["integrations:read"]), personal };
  return renderInSpace(
    <NoClientPicker integrationId="@acme/gmail" integrationPath="/x" canOpenIntegration={false} />,
    { overview: false, queryClient: memberSpaceClient([space]) },
  );
}

describe("NoClientPicker", () => {
  it("says no client reaches the caller's personal space and an administrator can open it up", () => {
    const html = renderIn(true);
    expect(html).toContain(tr("integration.auth.noClientHintPersonal"));
    expect(html).not.toContain(tr("integration.auth.noClientHint"));
  });

  it("CONTROL: keeps the registration sentence in a team space", () => {
    const html = renderIn(false);
    expect(html).toContain(tr("integration.auth.noClientHint"));
    expect(html).not.toContain(tr("integration.auth.noClientHintPersonal"));
  });
});
