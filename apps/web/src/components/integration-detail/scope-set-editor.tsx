// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@appstrate/ui/components/input";
import { Textarea } from "@appstrate/ui/components/textarea";
import { FormItem } from "../app-ui/form-item";
import { FormModal } from "../form-modal";
import { ApiError } from "../../api/errors";
import { errorMessage } from "../../lib/mutation-error";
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

type Texts = Pick<ScopeSetDraft, "name" | "description">;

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
  const [texts, setTexts] = useState<Texts>({
    name: set?.name ?? "",
    description: set?.description ?? "",
  });
  const [selection, setSelection] = useState(() =>
    selectionFromScopes(target.choice, set?.scopes ?? []),
  );
  const [attempted, setAttempted] = useState(false);
  const ticked = tickedScopes(selection);

  const submit = () => {
    const draft: ScopeSetDraft = { ...texts, ticked };
    const settle = { onSuccess: onClose };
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
      // A taken name is shown on its field; any other refusal under the fields.
      error={
        attempted && ticked.length === 0
          ? t("integration.scopeSets.noScope")
          : mutation.error && !isNameTaken(mutation.error)
            ? errorMessage(mutation.error)
            : null
      }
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
        draft={texts}
        selection={selection}
        // A taken name is blamed until it is edited.
        nameError={isNameTaken(mutation.error) ? errorMessage(mutation.error) : undefined}
        onChange={(patch) => {
          if (patch.name !== undefined) mutation.reset();
          setTexts((prev) => ({ ...prev, ...patch }));
        }}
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
  draft,
  selection,
  nameError,
  onChange,
  onSelectionChange,
}: {
  formId: string;
  target: ScopeTarget;
  options: ToolOption[];
  draft: Texts;
  selection: ScopeSelection;
  /** The server's refusal of the name. */
  nameError?: string;
  onChange: (patch: Partial<Texts>) => void;
  onSelectionChange: (update: (prev: ScopeSelection) => ScopeSelection) => void;
}) {
  const { t } = useTranslation("settings");
  return (
    <>
      <FormItem id={`${formId}-name`} label={t("integration.scopeSets.name")} error={nameError}>
        <Input
          value={draft.name}
          onChange={(e) => onChange({ name: e.target.value })}
          maxLength={SCOPE_SET_NAME_MAX}
          required
          data-testid={`${formId}-name`}
        />
      </FormItem>
      <FormItem id={`${formId}-description`} label={t("integration.scopeSets.description")}>
        <Textarea
          value={draft.description}
          onChange={(e) => onChange({ description: e.target.value })}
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
