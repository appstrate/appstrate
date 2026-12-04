// SPDX-License-Identifier: Apache-2.0

/**
 * The stored « Tous les espaces » choices: a boolean entry is the reader's choice, any other value is
 * no choice, and no choice reads as on. Each write reads the persisted map, so the tests drive the
 * store through `set` rather than through its initial state — the module may already be loaded by
 * another file of the same test process.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

const storage = installFakeStorage();
const { overviewChosen, overviewStore } = await import("../overview-store.ts");

beforeEach(() => {
  storage.setItem(
    "appstrate:web:overview",
    JSON.stringify({ "u_1:org_1": true, "u_1:org_2": "false", "u_1:org_3": 1, "u_1:org_4": false }),
  );
});

describe("overviewStore", () => {
  it("reads back only the entries stored as booleans", () => {
    overviewStore.getState().set("u_1:org_9", false);
    expect(overviewStore.getState().chosen).toEqual({
      "u_1:org_1": true,
      "u_1:org_4": false,
      "u_1:org_9": false,
    });
  });

  it("keeps both choices when it writes over what another tab stored", () => {
    overviewStore.getState().set("u_1:org_5", true);
    expect(JSON.parse(storage.getItem("appstrate:web:overview")!)).toEqual({
      "u_1:org_1": true,
      "u_1:org_4": false,
      "u_1:org_5": true,
    });
  });
});

describe("overviewChosen", () => {
  it("is on until the reader narrows to a space", () => {
    const chosen = { "u_1:org_1": true, "u_1:org_2": false };
    expect(overviewChosen(chosen, "u_1:org_1")).toBe(true);
    expect(overviewChosen(chosen, "u_1:org_2")).toBe(false);
    // No choice stored for this account and organization: a new browser, an invitation, a new org.
    expect(overviewChosen(chosen, "u_1:org_3")).toBe(true);
  });
});
