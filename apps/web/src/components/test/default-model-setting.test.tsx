// SPDX-License-Identifier: Apache-2.0

/**
 * « Modèle par défaut »: a default each member provides is accepted, and says what it cannot
 * serve.
 */

import { describe, it, expect } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import settingsFr from "../../locales/fr/settings.json";
import { render } from "../../test/render.tsx";
import { modelConfigFixture } from "../../test/model-config-fixtures.ts";
import { orgModelFixture } from "../../test/org-model-fixture.ts";
import { DefaultModelSetting } from "../model-configs/default-model-setting.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const MEMBERS = modelConfigFixture({ id: "cfg_m", provided_by: "members", org_connection: "none" });
const ORG = modelConfigFixture({ id: "cfg_1" });

function setting(config: ReturnType<typeof modelConfigFixture>) {
  const model = orgModelFixture({ config_id: config.id, is_default: true, billed_to: null });
  return render(<DefaultModelSetting models={[model]} configs={[config]} registry={[]} canWrite />);
}

describe("DefaultModelSetting", () => {
  it("says a default each member provides serves no call without a member, and blocks nothing", () => {
    const html = setting(MEMBERS);
    expect(html).toContain(settingsFr["modelConfigs.default.membersProvide"]);
    expect(html).not.toContain("ne peut pas servir de modèle par défaut");
  });

  it("says nothing of members on a default the organization provides", () => {
    const html = setting(ORG);
    expect(html).not.toContain(settingsFr["modelConfigs.default.membersProvide"]);
    // Unserved by the organization: the existing warning stands.
    expect(html).toContain("ne peut pas servir de modèle par défaut");
  });
});
