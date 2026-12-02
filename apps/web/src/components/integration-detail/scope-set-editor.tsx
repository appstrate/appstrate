// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@appstrate/ui/components/input";
import { Textarea } from "@appstrate/ui/components/textarea";
import { FormItem } from "../app-ui/form-item";
import { FormModal } from "../form-modal";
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
  type ScopeSelection,
  type ScopeTarget,
  type ToolOption,
} from "./connect-scope-choice";
import { ScopeComposer } from "./scope-composer";

const SCOPE_SET_NAME_MAX = 80;
const SCOPE_SET_DESCRIPTION_MAX = 300;

const isNameTaken = (err: unknown) =>
  err instanceof ApiError && err.code === "scope_set_name_taken";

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
  const [name, setName] = useState(set?.name ?? "");
  const [description, setDescription] = useState(set?.description ?? "");
  const [selection, setSelection] = useState(() =>
    selectionFromScopes(target.choice, set?.scopes ?? []),
  );
  const [attempted, setAttempted] = useState(false);
  const ticked = tickedScopes(selection);

  const submit = () => {
    const draft: ScopeSetDraft = { name, description, ticked };
    const settle = {
      onSuccess: onClose,
      // A taken name is shown on its field; any other refusal is a toast.
      onError: (err: unknown) => {
        if (!isNameTaken(err)) toastError(err);
      },
    };
    const path = splitPackageRef(target.packageId);
    if (set) {
      update.mutate(
        {
          params: { path: { ...path, scopeSetId: set.id } },
          body: scopeSetUpdateBody(target.choice, draft),
        },
        settle,
      );
    } else {
      create.mutate(
        {
          params: { path: { ...path, authKey: target.authKey } },
          body: scopeSetCreateBody(target.choice, draft),
        },
        settle,
      );
    }
  };

  return (
    <FormModal
      className={options.length > 0 ? "sm:max-w-3xl" : undefined}
      title={t(set ? "integration.scopeSets.editTitle" : "integration.scopeSets.createTitle")}
      submitLabel={t(set ? "common:btn.save" : "common:btn.create")}
      submitTestId={`${formId}-submit`}
      isPending={mutation.isPending}
      error={attempted && ticked.length === 0 ? t("integration.scopeSets.noScope") : null}
      onClose={onClose}
      onSubmit={(e) => {
        e.preventDefault();
        setAttempted(true);
        if (ticked.length > 0) submit();
      }}
    >
      <ScopeSetFields
        formId={formId}
        target={target}
        options={options}
        name={name}
        description={description}
        selection={selection}
        // A taken name is blamed until it is edited.
        nameError={isNameTaken(mutation.error) ? errorMessage(mutation.error) : undefined}
        onNameChange={(next) => {
          mutation.reset();
          setName(next);
        }}
        onDescriptionChange={setDescription}
        onSelectionChange={setSelection}
      />
      {set && (
        <p className="text-muted-foreground text-xs" data-testid={`${formId}-requests-note`}>
          {t("integration.scopeSets.editor.requestsNote")}
        </p>
      )}
    </FormModal>
  );
}

/** The fields of the editor: the modal owns the form, the draft and the request. */
export function ScopeSetFields({
  formId,
  target,
  options,
  name,
  description,
  selection,
  nameError,
  onNameChange,
  onDescriptionChange,
  onSelectionChange,
}: {
  formId: string;
  target: ScopeTarget;
  options: ToolOption[];
  name: string;
  description: string;
  selection: ScopeSelection;
  /** The server's refusal of the name. */
  nameError?: string;
  onNameChange: (name: string) => void;
  onDescriptionChange: (description: string) => void;
  onSelectionChange: (update: (prev: ScopeSelection) => ScopeSelection) => void;
}) {
  const { t } = useTranslation("settings");
  return (
    <>
      <FormItem id={`${formId}-name`} label={t("integration.scopeSets.name")} error={nameError}>
        <Input
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          maxLength={SCOPE_SET_NAME_MAX}
          required
          data-testid={`${formId}-name`}
        />
      </FormItem>
      <FormItem id={`${formId}-description`} label={t("integration.scopeSets.description")}>
        <Textarea
          value={description}
          onChange={(e) => onDescriptionChange(e.target.value)}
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
        onSelectionChange={onSelectionChange}
      />
    </>
  );
}
