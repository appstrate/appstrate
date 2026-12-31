// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "@/components/app-ui/pending-button";
import {
  useId,
  type ComponentProps,
  type FormEventHandler,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { DialogFooter } from "@appstrate/ui/components/dialog";
import { FieldError } from "@appstrate/ui/components/field";
import { Modal } from "./modal";

/**
 * What the dismiss button of a body reads: « Annuler » while nothing is made yet, « Fermer » once
 * the thing the dialog sets up already exists (a step of the add-configuration flow).
 */
export type DismissLabel = "cancel" | "close";

/** The outline button that leaves a dialog's body: « Annuler » or « Fermer » (`DismissLabel`). */
export function DismissButton({
  label = "cancel",
  onClick,
  disabled,
}: {
  label?: DismissLabel;
  onClick: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation("common");
  return (
    <Button type="button" variant="outline" onClick={onClick} disabled={disabled}>
      {t(label === "close" ? "btn.close" : "btn.cancel")}
    </Button>
  );
}

interface FormBodyProps {
  /** The dismiss button; the frame's own close (X, Escape) is the host's. */
  onCancel: () => void;
  dismissLabel?: DismissLabel;
  onSubmit: FormEventHandler<HTMLFormElement>;
  /** The request is in flight: Cancel is disabled and the submit shows its spinner. */
  isPending?: boolean;
  /** Pressed, it leaves by itself once it can: the submit shows its spinner, the form can still be left. */
  isWaiting?: boolean;
  /** Defaults to « Save ». */
  submitLabel?: string;
  submitDisabled?: boolean;
  submitTestId?: string;
  /** The submission's refusal, shown under the fields. */
  error?: string | null;
  /** Left of Cancel, for an action that belongs to the form (a connection test). */
  secondaryActions?: ReactNode;
  /** The form attributes a caller needs; a `className` replaces the default `flex flex-col gap-4`. */
  formProps?: Pick<ComponentProps<"form">, "noValidate" | "onChange" | "className"> & {
    "data-testid"?: string;
  };
  children: ReactNode;
}

interface FormModalProps extends Omit<FormBodyProps, "onCancel"> {
  /** The dismiss button, Escape and the close button. */
  onClose: () => void;
  title: string;
  /** What the dialog does, read by assistive technology after the title. */
  description?: string;
  /** The space of the form's act, as on `Modal`. */
  inSpace?: boolean | string;
  /** The dialog's own classes. */
  className?: string;
}

/**
 * A form and its footer without a frame, for a host that owns the `Modal` (a multi-step flow).
 * The frame must refuse to close while `isPending`: this body cannot, it only disables Cancel.
 */
export function FormBody({
  onCancel,
  dismissLabel = "cancel",
  onSubmit,
  isPending = false,
  isWaiting = false,
  submitLabel,
  submitDisabled = false,
  submitTestId,
  error,
  secondaryActions,
  formProps,
  children,
}: FormBodyProps) {
  const { t } = useTranslation("common");
  const formId = useId();

  /** Cmd or Ctrl with Enter submits from any field: Enter alone is a new line in a textarea. */
  const submitOnKey = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.defaultPrevented)
      return;
    // The key that confirms an IME composition is the IME's (Safari: 229).
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    // React also brings up the keys of a dialog opened from a field.
    if (!event.currentTarget.contains(event.target as Node)) return;
    event.preventDefault();
    if (!isPending && !submitDisabled) event.currentTarget.requestSubmit();
  };

  return (
    <>
      <form
        className="flex flex-col gap-4"
        {...formProps}
        id={formId}
        onSubmit={onSubmit}
        onKeyDown={submitOnKey}
      >
        {children}
        <FieldError>{error}</FieldError>
      </form>
      <DialogFooter>
        {secondaryActions}
        <DismissButton label={dismissLabel} onClick={onCancel} disabled={isPending} />
        <PendingButton
          type="submit"
          form={formId}
          data-testid={submitTestId}
          pending={isPending || isWaiting}
          disabled={submitDisabled}
        >
          {submitLabel ?? t("btn.save")}
        </PendingButton>
      </DialogFooter>
    </>
  );
}

/**
 * A modal around one form: the footer's Cancel and submit are wired to it, so a caller supplies
 * the fields and the submit handler. Mount it while open: closing abandons what was typed.
 */
export function FormModal({
  title,
  description,
  inSpace,
  className,
  onClose,
  ...body
}: FormModalProps) {
  return (
    <Modal
      onClose={onClose}
      preventClose={body.isPending}
      title={title}
      description={description}
      inSpace={inSpace}
      className={className}
    >
      <FormBody {...body} onCancel={onClose} />
    </Modal>
  );
}
