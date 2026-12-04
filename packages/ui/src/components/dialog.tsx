// SPDX-License-Identifier: Apache-2.0

import * as React from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { X } from "lucide-react";

import { cn } from "../cn.ts";
import type { WithClassName } from "./primitive-props.ts";
import { useUiLabels } from "./ui-labels.ts";

const Dialog = DialogPrimitive.Root;

const DialogTrigger = DialogPrimitive.Trigger;

const DialogPortal = DialogPrimitive.Portal;

const DialogClose = DialogPrimitive.Close;

/**
 * The backdrop of a dialog, a sheet and an alert dialog. Base UI unmounts the dialog when its
 * popup's animation ends, not its backdrop's: a backdrop whose fade ends first holds its last
 * frame, or it flashes back to opaque until then.
 *
 * A nested dialog keeps its backdrop (`forceRender`): its outside press lands there, and it dims
 * the dialog underneath as a layer of its own, over that dialog's border and stacked content
 * alike. Under it the outer backdrop lightens, so the margin stays as dark as with one dialog:
 * 1 − (1 − 0.6) × (1 − 0.5) = 0.8. It fades only into that state, alongside the nested fade-in:
 * a `Modal` unmounts at once on close, and the backdrop must darken back in the same frame.
 */
export const DIALOG_OVERLAY_CLASS =
  "data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-closed:fill-mode-forwards data-open:fade-in-0 fixed inset-0 z-50 bg-black/80 [&:has(~[data-nested-dialog-open])]:bg-black/60 [&:has(~[data-nested-dialog-open])]:transition-colors [&:has(~[data-nested])]:bg-black/50";

function DialogOverlay({ className, ...props }: WithClassName<DialogPrimitive.Backdrop.Props>) {
  return (
    <DialogPrimitive.Backdrop
      data-slot="dialog-overlay"
      forceRender
      className={cn(DIALOG_OVERLAY_CLASS, className)}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  ...props
}: WithClassName<DialogPrimitive.Popup.Props>) {
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Popup
        className={cn(
          "bg-background data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 fixed top-[50%] left-[50%] z-50 grid max-h-[calc(100svh-2rem)] w-full max-w-lg translate-x-[-50%] translate-y-[-50%] gap-4 overflow-y-auto border p-6 shadow-lg duration-200 outline-none sm:rounded-lg",
          className,
        )}
        {...props}
      >
        {children}
        <DialogPrimitive.Close
          data-slot="dialog-close"
          className="ring-offset-background focus:ring-ring absolute top-4 right-4 rounded-sm opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-offset-2 focus:outline-none disabled:pointer-events-none"
        >
          <X className="h-4 w-4" />
          <span className="sr-only">{useUiLabels().close}</span>
        </DialogPrimitive.Close>
      </DialogPrimitive.Popup>
    </DialogPortal>
  );
}

const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("flex flex-col space-y-1.5 text-center sm:text-left", className)} {...props} />
);

const DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn("flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2", className)}
    {...props}
  />
);

function DialogTitle({ className, ...props }: WithClassName<DialogPrimitive.Title.Props>) {
  return (
    <DialogPrimitive.Title
      className={cn("text-lg leading-none font-semibold tracking-tight", className)}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: WithClassName<DialogPrimitive.Description.Props>) {
  return (
    <DialogPrimitive.Description
      className={cn("text-muted-foreground text-sm", className)}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogClose,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
};
