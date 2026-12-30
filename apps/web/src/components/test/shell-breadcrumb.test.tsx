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

  it("drops the parent of an agent sooner than another, for the agent's name to be read", () => {
    const { publish } = breadcrumbStore.getState();
    const agent = { id: "@acme/veille", name: "Veille", icon: null, color: null };
    const parentOf = (next: object) => {
      publish("runs", [{ label: "Parent" }, { label: "Veille", ...next }, { label: "Run #1" }]);
      spyOn(breadcrumbStore, "getInitialState").mockReturnValue(breadcrumbStore.getState());
      return render(<ShellBreadcrumb />).match(
        /<li[^>]*class="([^"]*)"[^>]*><span[^>]*>Parent/,
      )![1];
    };
    expect(parentOf({ agent })).toContain("@max-4xl/bar:hidden");
    expect(parentOf({})).toContain("@max-xl/bar:hidden");
  });
});
