// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { FieldError } from "@appstrate/ui/components/field";
import { Label } from "@appstrate/ui/components/label";
import { Textarea } from "@appstrate/ui/components/textarea";
import { PendingButton } from "@/components/app-ui/pending-button";
import { OptionSelect } from "../app-ui/option-select";
import { FormItem } from "../app-ui/form-item";
import { TextSkeleton } from "../loading-skeletons";
import { Modal } from "../modal";
import { scopeLabels } from "../integration-connect/scope-labels";
import { ApiError } from "../../api/errors";
import { useCreateConnectionRequest } from "../../hooks/use-connection-requests";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import { usePermissions } from "../../hooks/use-permissions";
import { useRoles } from "../../hooks/use-roles";
import type { IntegrationManifestView } from "../../hooks/use-integrations";
import type { IntegrationScopeSet } from "../../hooks/use-scope-sets";
import { useSpaceMembers, type SpaceMemberObject } from "../../hooks/use-space-members";
import {
  CONNECTION_REQUEST_MESSAGE_MAX,
  connectionRequestBody,
  type ConnectionRequestDraft,
} from "../../lib/connection-request-body";
import { connectableMembers } from "../../lib/connection-request-recipients";
import { errorMessage, toastError } from "../../lib/mutation-error";
import { isQueryInFlight } from "../../lib/query-state";
import { RecipientCheckboxList } from "./recipient-checkbox-list";

/** An auth offering permission sets to ask for. */
export interface RequestAuthOption {
  authKey: string;
  label: string;
  sets: readonly IntegrationScopeSet[];
}

const isRecipientRefusal = (err: unknown) =>
  err instanceof ApiError && err.code === "recipient_cannot_connect";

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
  const { t } = useTranslation(["settings", "common"]);
  const { can } = usePermissions();
  const spaceId = useCurrentSpaceId();
  const create = useCreateConnectionRequest();
  const membersQuery = useSpaceMembers(spaceId ?? "", can("space-members:read"));
  const rolesQuery = useRoles(can("roles:read"));
  const members = connectableMembers(membersQuery.data ?? [], rolesQuery.data);
  const formId = `connection-request-${packageId}`;

  const submit = (draft: ConnectionRequestDraft) =>
    create.mutate(
      { body: connectionRequestBody(draft) },
      {
        onSuccess: onClose,
        // A refused recipient is shown under the recipients; any other refusal is a toast.
        onError: (err: unknown) => {
          if (!isRecipientRefusal(err)) toastError(err);
        },
      },
    );

  return (
    <Modal
      onClose={onClose}
      preventClose={create.isPending}
      title={t("integration.connectionRequests.createTitle")}
      actions={
        <>
          <Button variant="outline" type="button" onClick={onClose} disabled={create.isPending}>
            {t("common:btn.cancel")}
          </Button>
          <PendingButton
            type="submit"
            form={formId}
            pending={create.isPending}
            data-testid={`${formId}-submit`}
          >
            {t("integration.connectionRequests.send")}
          </PendingButton>
        </>
      }
    >
      <ConnectionRequestForm
        formId={formId}
        packageId={packageId}
        manifest={manifest}
        auths={auths}
        members={members}
        membersPending={isQueryInFlight(membersQuery) || isQueryInFlight(rolesQuery)}
        recipientError={isRecipientRefusal(create.error) ? errorMessage(create.error) : undefined}
        onSubmit={submit}
      />
    </Modal>
  );
}

/** The form of the request: the modal owns the chrome and the request. */
export function ConnectionRequestForm({
  formId,
  packageId,
  manifest,
  auths,
  members,
  membersPending,
  recipientError,
  onSubmit,
}: {
  formId: string;
  packageId: string;
  manifest: IntegrationManifestView;
  auths: readonly RequestAuthOption[];
  members: readonly SpaceMemberObject[];
  membersPending: boolean;
  /** The server's refusal of the recipients last submitted. */
  recipientError?: string;
  onSubmit: (draft: ConnectionRequestDraft) => void;
}) {
  const { t } = useTranslation("settings");
  const [authKey, setAuthKey] = useState(auths[0]?.authKey ?? "");
  // An auth with a single set leaves nothing to choose.
  const onlySet = (key: string) => {
    const offered = auths.find((auth) => auth.authKey === key)?.sets ?? [];
    return offered.length === 1 ? offered[0]!.id : "";
  };
  const [scopeSetId, setScopeSetId] = useState(() => onlySet(auths[0]?.authKey ?? ""));
  const [recipientIds, setRecipientIds] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  // The recipients the server last refused are not blamed once the list is edited.
  const [submitted, setSubmitted] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const sets = auths.find((auth) => auth.authKey === authKey)?.sets ?? [];
  const chosen = sets.find((set) => set.id === scopeSetId);
  const recipientsKey = recipientIds.join(",");
  const recipientsLabelId = `${formId}-recipients-label`;

  const missingSet = attempted && !chosen;
  const missingRecipients = attempted && recipientIds.length === 0;
  const refusal = recipientError && submitted === recipientsKey ? recipientError : undefined;
  const recipientsError =
    refusal ?? (missingRecipients ? t("integration.connectionRequests.noRecipients") : undefined);

  return (
    <form
      id={formId}
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        setAttempted(true);
        if (!chosen || recipientIds.length === 0) return;
        setSubmitted(recipientsKey);
        onSubmit({ packageId, authKey, scopeSetId: chosen.id, recipientIds, message });
      }}
    >
      {auths.length > 1 && (
        <FormItem id={`${formId}-auth`} label={t("integration.connectionRequests.auth")}>
          <OptionSelect
            value={authKey}
            onValueChange={(next) => {
              setAuthKey(next);
              setScopeSetId(onlySet(next));
            }}
            options={auths.map((auth) => ({ value: auth.authKey, label: auth.label }))}
          />
        </FormItem>
      )}
      <FormItem
        id={`${formId}-set`}
        label={t("integration.connectionRequests.set")}
        hint={chosen && scopeLabels(manifest, authKey, chosen.scopes).join(", ")}
        error={missingSet ? t("integration.connectionRequests.noSet") : undefined}
      >
        <OptionSelect
          value={scopeSetId || undefined}
          onValueChange={setScopeSetId}
          placeholder={t("integration.connectionRequests.setPlaceholder")}
          options={sets.map((set) => ({ value: set.id, label: set.name }))}
        />
      </FormItem>
      <div className="flex flex-col gap-2" data-testid={`${formId}-recipients`}>
        <Label id={recipientsLabelId}>{t("integration.connectionRequests.recipients")}</Label>
        {membersPending ? (
          <TextSkeleton lines={3} />
        ) : members.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            {t("integration.connectionRequests.noMembers")}
          </p>
        ) : (
          <RecipientCheckboxList
            idPrefix={`${formId}-recipient`}
            members={members}
            value={recipientIds}
            onChange={setRecipientIds}
            aria-labelledby={recipientsLabelId}
          />
        )}
        <FieldError data-testid={`${formId}-recipients-error`}>{recipientsError}</FieldError>
      </div>
      <FormItem id={`${formId}-message`} label={t("integration.connectionRequests.message")}>
        <Textarea
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          maxLength={CONNECTION_REQUEST_MESSAGE_MAX}
          rows={3}
          data-testid={`${formId}-message`}
        />
      </FormItem>
    </form>
  );
}
