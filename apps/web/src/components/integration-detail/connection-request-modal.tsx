// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FieldError } from "@appstrate/ui/components/field";
import { Label } from "@appstrate/ui/components/label";
import { Textarea } from "@appstrate/ui/components/textarea";
import { OptionSelect } from "../app-ui/option-select";
import { FormItem } from "../app-ui/form-item";
import { FormModal } from "../form-modal";
import { TextSkeleton } from "../loading-skeletons";
import { scopeLabels } from "../integration-connect/scope-labels";
import {
  useConnectionRequestRecipients,
  useCreateConnectionRequest,
  type ConnectionRequestCandidate,
} from "../../hooks/use-connection-requests";
import type { IntegrationManifestView } from "../../hooks/use-integrations";
import type { IntegrationScopeSet } from "../../hooks/use-scope-sets";
import {
  CONNECTION_REQUEST_MESSAGE_MAX,
  connectionRequestBody,
  type ConnectionRequestDraft,
} from "../../lib/connection-request-body";
import { recipientRefusal } from "../../lib/connection-request-refusal";
import { errorMessage, toastError } from "../../lib/mutation-error";
import { isQueryInFlight } from "../../lib/query-state";
import { RecipientCheckboxList } from "./recipient-checkbox-list";

/** An auth offering permission sets to ask for. */
export interface RequestAuthOption {
  authKey: string;
  label: string;
  sets: readonly IntegrationScopeSet[];
}

/** What the request form holds. */
interface RequestValues {
  authKey: string;
  scopeSetId: string;
  recipientIds: string[];
  message: string;
}

/** The recipients' read, as the form shows it. */
interface RecipientsList {
  candidates: readonly ConnectionRequestCandidate[] | undefined;
  isLoading: boolean;
  error: unknown;
}

/** An auth with a single set leaves nothing to choose: that set's id, else none. */
function onlySetId(auths: readonly RequestAuthOption[], authKey: string): string {
  const offered = auths.find((auth) => auth.authKey === authKey)?.sets ?? [];
  return offered.length === 1 ? offered[0]!.id : "";
}

/**
 * Asks members of the space to connect an integration with one of its permission sets. Mounted
 * while open, so it reopens empty.
 */
export function ConnectionRequestModal({
  packageId,
  manifest,
  auths,
  onClose,
}: {
  packageId: string;
  manifest: IntegrationManifestView;
  /** The auths that have a set to ask for, never empty. */
  auths: readonly RequestAuthOption[];
  onClose: () => void;
}) {
  const { t } = useTranslation("settings");
  const create = useCreateConnectionRequest();
  const recipients = useConnectionRequestRecipients();
  const [values, setValues] = useState<RequestValues>(() => {
    const authKey = auths[0]?.authKey ?? "";
    return { authKey, scopeSetId: onlySetId(auths, authKey), recipientIds: [], message: "" };
  });
  const [attempted, setAttempted] = useState(false);
  const formId = `connection-request-${packageId}`;
  const chosen = auths
    .find((auth) => auth.authKey === values.authKey)
    ?.sets.find((set) => set.id === values.scopeSetId);

  return (
    <FormModal
      title={t("integration.connectionRequests.createTitle")}
      submitLabel={t("integration.connectionRequests.send")}
      submitTestId={`${formId}-submit`}
      isPending={create.isPending}
      onClose={onClose}
      onSubmit={(e) => {
        e.preventDefault();
        setAttempted(true);
        if (!chosen || values.recipientIds.length === 0) return;
        const draft: ConnectionRequestDraft = {
          packageId,
          authKey: values.authKey,
          scopeSetId: chosen.id,
          recipientIds: values.recipientIds,
          message: values.message,
        };
        create.mutate(
          { body: connectionRequestBody(draft) },
          {
            onSuccess: onClose,
            // A refused recipient is shown under the recipients; any other refusal is a toast.
            onError: (err: unknown) => {
              if (!recipientRefusal(err)) toastError(err);
            },
          },
        );
      }}
    >
      <ConnectionRequestFields
        formId={formId}
        manifest={manifest}
        auths={auths}
        values={values}
        attempted={attempted}
        recipients={{
          candidates: recipients.data,
          isLoading: isQueryInFlight(recipients),
          error: recipients.error,
        }}
        // The refusal belongs to the recipients last sent: it goes once they change.
        recipientError={recipientRefusal(create.error)}
        onChange={(patch) => setValues((prev) => ({ ...prev, ...patch }))}
        onRecipientsChange={(recipientIds) => {
          create.reset();
          setValues((prev) => ({ ...prev, recipientIds }));
        }}
        onAuthChange={(authKey) =>
          setValues((prev) => ({ ...prev, authKey, scopeSetId: onlySetId(auths, authKey) }))
        }
      />
    </FormModal>
  );
}

/** The fields of the request: the modal owns the form, the values and the request. */
export function ConnectionRequestFields({
  formId,
  manifest,
  auths,
  values,
  attempted,
  recipients,
  recipientError,
  onChange,
  onRecipientsChange,
  onAuthChange,
}: {
  formId: string;
  manifest: IntegrationManifestView;
  auths: readonly RequestAuthOption[];
  values: RequestValues;
  /** The submission was tried: what it lacks is blamed. */
  attempted: boolean;
  recipients: RecipientsList;
  /** The server's refusal of the recipients last submitted. */
  recipientError?: string;
  onChange: (patch: Partial<Pick<RequestValues, "scopeSetId" | "message">>) => void;
  onRecipientsChange: (recipientIds: string[]) => void;
  onAuthChange: (authKey: string) => void;
}) {
  const { t } = useTranslation("settings");
  const sets = auths.find((auth) => auth.authKey === values.authKey)?.sets ?? [];
  const chosen = sets.find((set) => set.id === values.scopeSetId);
  const recipientsLabelId = `${formId}-recipients-label`;
  const recipientsError =
    recipientError ??
    (attempted && values.recipientIds.length === 0
      ? t("integration.connectionRequests.noRecipients")
      : undefined);

  return (
    <>
      {auths.length > 1 && (
        <FormItem id={`${formId}-auth`} label={t("integration.connectionRequests.auth")}>
          <OptionSelect
            value={values.authKey}
            onValueChange={onAuthChange}
            options={auths.map((auth) => ({ value: auth.authKey, label: auth.label }))}
          />
        </FormItem>
      )}
      <FormItem
        id={`${formId}-set`}
        label={t("integration.connectionRequests.set")}
        hint={chosen && scopeLabels(manifest, values.authKey, chosen.scopes).join(", ")}
        error={attempted && !chosen ? t("integration.connectionRequests.noSet") : undefined}
      >
        <OptionSelect
          value={values.scopeSetId || undefined}
          onValueChange={(scopeSetId) => onChange({ scopeSetId })}
          placeholder={t("integration.connectionRequests.setPlaceholder")}
          options={sets.map((set) => ({ value: set.id, label: set.name }))}
        />
      </FormItem>
      <div className="flex flex-col gap-2" data-testid={`${formId}-recipients`}>
        <Label id={recipientsLabelId}>{t("integration.connectionRequests.recipients")}</Label>
        {recipients.isLoading ? (
          <TextSkeleton lines={3} />
        ) : recipients.error ? (
          <p className="text-destructive text-xs" data-testid={`${formId}-recipients-load-error`}>
            {errorMessage(recipients.error)}
          </p>
        ) : !recipients.candidates || recipients.candidates.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            {t("integration.connectionRequests.noMembers")}
          </p>
        ) : (
          <RecipientCheckboxList
            idPrefix={`${formId}-recipient`}
            members={recipients.candidates}
            value={values.recipientIds}
            onChange={onRecipientsChange}
            aria-labelledby={recipientsLabelId}
          />
        )}
        <FieldError data-testid={`${formId}-recipients-error`}>{recipientsError}</FieldError>
      </div>
      <FormItem id={`${formId}-message`} label={t("integration.connectionRequests.message")}>
        <Textarea
          value={values.message}
          onChange={(e) => onChange({ message: e.target.value })}
          maxLength={CONNECTION_REQUEST_MESSAGE_MAX}
          rows={3}
          data-testid={`${formId}-message`}
        />
      </FormItem>
    </>
  );
}
