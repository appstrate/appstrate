// SPDX-License-Identifier: Apache-2.0

/**
 * A pending button is unavailable without being natively disabled, which would cost it the focus.
 * The focus itself needs a browser: `e2e/tests/interface/pending-button.ui.spec.ts`.
 */

import { describe, expect, it } from "bun:test";
import type { ComponentProps } from "react";
import { PendingButton } from "../pending-button.tsx";
import { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";

await i18nReady;

type Props = ComponentProps<typeof PendingButton>;

/** The button's opening tag. */
const tag = (props: Props) => render(<PendingButton {...props}>Save</PendingButton>).split(">")[0]!;

/** Clicks the button; returns whether its own handler ran and what the event was told. */
function click(props: Props) {
  const seen: string[] = [];
  const element = PendingButton({ ...props, onClick: () => seen.push("clicked") });
  element.props.onClick({
    preventDefault: () => seen.push("default prevented"),
    stopPropagation: () => seen.push("stopped"),
  });
  return seen;
}

describe("PendingButton", () => {
  it("is announced busy and unavailable while pending, not natively disabled", () => {
    for (const disabled of [false, true]) {
      const html = tag({ pending: true, disabled });
      expect(html).toContain('aria-disabled="true"');
      expect(html).toContain('aria-busy="true"');
      expect(html).not.toContain(' disabled=""');
    }
  });

  it("is natively disabled for any other reason, and plain otherwise", () => {
    expect(tag({ disabled: true })).toContain(' disabled=""');
    for (const props of [{ disabled: true }, {}]) {
      expect(tag(props)).not.toContain("aria-disabled=");
      expect(tag(props)).not.toContain("aria-busy=");
    }
    expect(tag({})).not.toContain(' disabled=""');
  });

  it("refuses a click while pending, the one that submits a form included", () => {
    expect(click({ pending: true, type: "submit" })).toEqual(["default prevented", "stopped"]);
    expect(click({ pending: false })).toEqual(["clicked"]);
  });
});
