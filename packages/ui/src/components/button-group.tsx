// SPDX-License-Identifier: Apache-2.0

import { cn } from "../cn.ts";

/**
 * shadcn's `button-group` (horizontal only). Deviations: an item's position is counted over the
 * items only (`:nth-child(… of …)`), not over every child: an open Base UI popup inserts hidden
 * `<span>`s beside its trigger (focus guards, the portal's `aria-owns`), and a plain
 * `:first-child` / `:last-child` then squared the outer corners and dropped a border while a menu
 * was open. And an item wrapping its button (a disabled reason's tooltip) passes the item's shape
 * on to it. `seamless` drops the border between the items too: a split button reads as one.
 */
function ButtonGroup({
  className,
  seamless = false,
  ...props
}: React.ComponentProps<"div"> & { seamless?: boolean }) {
  return (
    <div
      role="group"
      data-slot="button-group"
      className={cn(
        "flex w-fit items-stretch [&>*]:focus-visible:relative [&>*]:focus-visible:z-10",
        "[&>*:not(:nth-child(1_of_:not([data-base-ui-focus-guard],[aria-owns])))]:rounded-l-none [&>*:not(:nth-child(1_of_:not([data-base-ui-focus-guard],[aria-owns])))]:border-l-0 [&>*:not(:nth-last-child(1_of_:not([data-base-ui-focus-guard],[aria-owns])))]:rounded-r-none",
        "[&>*:not(:nth-child(1_of_:not([data-base-ui-focus-guard],[aria-owns])))>button]:rounded-l-none [&>*:not(:nth-child(1_of_:not([data-base-ui-focus-guard],[aria-owns])))>button]:border-l-0 [&>*:not(:nth-last-child(1_of_:not([data-base-ui-focus-guard],[aria-owns])))>button]:rounded-r-none",
        seamless &&
          "[&>*:not(:nth-last-child(1_of_:not([data-base-ui-focus-guard],[aria-owns])))]:border-r-0 [&>*:not(:nth-last-child(1_of_:not([data-base-ui-focus-guard],[aria-owns])))>button]:border-r-0",
        className,
      )}
      {...props}
    />
  );
}

export { ButtonGroup };
