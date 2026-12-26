// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps } from "react";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import { ICON_BUTTON_CLASS } from "./touch-targets.ts";

// Every prop goes to the button, the handlers an `asChild` primitive (the action bar) gives included.
export function IconButton({
  label,
  className,
  ...props
}: ComponentProps<typeof Button> & { label: string }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      {...props}
      className={cn(ICON_BUTTON_CLASS, className)}
    />
  );
}
