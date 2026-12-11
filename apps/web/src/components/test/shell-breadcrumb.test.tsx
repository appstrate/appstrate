// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { render } from "../../test/render.tsx";
import { breadcrumbStore } from "../../stores/breadcrumb-store.ts";
import { ShellBreadcrumb } from "../shell-breadcrumb.tsx";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

// A static render reads a store's initial state, so the published trail stands in for it.
let restore = () => {};
beforeEach(() => {
  const { publish } = breadcrumbStore.getState();
  publish("earlier-page", [{ label: "Earlier-page-trail" }]);
  publish("runs", [{ label: "Runs-page-trail" }]);
  const snapshot = spyOn(breadcrumbStore, "getInitialState").mockReturnValue(
    breadcrumbStore.getState(),
  );
  restore = () => {
    snapshot.mockRestore();
    breadcrumbStore.getState().clear("runs");
  };
});
afterEach(() => restore());

describe("ShellBreadcrumb", () => {
  it("draws the trail the current page published, not the one it replaced", () => {
    const html = render(<ShellBreadcrumb />);
    expect(html).toContain("Runs-page-trail");
    expect(html).not.toContain("Earlier-page-trail");
  });
});
