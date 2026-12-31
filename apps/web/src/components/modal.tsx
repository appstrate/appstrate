// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, type ReactNode } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@appstrate/ui/components/dialog";
import { shouldAutofocusComposer } from "@appstrate/ui/composer/composer-focus";
import { useDialogFocus } from "../hooks/use-dialog-focus";
import { INTEGRATED_TABLE_SURFACE } from "../lib/table-surface";
import { WorkingSpaceName } from "./space-name";

interface ModalProps {
  /**
   * Shown; `false` plays the closing animation while the caller keeps the dialog mounted. A
   * dialog mounted only while open leaves it out and closes at once.
   */
  open?: boolean;
  onClose: () => void;
  preventClose?: boolean;
  title: string;
  /**
   * The step a multi-step dialog is at: when it changes, the title takes the focus (the
   * dialog's counterpart of `WizardSection`), so the new step is announced from its start.
   */
  stepKey?: string;
  /** What the dialog does, read by assistive technology after the title. */
  description?: string;
  /**
   * In « Tous les espaces », name the space of the act: its explicit target, or the working
   * space when the action entered it before opening the dialog.
   */
  inSpace?: boolean | string;
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
}

const CONTROL = "a[href], button:not(:disabled), input, select, textarea, [tabindex='0']";

/**
 * What has the focus as a dialog opens: its first control. The dialog itself where a keyboard would
 * rise with a field, and while there is nothing in it but the button that closes it.
 */
function firstFocus(dialog: HTMLElement | null) {
  const first = dialog?.querySelector(CONTROL);
  return shouldAutofocusComposer() && !first?.matches("[data-slot='dialog-close']") ? true : dialog;
}

export function Modal({
  open = true,
  onClose,
  preventClose = false,
  title,
  stepKey,
  description,
  inSpace = false,
  children,
  actions,
  className,
}: ModalProps) {
  const focus = useDialogFocus(open);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const shownStep = useRef(stepKey);
  useEffect(() => {
    if (shownStep.current === stepKey) return;
    shownStep.current = stepKey;
    titleRef.current?.focus();
  }, [stepKey]);
  return (
    <Dialog open={open} onOpenChange={(v) => !v && !preventClose && onClose()}>
      <DialogContent
        ref={dialogRef}
        initialFocus={() => firstFocus(dialogRef.current)}
        {...focus}
        {...INTEGRATED_TABLE_SURFACE}
        className={className}
      >
        <DialogHeader>
          <DialogTitle
            ref={titleRef}
            tabIndex={stepKey === undefined ? undefined : -1}
            className={stepKey === undefined ? undefined : "outline-none"}
          >
            {title}
          </DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
          {inSpace && (
            <WorkingSpaceName
              spaceId={typeof inSpace === "string" ? inSpace : undefined}
              size="sm"
              className="text-muted-foreground"
            />
          )}
        </DialogHeader>
        {children}
        {actions && <DialogFooter>{actions}</DialogFooter>}
      </DialogContent>
    </Dialog>
  );
}
