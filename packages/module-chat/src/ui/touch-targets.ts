// SPDX-License-Identifier: Apache-2.0

import { ACTION_BAR_CLASS } from "@appstrate/ui/transcript/turn-footer";

/**
 * Touch sizes apply in portrait and landscape. See the desktop-pointer variant in styles.css.
 * An icon `Button` takes its touch size (44 px) from `size="icon-sm"`: these classes only carry
 * what that size does not, so they must never set a touch size of their own.
 */
export const COMPOSER_BUTTON_CLASS = "shrink-0 rounded-lg";

export const ICON_BUTTON_CLASS = "text-muted-foreground desktop-pointer:size-7 [&_svg]:size-3.5";

/** Copy under the user's own message: always there on touch, revealed by hover or focus under a mouse. */
export const USER_ACTION_BAR_CLASS = `mt-0.5 h-11 justify-end desktop-pointer:h-7 ${ACTION_BAR_CLASS}`;

/** Reserve the button's real box so a tap cannot remove a chip from its neighboring action. */
export const CHIP_REMOVE_CLASS = "flex size-10 shrink-0 items-center justify-center";
