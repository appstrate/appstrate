// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { FieldError } from "@appstrate/ui/components/field";
import { Input } from "@appstrate/ui/components/input";
import { Textarea } from "@appstrate/ui/components/textarea";
import { PendingButton } from "@/components/app-ui/pending-button";
import { FormItem } from "../app-ui/form-item";
import { Modal } from "../modal";
import { ApiError } from "../../api/errors";
import { errorMessage, toastError } from "../../lib/mutation-error";
import {
  scopeSetCreateBody,
  scopeSetUpdateBody,
  type ScopeSetDraft,
} from "../../lib/scope-set-body";
import { splitPackageRef } from "../../lib/package-paths";
import {
  useCreateScopeSet,
  useUpdateScopeSet,
  type IntegrationScopeSet,
} from "../../hooks/use-scope-sets";
import {
  selectionFromScopes,
  tickedScopes,
  toolOptions,
  type ScopeTarget,
  type ToolOption,
} from "./connect-scope-choice";
import { ScopeComposer } from "./scope-composer";

export const SCOPE_SET_NAME_MAX = 80;
export const SCOPE_SET_DESCRIPTION_MAX = 300;

/**
 * Creates a permission set (no `set`) or edits one: its name, its description and the scopes
 * composed with the connect dialog's own panes. Mounted while open, so it reopens on the stored
 * values.
 */
export function ScopeSetEditorModal({
  target,
  set,
  onClose,
}: {
  target: ScopeTarget;
  set?: IntegrationScopeSet;
  onClose: () => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const create = useCreateScopeSet();
  const update = useUpdateScopeSet();
  const mutation = set ? update : create;
  const formId = `scope-set-editor-${target.authKey}`;
  const options = toolOptions(target);
  const { choice } = target;

  const submit = (draft: ScopeSetDraft) => {
    const settle = {
      onSuccess: onClose,
      // A taken name is shown on its field; any other refusal is a toast.
      onError: (err: unknown) => {
        if (!isNameTaken(err)) toastError(err);
      },
    };
    const path = { ...splitPackageRef(target.packageId), authKey: target.authKey };
    if (set) {
      update.mutate(
        {
          params: { path: { ...splitPackageRef(target.packageId), scopeSetId: set.id } },
          body: scopeSetUpdateBody(choice, draft),
        },
        settle,
      );
    } else {
      create.mutate({ params: { path }, body: scopeSetCreateBody(choice, draft) }, settle);
    }
  };

  return (
    <Modal
      className={options.length > 0 ? "sm:max-w-3xl" : undefined}
      onClose={onClose}
      preventClose={mutation.isPending}
      title={t(set ? "integration.scopeSets.editTitle" : "integration.scopeSets.createTitle")}
      actions={
        <>
          <Button variant="outline" type="button" onClick={onClose} disabled={mutation.isPending}>
            {t("common:btn.cancel")}
          </Button>
          <PendingButton
            type="submit"
            form={formId}
            pending={mutation.isPending}
            data-testid={`${formId}-submit`}
          >
            {t(set ? "common:btn.save" : "common:btn.create")}
          </PendingButton>
        </>
      }
    >
      <ScopeSetForm
        formId={formId}
        target={target}
        options={options}
        set={set}
        nameError={isNameTaken(mutation.error) ? errorMessage(mutation.error) : undefined}
        onSubmit={submit}
      />
    </Modal>
  );
}

const isNameTaken = (err: unknown) =>
  err instanceof ApiError && err.code === "scope_set_name_taken";

/** The form of the editor: the modal owns the chrome and the request. */
export function ScopeSetForm({
  formId,
  target,
  options,
  set,
  nameError,
  onSubmit,
}: {
  formId: string;
  target: ScopeTarget;
  options: ToolOption[];
  set?: IntegrationScopeSet;
  /** The server's refusal of the name last submitted. */
  nameError?: string;
  onSubmit: (draft: ScopeSetDraft) => void;
}) {
  const { t } = useTranslation("settings");
  const [name, setName] = useState(set?.name ?? "");
  const [description, setDescription] = useState(set?.description ?? "");
  const [selection, setSelection] = useState(() =>
    selectionFromScopes(target.choice, set?.scopes ?? []),
  );
  // The name the server last refused is not shown once the name is edited.
  const [submitted, setSubmitted] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const ticked = tickedScopes(selection);

  return (
    <form
      id={formId}
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        setAttempted(true);
        if (ticked.length === 0) return;
        setSubmitted(name.trim());
        onSubmit({ name, description, ticked });
      }}
    >
      <FormItem
        id={`${formId}-name`}
        label={t("integration.scopeSets.name")}
        error={nameError && submitted === name.trim() ? nameError : undefined}
      >
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={SCOPE_SET_NAME_MAX}
          required
          data-testid={`${formId}-name`}
        />
      </FormItem>
      <FormItem id={`${formId}-description`} label={t("integration.scopeSets.description")}>
        <Textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={SCOPE_SET_DESCRIPTION_MAX}
          rows={2}
          data-testid={`${formId}-description`}
        />
      </FormItem>
      <ScopeComposer
        mode="scopeSet"
        formId={formId}
        target={target}
        options={options}
        selection={selection}
        onSelectionChange={setSelection}
      />
      <FieldError data-testid={`${formId}-no-scope`}>
        {attempted && ticked.length === 0 ? t("integration.scopeSets.noScope") : null}
      </FieldError>
    </form>
  );
}
