// SPDX-License-Identifier: Apache-2.0

/**
 * Touch sizes apply in portrait and landscape. See the desktop-pointer variant in styles.css.
 * An icon `Button` takes its touch size (44 px) from `size="icon-sm"`: these classes only carry
 * what that size does not, so they must never set a touch size of their own.
 */
export const COMPOSER_BUTTON_CLASS = "shrink-0 rounded-lg";

export const ICON_BUTTON_CLASS = "text-muted-foreground desktop-pointer:size-7 [&_svg]:size-3.5";

/** Reserve the button's real box so a tap cannot remove a chip from its neighboring action. */
export const CHIP_REMOVE_CLASS = "flex size-10 shrink-0 items-center justify-center";
