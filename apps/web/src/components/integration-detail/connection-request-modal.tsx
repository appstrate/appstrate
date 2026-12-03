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
} from "../../hooks/use-connection-requests";
import type { IntegrationManifestView } from "../../hooks/use-integrations";
import type { IntegrationScopeSet } from "../../hooks/use-scope-sets";
import {
  CONNECTION_REQUEST_MESSAGE_MAX,
  connectionRequestBody,
  recipientRefusal,
  type ConnectionRequestValues,
} from "../../lib/connection-request-body";
import { errorMessage } from "../../lib/mutation-error";
import { isQueryInFlight } from "../../lib/query-state";
import { RecipientCheckboxList } from "./recipient-checkbox-list";

/** An auth offering permission sets to ask for. */
export interface RequestAuthOption {
  authKey: string;
  label: string;
  sets: readonly IntegrationScopeSet[];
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
  const [values, setValues] = useState<ConnectionRequestValues>(() => {
    const authKey = auths[0]?.authKey ?? "";
    return { authKey, scopeSetId: onlySetId(auths, authKey), recipientIds: [], message: "" };
  });
  const [attempted, setAttempted] = useState(false);
  const formId = `connection-request-${packageId}`;
  const sets = auths.find((auth) => auth.authKey === values.authKey)?.sets ?? [];
  const chosen = sets.find((set) => set.id === values.scopeSetId);
  // A refused recipient is shown under the recipients; any other refusal under the fields.
  const recipientError = recipientRefusal(create.error);

  return (
    <FormModal
      title={t("integration.connectionRequests.new")}
      submitLabel={t("integration.connectionRequests.send")}
      submitTestId={`${formId}-submit`}
      isPending={create.isPending}
      error={create.error && !recipientError ? errorMessage(create.error) : null}
      onClose={onClose}
      onSubmit={(e) => {
        e.preventDefault();
        setAttempted(true);
        if (!chosen || values.recipientIds.length === 0) return;
        create.mutate({ body: connectionRequestBody(packageId, values) }, { onSuccess: onClose });
      }}
    >
      <ConnectionRequestFields
        formId={formId}
        manifest={manifest}
        auths={auths}
        sets={sets}
        chosen={chosen}
        values={values}
        attempted={attempted}
        // The refusal belongs to the recipients last sent: it goes once they change.
        recipientError={recipientError}
        onChange={(patch) => {
          if (patch.recipientIds) create.reset();
          setValues((prev) => ({ ...prev, ...patch }));
        }}
      />
    </FormModal>
  );
}

/** The fields of the request: the modal owns the form, the values and the request. */
export function ConnectionRequestFields({
  formId,
  manifest,
  auths,
  sets,
  chosen,
  values,
  attempted,
  recipientError,
  onChange,
}: {
  formId: string;
  manifest: IntegrationManifestView;
  auths: readonly RequestAuthOption[];
  /** The sets of the chosen auth, and the one chosen among them. */
  sets: readonly IntegrationScopeSet[];
  chosen: IntegrationScopeSet | undefined;
  values: ConnectionRequestValues;
  /** The submission was tried: what it lacks is blamed. */
  attempted: boolean;
  /** The server's refusal of the recipients last submitted. */
  recipientError?: string;
  onChange: (patch: Partial<ConnectionRequestValues>) => void;
}) {
  const { t } = useTranslation("settings");
  const recipients = useConnectionRequestRecipients();
  const recipientsLabelId = `${formId}-recipients-label`;
  const recipientsErrorId = `${formId}-recipients-error`;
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
            onValueChange={(authKey) =>
              onChange({ authKey, scopeSetId: onlySetId(auths, authKey) })
            }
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
        {isQueryInFlight(recipients) ? (
          <TextSkeleton lines={3} />
        ) : recipients.error ? (
          <p className="text-destructive text-xs" data-testid={`${formId}-recipients-load-error`}>
            {errorMessage(recipients.error)}
          </p>
        ) : !recipients.data || recipients.data.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            {t("integration.connectionRequests.noMembers")}
          </p>
        ) : (
          <RecipientCheckboxList
            idPrefix={`${formId}-recipient`}
            members={recipients.data}
            value={values.recipientIds}
            onChange={(recipientIds) => onChange({ recipientIds })}
            aria-labelledby={recipientsLabelId}
            aria-describedby={recipientsError ? recipientsErrorId : undefined}
          />
        )}
        <FieldError id={recipientsErrorId} data-testid={recipientsErrorId}>
          {recipientsError}
        </FieldError>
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
