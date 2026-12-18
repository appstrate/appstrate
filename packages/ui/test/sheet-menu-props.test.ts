// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { triggerName } from "../src/components/sheet-menu-props.ts";

type Fake = {
  nodeType: number;
  textContent?: string;
  childNodes: Fake[];
  getAttribute: (name: string) => string | null;
};

const text = (value: string): Fake => ({
  nodeType: 3,
  textContent: value,
  childNodes: [],
  getAttribute: () => null,
});
const element = (attrs: Record<string, string>, ...children: Fake[]): Fake => ({
  nodeType: 1,
  childNodes: children,
  getAttribute: (name) => attrs[name] ?? null,
});
const name = (node: Fake) => triggerName(node as unknown as HTMLElement);

describe("triggerName", () => {
  it("reads the text a screen reader announces, without an aria-hidden tile", () => {
    const row = element(
      {},
      element({ "aria-hidden": "true" }, text("S")),
      element({}, text("Studio")),
    );
    expect(name(row)).toBe("Studio");
  });

  it("prefers the trigger's aria-label", () => {
    expect(name(element({ "aria-label": "Actions" }, text("⋯")))).toBe("Actions");
  });

  it("takes the call site's label before anything it reads", () => {
    const row = element({ "aria-label": "Actions" }, text("SStudio"));
    expect(triggerName(row as unknown as HTMLElement, "Studio")).toBe("Studio");
  });

  it("trims the text it reads", () => {
    expect(name(element({}, text("  Réglages "), text(" ")))).toBe("Réglages");
  });
});
