// SPDX-License-Identifier: Apache-2.0

/**
 * « Activation dans les espaces », as its body renders (the modal is a portal): one row per space
 * holding the package, the home first and marked, each with its state, its switch and, where the
 * reader may not flip it, why. A flip acts at once, through the library's own activation doors.
 */

import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type { LibraryPackageItem } from "../../../hooks/use-library.ts";
import type { TestIdProps } from "../../../test/testid-walker.tsx";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { PackageActivationList } = await import("../activation-dialog.tsx");
const { renderInSpace, testSpace } = await import("../../../test/space-context.ts");
const { elementsByTestId } = await import("../../../test/testid-walker.tsx");
const { $api, client: api } = await import("../../../api/client.ts");
const i18nModule = await import("../../../i18n.ts");
const settingsFr = (await import("../../../locales/fr/settings.json")).default;
const commonFr = (await import("../../../locales/fr/common.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const HEADER = { "X-Org-Id": "org_1" };
const ID = "@acme/notes";

type Cell = LibraryPackageItem["activation"][number];
const may = (spaceId: string, activate: Cell["activate"], deactivate = activate): Cell => ({
  spaceId,
  activate,
  deactivate,
});

const ROW: Partial<LibraryPackageItem> = {
  id: ID,
  type: "integration",
  name: "Notes",
  home_space_id: "spc_home",
  placements: [
    { space_id: "spc_home", via: "home", state: "inactive", shared_by: null },
    { space_id: "spc_b", via: "organization", state: "active", shared_by: null },
    { space_id: "spc_c", via: "organization", state: "none", shared_by: null },
  ],
  activation: [
    may("spc_home", "allowed"),
    may("spc_b", "allowed", "forbidden"),
    may("spc_c", "allowed"),
  ],
};

function cache(row: Partial<LibraryPackageItem> = ROW) {
  const qc = new QueryClient();
  qc.setQueryData(
    ["orgs"],
    [{ id: "org_1", name: "Acme", slug: "acme", role: "admin", permissions: [] }],
  );
  qc.setQueryData(
    $api.queryOptions("get", "/api/spaces", { params: { header: HEADER } }).queryKey,
    {
      object: "list",
      hasMore: false,
      data: [testSpace("spc_b", []), testSpace("spc_home", []), testSpace("spc_c", [])],
    },
  );
  qc.setQueryData(
    $api.queryOptions("get", "/api/library", { params: { header: HEADER } }).queryKey,
    {
      spaces: [],
      packages: { agent: [], skill: [], integration: [row] },
    },
  );
  return qc;
}

const html = (qc = cache(), spaceId = "spc_b") =>
  renderInSpace(<PackageActivationList packageId={ID} />, {
    queryClient: qc,
    overview: false,
    spaceId,
  });

function controls(qc = cache()) {
  const items = new Map<string, TestIdProps>();
  function Probe() {
    for (const [id, props] of elementsByTestId(<PackageActivationList packageId={ID} />))
      items.set(id, props);
    return null;
  }
  renderInSpace(<Probe />, { queryClient: qc, overview: false, spaceId: "spc_b" });
  return items;
}

const posts: unknown[] = [];
const postSpy = spyOn(api, "POST").mockImplementation(((path: string, init: unknown) => {
  posts.push([path, init]);
  return Promise.resolve({ data: { warnings: [] }, response: new Response() });
}) as never);
afterEach(() => {
  posts.length = 0;
});
afterAll(() => postSpy.mockRestore());

describe("PackageActivationList", () => {
  it("lists the spaces holding the package, the home first, with their state", () => {
    const out = html();
    expect(out).toContain('data-testid="activation-space-spc_home"');
    expect(out).toContain('data-testid="activation-space-spc_b"');
    expect(out).not.toContain("activation-space-spc_c");
    expect(out.indexOf("activation-space-spc_home")).toBeLessThan(
      out.indexOf("activation-space-spc_b"),
    );
    expect(out).toContain(settingsFr["reach.owner"]);
    expect(out).toContain(settingsFr["activation.off_integration"]);
    expect(out).toContain(settingsFr["activation.on_integration"]);
  });

  it("locks a switch the reader may not flip, saying why", () => {
    const found = controls();
    expect(found.get("activation-switch-spc_home")).toMatchObject({
      checked: false,
      disabled: false,
    });
    expect(found.get("activation-switch-spc_b")).toMatchObject({ checked: true, disabled: true });
    expect(html()).toContain(commonFr["library.cannotDeactivate"]);
  });

  it("switches a space on at once through its activation door", async () => {
    const flip = controls().get("activation-switch-spc_home")?.onCheckedChange as (
      on: boolean,
    ) => void;
    flip(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posts).toEqual([
      [
        "/api/spaces/{id}/packages",
        { params: { path: { id: "spc_home" } }, body: { packageId: ID } },
      ],
    ]);
  });

  it("says no space holds it yet", () => {
    const out = html(cache({ ...ROW, placements: [] }));
    expect(out).toContain('data-testid="activation-empty"');
  });
});
