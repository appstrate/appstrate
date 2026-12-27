// SPDX-License-Identifier: Apache-2.0

/**
 * A line above the integrations says when the agent does not reach the platform's `log` tool: runs
 * of such an agent cannot write its own progress entries, whatever the prompt asks (#2125). The
 * rule is core's `selectsPlatformLog`; this pins that the section reads it.
 */

import { describe, expect, it } from "bun:test";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../../test/space-context.ts";
import { packageKeys } from "../../../lib/query-keys.ts";
import { ResourceSection } from "../resource-section.tsx";
import type { ResourceEntry } from "../types.ts";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

/** `listed` seeds the integration catalogue, for a reader of it. */
function renderSection(entries: ResourceEntry[], listed?: string[]): string {
  const queryClient = memberSpaceClient([testSpace("spc_a", listed ? ["integrations:read"] : [])]);
  if (listed) {
    queryClient.setQueryData(
      packageKeys.list("integrations", "org_1", "spc_a"),
      listed.map((id) => ({ id, description: `Description de ${id}` })),
    );
  }
  return renderInSpace(
    <ResourceSection
      type="integration"
      title="Intégrations"
      emptyLabel="—"
      selectedEntries={entries}
      onChange={() => {}}
      agentId="@acme/helper"
      homeSpaceId={null}
    />,
    { queryClient, spanning: false },
  );
}

const platform = (tools?: ResourceEntry["tools"]): ResourceEntry => ({
  id: PLATFORM_INTEGRATION_ID,
  version: "^1.0.0",
  ...(tools === undefined ? {} : { tools }),
});

describe("ResourceSection — the platform's `log` tool", () => {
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

  it("warns once, above the table, and leaves the row its description", () => {
    const html = renderSection(
      [platform(["note"]), { id: "@acme/gmail", version: "^1.0.0" }],
      [PLATFORM_INTEGRATION_ID, "@acme/gmail"],
    );
    expect(html.match(/data-testid="platform-no-log"/g)).toHaveLength(1);
    const [above, table] = html.split("<table");
    expect(above).toContain("platform-no-log");
    expect(table).toContain(`Description de ${PLATFORM_INTEGRATION_ID}`);
  });

  it("stays quiet about another integration, and when the platform row is flagged missing", () => {
    expect(renderSection([{ id: "@acme/gmail", tools: ["note"] }])).not.toContain(
      "platform-no-log",
    );
    expect(renderSection([platform([])], ["@acme/gmail"])).not.toContain("platform-no-log");
  });
});

describe("ResourceSection — the API access of a row", () => {
  const gmail = (api_access?: ResourceEntry["api_access"]): ResourceEntry => ({
    id: "@acme/gmail",
    version: "^1.0.0",
    api_access,
  });
  const readOnly = i18n.t("agents:detail.apiAccessReadOnly");

  it("is named beside the tools only when a limit is set", () => {
    const listed = ["@acme/gmail"];
    expect(renderSection([gmail({ methods: ["GET"] })], listed)).toContain(readOnly);
    expect(renderSection([gmail()], listed)).not.toContain(readOnly);
  });
});
