// SPDX-License-Identifier: Apache-2.0

/**
 * « Changer qui fournit la connexion », read through its body (the dialog chrome is a portal,
 * which renders nothing without a DOM): what handing a configuration to the members costs, and a
 * refusal said in place, with its count, or by its `apiError.<code>` sentence.
 */

import { describe, it, expect } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import commonFr from "../../locales/fr/common.json";
import settingsFr from "../../locales/fr/settings.json";
import { ApiError } from "../../api/errors.ts";
import { render } from "../../test/render.tsx";
import { modelConfigFixture } from "../../test/model-config-fixtures.ts";
import { ModelConfigProvidedByBody } from "../model-configs/model-config-dialogs.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

/** The French count sentence `modelConfigs.side.<key>`, as the dialog renders it. */
function pinned(key: string, count: number): string {
  const text = settingsFr[`modelConfigs.side.${key}` as keyof typeof settingsFr];
  return text.replace("{{count}}", String(count));
}

const BY_MEMBERS = modelConfigFixture({ provided_by: "members" });

function body(
  config: ReturnType<typeof modelConfigFixture>,
  value: "organization" | "members",
  error: unknown = null,
) {
  return render(
    <ModelConfigProvidedByBody
      config={config}
      value={value}
      onValueChange={() => {}}
      disabled={false}
      error={error}
    />,
  );
}

describe("ModelConfigProvidedByBody", () => {
  it("warns what a configuration handed to the members can no longer serve", () => {
    expect(body(modelConfigFixture(), "members")).toContain(
      settingsFr["modelConfigs.side.toMembers"],
    );
    expect(body(modelConfigFixture(), "organization")).not.toContain(
      settingsFr["modelConfigs.side.toMembers"],
    );
    expect(body(BY_MEMBERS, "members")).not.toContain(settingsFr["modelConfigs.side.toMembers"]);
  });

  it("states how many agents and schedules stop being served, pluralised", () => {
    const html = body(
      modelConfigFixture({ pinned_agent_count: 1, pinned_schedule_count: 3 }),
      "members",
    );
    expect(html).toContain(pinned("pinnedAgents_one", 1));
    expect(html).toContain(pinned("pinnedSchedules_other", 3));
    const many = body(
      modelConfigFixture({ pinned_agent_count: 4, pinned_schedule_count: 1 }),
      "members",
    );
    expect(many).toContain(pinned("pinnedAgents_other", 4));
    expect(many).toContain(pinned("pinnedSchedules_one", 1));
  });

  it("says nothing of counts that are zero, unknown, or not at stake", () => {
    for (const config of [
      modelConfigFixture({ pinned_agent_count: 0, pinned_schedule_count: 0 }),
      modelConfigFixture({ pinned_agent_count: null, pinned_schedule_count: null }),
    ]) {
      expect(body(config, "members")).not.toContain("épinglé");
      expect(body(config, "members")).not.toMatch(/actives? l'/);
    }
    const html = body(
      modelConfigFixture({ pinned_agent_count: 2, pinned_schedule_count: 0 }),
      "members",
    );
    expect(html).toContain("2 agents épinglés");
    expect(html).not.toMatch(/actives? l'/);
    expect(
      body(modelConfigFixture({ pinned_agent_count: 2, pinned_schedule_count: 2 }), "organization"),
    ).not.toContain("épinglés");
  });

  it("says the refusal in place, with the count of connections still held", () => {
    const refused = new ApiError("model_config_has_connections", "refused", 409, undefined, {
      connection_count: 2,
    });
    expect(body(BY_MEMBERS, "organization", refused)).toContain(
      settingsFr["modelConfigs.side.refused.memberConnections_other"].replace("{{count}}", "2"),
    );
  });

  it("says any other failure by its own sentence", () => {
    const forbidden = new ApiError("forbidden", "Forbidden", 403);
    expect(body(BY_MEMBERS, "organization", forbidden)).toContain(commonFr["apiError.forbidden"]);
  });

  it("says nothing before a save fails", () => {
    expect(body(BY_MEMBERS, "organization")).not.toContain('data-slot="field-error"');
  });
});
