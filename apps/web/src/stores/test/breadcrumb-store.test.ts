// SPDX-License-Identifier: Apache-2.0

/**
 * The page's trail is one layer: the slot remembers its writer, a writer clears it on unmount only
 * while it still owns it, and a republish of the same entries changes nothing.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { breadcrumbStore } from "../breadcrumb-store.ts";

const { publish, clear } = breadcrumbStore.getState();
const labels = () => breadcrumbStore.getState().entries.map((entry) => entry.label);

beforeEach(() => {
  breadcrumbStore.setState({ owner: null, entries: [] });
});

describe("breadcrumb layer", () => {
  it("shows the trail its writer published", () => {
    publish("runs", [{ label: "Runs" }]);

    expect(labels()).toEqual(["Runs"]);
  });

  it("clears the trail of the unmounting writer", () => {
    publish("runs", [{ label: "Runs" }]);

    clear("runs");
    expect(labels()).toEqual([]);
  });

  it("leaves a trail a newer writer took over", () => {
    publish("runs", [{ label: "Runs" }]);
    publish("run-detail", [{ label: "Runs", href: "/o/acme/s/all/runs" }, { label: "#12" }]);

    clear("runs");
    expect(labels()).toEqual(["Runs", "#12"]);
  });

  it("republishes an entry that becomes a slot under the same label", () => {
    publish("chat", [{ label: "Thread" }]);
    publish("chat", [{ label: "Thread", slot: true }]);

    expect(breadcrumbStore.getState().entries[0]!.slot).toBe(true);
  });

  it("republishes an agent whose tile is read after its name", () => {
    publish("run", [{ label: "Veille", agent: { id: "@acme/veille" } }]);
    const read = { id: "@acme/veille", icon: "lucide:telescope" };
    publish("run", [{ label: "Veille", agent: read }]);
    const before = breadcrumbStore.getState();
    expect(before.entries[0]!.agent).toEqual(read);

    publish("run", [{ label: "Veille", agent: { ...read } }]);
    expect(breadcrumbStore.getState()).toBe(before);
  });

  it("republishes an ancestor that leaves a narrow header once the title is known", () => {
    publish("run", [{ label: "Veille" }]);
    publish("run", [{ label: "Veille", leavesNarrow: true }]);

    expect(breadcrumbStore.getState().entries[0]!.leavesNarrow).toBe(true);
  });

  it("leaves the store untouched when nothing changed", () => {
    publish("runs", [{ label: "Runs", href: "/o/acme/s/all/runs" }]);
    const before = breadcrumbStore.getState();
    publish("runs", [{ label: "Runs", href: "/o/acme/s/all/runs" }]);

    expect(breadcrumbStore.getState()).toBe(before);
  });
});
