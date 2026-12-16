// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { pickValue, toggleValue } from "../toggle-value";

describe("toggleValue", () => {
  it("adds an unticked value and removes a ticked one", () => {
    expect(toggleValue(["a"], "b")).toEqual(["a", "b"]);
    expect(toggleValue(["a", "b"], "a")).toEqual(["b"]);
  });
});

describe("pickValue", () => {
  it("replaces the previous value with the ticked one", () => {
    expect(pickValue(["a"], "b")).toEqual(["b"]);
    expect(pickValue([], "a")).toEqual(["a"]);
  });

  it("empties the dimension when the ticked value is unticked", () => {
    expect(pickValue(["a"], "a")).toEqual([]);
  });
});
