// SPDX-License-Identifier: Apache-2.0

/** The two buttons of a `VersionSwitch`, as its host finds them again on the message it draws next. */

export type VersionStep = "previous" | "next";

/** The attribute each button carries its step in. */
export const VERSION_STEP = "data-version";

/** Focuses the button of `message` that was pressed, or the other once it is at an end. */
export function focusVersionStep(message: ParentNode | null, pressed: VersionStep) {
  const buttons = [...(message?.querySelectorAll<HTMLElement>(`[${VERSION_STEP}]:enabled`) ?? [])];
  const button = buttons.find((each) => each.getAttribute(VERSION_STEP) === pressed) ?? buttons[0];
  button?.focus({ preventScroll: true });
}
