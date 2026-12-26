// SPDX-License-Identifier: Apache-2.0

import * as React from "react";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import { ICON_BUTTON_CLASS } from "./touch-targets.ts";

// forwardRef + prop spread so `asChild`/Slot-injected handlers (onClick from
// the action-bar/branch-picker primitives) actually reach the button.
export const IconButton = React.forwardRef<
  HTMLButtonElement,
  React.ComponentProps<typeof Button> & { label: string }
>(({ label, children, ...props }, ref) => (
  <Button
    ref={ref}
    type="button"
    variant="ghost"
    size="icon-sm"
    aria-label={label}
    title={label}
    {...props}
    className={cn(ICON_BUTTON_CLASS, props.className)}
  >
    {children}
  </Button>
));
IconButton.displayName = "IconButton";
