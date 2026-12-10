// SPDX-License-Identifier: Apache-2.0

/**
 * The platform integration's row says when the agent does not reach its `log` tool: runs of such
 * an agent cannot write its own progress entries, whatever the prompt asks (#2125). The rule is core's
 * `selectsPlatformLog`; this pins that the row reads it.
 */

import { describe, expect, it } from "bun:test";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../../test/space-context.ts";
import { ResourceSection } from "../resource-section.tsx";
import type { ResourceEntry } from "../types.ts";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

function renderSection(entries: ResourceEntry[]): string {
  return renderInSpace(
    <ResourceSection
      type="integration"
      title="Intégrations"
      emptyLabel="—"
      selectedEntries={entries}
      onChange={() => {}}
      toolPolicySpaceId={null}
    />,
    { queryClient: memberSpaceClient([testSpace("spc_a", [])]), overview: false },
  );
}

const platform = (tools?: ResourceEntry["tools"]): ResourceEntry => ({
  id: PLATFORM_INTEGRATION_ID,
  version: "^1.0.0",
  ...(tools === undefined ? {} : { tools }),
});

describe("ResourceSection — the platform row and its `log` tool", () => {
  it.each([
    ["selects no tool", platform([])],
    ["selects tools without `log`", platform(["note", "pin"])],
  ])("warns when the platform entry %s", (_label, entry) => {
    const html = renderSection([entry]);
    expect(html).toContain('data-testid="platform-no-log"');
    expect(html).toContain(i18n.t("agents:editor.platformNoLog"));
  });

  it.each([
    ["selects `log`", platform(["log", "note"])],
    ["inherits the default tools", platform()],
  ])("stays quiet when the platform entry %s", (_label, entry) => {
    expect(renderSection([entry])).not.toContain("platform-no-log");
  });

  it("warns on the platform row only, not on another integration's row", () => {
    const html = renderSection([platform(["note"]), { id: "@acme/gmail", version: "^1.0.0" }]);
    expect(html.match(/data-testid="platform-no-log"/g)).toHaveLength(1);
  });
});
