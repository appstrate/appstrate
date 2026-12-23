// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { PendingButton } from "@/components/app-ui/pending-button";
import { Modal } from "../modal";
import { TextSkeleton } from "../loading-skeletons";
import { useHostedConnectPopup } from "../integration-connect/use-hosted-connect-popup";
import { useUrlModal } from "../../hooks/use-url-modal";
import {
  useDeclineConnectionRequest,
  useReceivedConnectionRequests,
} from "../../hooks/use-connection-requests";
import { useScopeSets } from "../../hooks/use-scope-sets";
import {
  CONNECT_SCOPES_COMPANIONS,
  CONNECT_SCOPES_PARAM,
  CONNECTION_REQUEST_PARAM,
} from "../../lib/connect-request-params";
import { isQueryInFlight } from "../../lib/query-state";
import {
  connectPopupInput,
  initialSelection,
  initialSelectionForRequest,
  tickedScopes,
  toolOptions,
  type ScopeSelection,
  type ScopeTarget,
  type ToolOption,
} from "./connect-scope-choice";
import { ConnectionRequestNotice } from "./connection-request-notice";
import { ScopeComposer } from "./scope-composer";
import { OAuthClientChoiceField } from "../integration-connect/oauth-client-choice-modal";
import {
  clientChoiceRef,
  selectedClientChoice,
  type ClientChoiceOptions,
} from "../../lib/integration-client-choice";

/**
 * The request named in the URL when it is still waiting for the caller on this integration auth,
 * with its permission set once both reads are settled: the dialog opens on it, never after.
 * `gone`: the list, read to its end, no longer holds it (answered elsewhere, or withdrawn).
 */
function useRequestedConnection({ packageId, authKey }: ScopeTarget) {
  const [params] = useSearchParams();
  const requestId = params.get(CONNECTION_REQUEST_PARAM);
  const received = useReceivedConnectionRequests();
  const sets = useScopeSets(packageId, authKey);
  const request = requestId
    ? received.data?.find(
        (r) =>
          r.id === requestId && r.integration_package_id === packageId && r.auth_key === authKey,
      )
    : undefined;
  const pending =
    requestId !== null &&
    (isQueryInFlight(received) || (request !== undefined && isQueryInFlight(sets)));
  const gone =
    requestId !== null &&
    received.isSuccess &&
    !received.isFetching &&
    !received.data.some((r) => r.id === requestId);
  return { pending, gone, request, set: sets.data?.find((s) => s.id === request?.scope_set.id) };
}

/**
 * The scopes "+ Ajouter" asks for on an auth with a `scope_catalog`, before the consent screen.
 * Its URL is `?connectScopes=<authKey>`; the caller opens it with the same parameter and
 * connects at once, with the defaults, on an auth that has nothing to choose.
 *
 * Two panes when the integration has tools that need scopes: what the connection must allow
 * (its tools, the space's agents) and, beside it, the scopes that will be requested, which the
 * person can still tick by hand. Without such a tool, the scopes alone, then the agents.
 *
 * `clientOptions`, when someone who manages the OAuth clients may pick one, adds the client field
 * above the scopes: one step, never a second dialog.
 */
export function ConnectScopesModal({
  clientOptions,
  ...target
}: ScopeTarget & { clientOptions: ClientChoiceOptions | null }) {
  const { t } = useTranslation(["settings", "agents", "common"]);
  const modal = useUrlModal(CONNECT_SCOPES_PARAM, CONNECT_SCOPES_COMPANIONS);
  const { openPopup } = useHostedConnectPopup();
  const [pickedClient, setPickedClient] = useState<string | null>(null);
  const { request, set, pending, gone } = useRequestedConnection(target);
  const decline = useDeclineConnectionRequest();
  const formId = `connect-scopes-${target.authKey}`;

  if (modal.value !== target.authKey) return null;
  const options = toolOptions(target);
  const selectedClient = clientOptions ? selectedClientChoice(clientOptions, pickedClient) : "";
  const close = () => {
    setPickedClient(null);
    modal.close();
  };

  return (
    <Modal
      className={options.length > 0 ? "sm:max-w-3xl" : undefined}
      onClose={close}
      preventClose={decline.isPending}
      title={t("integration.auth.scopeChoice.title")}
      actions={
        <>
          {request && (
            <PendingButton
              variant="outline"
              type="button"
              pending={decline.isPending}
              data-testid={`${formId}-decline`}
              onClick={() =>
                decline.mutate({ params: { path: { id: request.id } } }, { onSuccess: close })
              }
            >
              {t("integration.connectionRequests.decline")}
            </PendingButton>
          )}
          <Button variant="outline" type="button" onClick={close} disabled={decline.isPending}>
            {t("common:btn.cancel")}
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={pending || decline.isPending}
            data-testid={`${formId}-submit`}
          >
            {t("agents:detail.integrationConnect")}
          </Button>
        </>
      }
    >
      {pending ? (
        <TextSkeleton lines={4} />
      ) : (
        <>
          {request && <ConnectionRequestNotice request={request} className="mb-4" />}
          {gone && (
            <Alert size="sm" className="mb-4">
              <AlertDescription>{t("integration.connectionRequests.gone")}</AlertDescription>
            </Alert>
          )}
          {clientOptions && (
            <div className="mb-4">
              <OAuthClientChoiceField
                options={clientOptions}
                selected={selectedClient}
                onChange={setPickedClient}
              />
            </div>
          )}
          <ConnectScopesForm
            formId={formId}
            options={options}
            initial={request && initialSelectionForRequest(target, set)}
            onSubmit={(ticked) => {
              const clientRef =
                clientOptions && clientChoiceRef(selectedClient, clientOptions.defaultRef);
              close();
              // Called from a submit, so the popup opens inside the user gesture.
              void openPopup({
                ...connectPopupInput(target, ticked),
                ...(clientRef ? { clientRef } : {}),
              });
            }}
            {...target}
          />
        </>
      )}
    </Modal>
  );
}

export function ConnectScopesForm({
  formId,
  options,
  initial,
  onSubmit,
  ...target
}: ScopeTarget & {
  formId: string;
  /** `toolOptions(target)`, computed once by the caller. */
  options: ToolOption[];
  /** What the form opens on; the default connection when absent. */
  initial?: ScopeSelection;
  onSubmit: (ticked: string[]) => void;
}) {
  const [selection, setSelection] = useState(() => initial ?? initialSelection(target));

  return (
    <form
      id={formId}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(tickedScopes(selection));
      }}
    >
      <ScopeComposer
        mode="connect"
        formId={formId}
        target={target}
        options={options}
        selection={selection}
        onSelectionChange={setSelection}
      />
    </form>
  );
}
