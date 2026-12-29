// SPDX-License-Identifier: Apache-2.0

/** Which press on a line that opens elsewhere opens it. */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { MouseEvent, ReactElement } from "react";
import { TranscriptLine } from "../src/transcript/transcript-line.tsx";

describe("a line pressed anywhere", () => {
  let selected = false;
  const had = Object.getOwnPropertyDescriptor(globalThis, "window");
  beforeAll(() => {
    const window = { getSelection: () => ({ isCollapsed: !selected }) };
    Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  });
  afterAll(() => {
    if (had) Object.defineProperty(globalThis, "window", had);
    else Reflect.deleteProperty(globalThis, "window");
  });

  const line = { contains: () => true };
  /** What is pressed: in the line `of`, inside `control` when there is one. */
  const at = (of: object = line, control: object | null = null) => ({
    closest: (selector: string) => (selector === "[data-item-id]" ? of : control),
  });
  const opens = (target: object, modifiers: object = {}) => {
    let opened = 0;
    const { props } = TranscriptLine({
      id: "1",
      current: false,
      onOpen: () => (opened += 1),
      children: null,
    }) as ReactElement<{ onClick: (event: MouseEvent) => void }>;
    props.onClick({ target, currentTarget: line, ...modifiers } as unknown as MouseEvent);
    return opened;
  };

  it("opens once, unless a control in it answers or the press is the browser's", () => {
    expect(opens(at())).toBe(1);
    expect(opens(at(line, {}))).toBe(0);
    expect(opens(at(), { metaKey: true })).toBe(0);
  });

  it("leaves a line of the run it holds to that line", () => {
    expect(opens(at({}))).toBe(0);
  });

  it("does not open on a text being selected", () => {
    selected = true;
    expect(opens(at())).toBe(0);
    selected = false;
  });

  it("answers no press where it opens nothing", () => {
    const { props } = TranscriptLine({
      id: "1",
      current: false,
      children: null,
    }) as ReactElement<{ onClick?: unknown }>;
    expect(props.onClick).toBeUndefined();
  });
});
