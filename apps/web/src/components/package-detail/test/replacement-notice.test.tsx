// SPDX-License-Identifier: Apache-2.0

/**
 * The notice of a recommended replacement names it, links it only where it opens for the reader,
 * and draws nothing on an integration that announces none.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { $api } = await import("../../../api/client.ts");
const { ReplacementNotice } = await import("../replacement-notice.tsx");
const { libraryItem } = await import("../../../test/library-item.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const NEW = "@acme/calendar-mcp";

/** The notice as a reader holding `permissions` sees it, `NEW` in their library when `listed`. */
function notice(replacedBy: string | null, { permissions = ["integrations:read"], listed = true }) {
  const queryClient = memberSpaceClient([testSpace("spc_a", permissions)]);
  const row = libraryItem({ id: NEW, type: "integration", name: "Agenda" });
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } })
      .queryKey,
    {
      object: "library",
      spaces: [],
      packages: { agent: [], skill: [], integration: listed ? [row] : [] },
    },
  );
  return renderInSpace(<ReplacementNotice replacedBy={replacedBy} />, {
    spanning: false,
    queryClient,
    rest: "integrations",
  });
}

describe("ReplacementNotice", () => {
  it("names the replacement, links its page and says this one keeps working", () => {
    const html = notice(NEW, {});
    expect(html).toMatch(
      new RegExp(`<a [^>]*href="/o/acme/s/spc_a/integrations/${NEW}"[^>]*>Agenda</a>`),
    );
    expect(html).toContain("continue de fonctionner");
    expect(html).toContain('role="note"');
  });

  it("names it by its id, with no link, where the reader cannot open it", () => {
    for (const html of [notice(NEW, { listed: false }), notice(NEW, { permissions: [] })]) {
      expect(html).toContain("est recommandée");
      expect(html).not.toContain("<a ");
    }
    expect(notice(NEW, { listed: false })).toContain(NEW);
  });

  it("draws nothing when no replacement is announced", () => {
    expect(notice(null, {})).not.toContain("integration-replacement");
  });
});
