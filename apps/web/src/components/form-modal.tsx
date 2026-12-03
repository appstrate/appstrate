// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "@/components/app-ui/pending-button";
import { useId, type ComponentProps, type FormEventHandler, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { DialogFooter } from "@appstrate/ui/components/dialog";
import { FieldError } from "@appstrate/ui/components/field";
import { Modal } from "./modal";

export interface FormBodyProps {
  onClose: () => void;
  onSubmit: FormEventHandler<HTMLFormElement>;
  /** The request is in flight: Cancel is disabled and the submit shows its spinner. */
  isPending?: boolean;
  /** Defaults to « Save ». */
  submitLabel?: string;
  submitDisabled?: boolean;
  submitTestId?: string;
  /** The submission's refusal, shown under the fields. */
  error?: string | null;
  /** Left of Cancel, for an action that belongs to the form (a connection test). */
  secondaryActions?: ReactNode;
  /** The form attributes a caller needs; a `className` replaces the default `flex flex-col gap-4`. */
  formProps?: Pick<ComponentProps<"form">, "noValidate" | "onChange" | "className">;
  children: ReactNode;
}

interface FormModalProps extends FormBodyProps {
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
  onClose,
  onSubmit,
  isPending = false,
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

  return (
    <>
      <form className="flex flex-col gap-4" {...formProps} id={formId} onSubmit={onSubmit}>
        {children}
        <FieldError>{error}</FieldError>
      </form>
      <DialogFooter>
        {secondaryActions}
        <Button type="button" variant="outline" onClick={onClose} disabled={isPending}>
          {t("btn.cancel")}
        </Button>
        <PendingButton
          type="submit"
          form={formId}
          data-testid={submitTestId}
          pending={isPending}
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
export function FormModal({ title, description, inSpace, className, ...body }: FormModalProps) {
  return (
    <Modal
      onClose={body.onClose}
      preventClose={body.isPending}
      title={title}
      description={description}
      inSpace={inSpace}
      className={className}
    >
      <FormBody {...body} />
    </Modal>
  );
}
