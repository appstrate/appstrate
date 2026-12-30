// SPDX-License-Identifier: Apache-2.0

/**
 * Touch sizes apply in portrait and landscape. See the desktop-pointer variant in styles.css.
 * An icon `Button` takes its touch size (44 px) from `size="icon-sm"`: these classes only carry
 * what that size does not, so they must never set a touch size of their own.
 */
export const COMPOSER_BUTTON_CLASS = "shrink-0 rounded-lg";

export const ICON_BUTTON_CLASS = "text-muted-foreground desktop-pointer:size-7 [&_svg]:size-3.5";
