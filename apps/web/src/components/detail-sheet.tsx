// SPDX-License-Identifier: Apache-2.0

/** The panel a line's or a row's click opens on the right: its title, its deeds, its detail. */

import { memo, type ReactNode } from "react";
import { Sheet, SheetContent, SheetTitle } from "@appstrate/ui/components/sheet";

/** What was open stays drawn while the sheet slides out. */
const HeldOnClose = memo(
  ({ children }: { open: boolean; children: ReactNode }) => children,
  (_, next) => !next.open,
);
HeldOnClose.displayName = "HeldOnClose";

export function DetailSheet({
  open,
  onClose,
  title,
  actions,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        side="right"
        aria-describedby={undefined}
        className="flex w-[min(92vw,36rem)] flex-col gap-3 overflow-y-auto p-4 sm:max-w-none"
      >
        <HeldOnClose open={open}>
          <SheetTitle className="pr-8 break-words">{title}</SheetTitle>
          {actions && (
            <div className="flex flex-wrap items-center gap-2 empty:hidden">{actions}</div>
          )}
          {children}
        </HeldOnClose>
      </SheetContent>
    </Sheet>
  );
}
