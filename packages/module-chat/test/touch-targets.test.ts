// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { buttonVariants } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import {
  COMPOSER_BUTTON_CLASS,
  ICON_BUTTON_CLASS,
  CHIP_REMOVE_CLASS,
} from "../src/ui/touch-targets.ts";

const tokens = (classes: string) => classes.split(/\s+/);
/** What an icon `Button` renders with `size="icon-sm"` and these classes. */
const iconSm = (classes: string) => tokens(cn(buttonVariants({ size: "icon-sm" }), classes));

describe.each([
  ["composer button", iconSm(COMPOSER_BUTTON_CLASS)],
  ["composer tool button", iconSm(cn(COMPOSER_BUTTON_CLASS, "text-muted-foreground"))],
  ["message icon button", iconSm(ICON_BUTTON_CLASS)],
  ["queue icon button", iconSm(cn(ICON_BUTTON_CLASS, "desktop-pointer:size-6"))],
])("%s", (_name, list) => {
  it("is 44 px on touch", () => {
    expect(list).toContain("size-11");
  });
});

describe("chip remove button", () => {
  it("reserves 40 px for touch", () => {
    expect(tokens(CHIP_REMOVE_CLASS)).toContain("size-10");
  });
});
