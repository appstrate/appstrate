// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { Modal } from "../modal";
import { useHostedConnectPopup } from "../integration-connect/use-hosted-connect-popup";
import { useUrlModal } from "../../hooks/use-url-modal";
import {
  connectPopupInput,
  initialSelection,
  tickedScopes,
  toolOptions,
  type ScopeTarget,
  type ToolOption,
} from "./connect-scope-choice";
import { ScopeComposer } from "./scope-composer";

/** The modal parameter of {@link ConnectScopesModal}: its value is the auth key. */
export const CONNECT_SCOPES_PARAM = "connectScopes";

/**
 * The scopes "+ Ajouter" asks for on an auth with a `scope_catalog`, before the consent screen.
 * Its URL is `?connectScopes=<authKey>`; the caller opens it with the same parameter and
 * connects at once, with the defaults, on an auth that has nothing to choose.
 *
 * Two panes when the integration has tools that need scopes: what the connection must allow
 * (its tools, the space's agents) and, beside it, the scopes that will be requested, which the
 * person can still tick by hand. Without such a tool, the scopes alone, then the agents.
 */
export function ConnectScopesModal({
  forceAccountSelect,
  ...target
}: ScopeTarget & { forceAccountSelect: boolean }) {
  const { t } = useTranslation(["settings", "agents", "common"]);
  const modal = useUrlModal(CONNECT_SCOPES_PARAM);
  const { openPopup } = useHostedConnectPopup();
  const formId = `connect-scopes-${target.authKey}`;

  if (modal.value !== target.authKey) return null;
  const options = toolOptions(target);

  return (
    <Modal
      className={options.length > 0 ? "sm:max-w-3xl" : undefined}
      onClose={modal.close}
      title={t("integration.auth.scopeChoice.title")}
      actions={
        <>
          <Button variant="outline" type="button" onClick={modal.close}>
            {t("common:btn.cancel")}
          </Button>
          <Button type="submit" form={formId} data-testid={`${formId}-submit`}>
            {t("agents:detail.integrationConnect")}
          </Button>
        </>
      }
    >
      <ConnectScopesForm
        formId={formId}
        options={options}
        onSubmit={(ticked) => {
          modal.close();
          // Called from a submit, so the popup opens inside the user gesture.
          void openPopup(connectPopupInput(target, ticked, forceAccountSelect));
        }}
        {...target}
      />
    </Modal>
  );
}

export function ConnectScopesForm({
  formId,
  options,
  onSubmit,
  ...target
}: ScopeTarget & {
  formId: string;
  /** `toolOptions(target)`, computed once by the caller. */
  options: ToolOption[];
  onSubmit: (ticked: string[]) => void;
}) {
  const [selection, setSelection] = useState(() => initialSelection(target));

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
