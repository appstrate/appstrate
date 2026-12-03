// SPDX-License-Identifier: Apache-2.0

/**
 * A ref callback that gives the focus to an element once, when it appears: the heading of a step
 * that shows in turn (`tabIndex={-1}`, so a click or Tab never lands there). Stable, so a
 * re-render does not take the focus back.
 */
export const focusOnMount = (element: HTMLElement | null) => element?.focus();
