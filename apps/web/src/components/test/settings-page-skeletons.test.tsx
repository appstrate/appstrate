// SPDX-License-Identifier: Apache-2.0

// A settings page's route skeleton draws the blocks the page draws, under the same gates.

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: { mcp: true, oidc: true }, trustedOrigins: [] } });

const { i18nReady } = await import("../../i18n.ts");
const { AppsPageSkeleton, ConnectionsPageSkeleton } = await import("../loading-skeletons.tsx");
const { memberSpaceClient } = await import("../../test/space-context.ts");
const { renderAtAddress } = await import("../../test/render-at-address.ts");
const { render } = await import("../../test/render.tsx");
await i18nReady;

const count = (html: string, needle: string) => html.split(needle).length - 1;

function appsSkeleton(permissions: string[]) {
  const qc = memberSpaceClient([]);
  qc.setQueryData(
    ["orgs"],
    [{ id: "org_1", name: "Acme", slug: "acme", role: "member", permissions }],
  );
  return renderAtAddress(<AppsPageSkeleton />, { path: "/o/acme/me/apps", queryClient: qc });
}

describe("settings page skeletons", () => {
  // One section heading per block: the client to connect, then each grant table.
  const heading = "mb-4 w-48 text-base font-semibold";

  it("draws the every-member grant table only for a holder of access-grants:read", () => {
    expect(count(appsSkeleton([]), heading)).toBe(2);
    expect(count(appsSkeleton(["access-grants:read"]), heading)).toBe(3);
  });

  it("draws the connections page's heading line, intro card and folded source groups", () => {
    const html = render(<ConnectionsPageSkeleton />);
    expect(count(html, 'role="status"')).toBe(1);
    // The intro card, then the three source group cards the list waits with.
    expect(count(html, "p-5")).toBe(4);
    expect(count(html, "size-7 shrink-0 rounded-md")).toBe(3);
  });
});
