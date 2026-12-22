// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps, MouseEvent } from "react";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { Spinner } from "@appstrate/ui/components/spinner";

/** Enter, Space and a form's implicit submit all reach a button as a click. */
function refuseClick(event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
}

/**
 * A shadcn `Button` whose action is in flight: unavailable, busy, and a spinner
 * drawn before its label, which stays so the button keeps its width.
 *
 * Pending is `aria-disabled`, never `disabled`: the browser takes the focus off a natively
 * disabled button. It wins over `disabled`, which many callers also raise while they are busy.
 */
export function PendingButton({
  pending = false,
  disabled,
  className,
  onClick,
  children,
  ...props
}: ComponentProps<typeof Button> & { pending?: boolean }) {
  return (
    <Button
      {...props}
      disabled={disabled && !pending}
      aria-disabled={pending || undefined}
      aria-busy={pending || undefined}
      // The look `Button` gives `disabled:`.
      className={cn(pending && "pointer-events-none opacity-50", className)}
      onClick={pending ? refuseClick : onClick}
    >
      {pending && <Spinner aria-hidden />}
      {children}
    </Button>
  );
}
