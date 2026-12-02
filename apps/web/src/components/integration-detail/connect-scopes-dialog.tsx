// SPDX-License-Identifier: Apache-2.0

import { defaultConnectionScopes } from "@appstrate/core/integration";
import { toggleValue } from "../../lib/toggle-value";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import { Modal } from "../modal";
import { useHostedConnectPopup } from "../integration-connect/use-hosted-connect-popup";
import { useUrlModal } from "../../hooks/use-url-modal";
import { connectPopupInput, type ScopeTarget } from "./connect-scope-choice";
import { AgentQuickFill } from "./agent-quick-fill";

/** The modal parameter of {@link ConnectScopesModal}: its value is the auth key. */
export const CONNECT_SCOPES_PARAM = "connectScopes";

/**
 * The scopes "+ Ajouter" asks for on an auth with a `scope_catalog`, before the consent screen.
 * Its URL is `?connectScopes=<authKey>`; the caller opens it with the same parameter and
 * connects at once, with the defaults, on an auth that has nothing to choose.
 *
 * One checklist in up to three groups: the always-requested scopes (locked), those the
 * integration's default tools require (pre-ticked), and the rest of the catalog.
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

  return (
    <Modal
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
  onSubmit,
  ...target
}: ScopeTarget & { formId: string; onSubmit: (ticked: string[]) => void }) {
  const { t } = useTranslation("settings");
  const { choice } = target;
  const defaults = defaultConnectionScopes(target.manifest, target.authKey);
  const forDefaultTools = choice.selectable.filter((entry) => defaults.includes(entry.value));
  const others = choice.selectable.filter((entry) => !defaults.includes(entry.value));
  // Starts on the integration's default connection: the scopes its default tools require.
  const [ticked, setTicked] = useState<string[]>(() => forDefaultTools.map((entry) => entry.value));
  // The agents whose quick-fill asked for each scope, shown beside it until it is toggled by hand.
  const [agentsOf, setAgentsOf] = useState<Record<string, string[]>>({});
  const catalog = target.manifest.auths?.[target.authKey]?.scope_catalog ?? [];
  const grouped = choice.baseline.length > 0 || forDefaultTools.length > 0;

  const option = (entry: (typeof choice.selectable)[number]) => {
    const id = `${formId}-${entry.value}`;
    const agents = agentsOf[entry.value];
    return (
      <CheckboxField
        key={entry.value}
        id={id}
        label={<span title={entry.value}>{entry.label}</span>}
        description={
          agents ? (
            <>
              {entry.description && `${entry.description} · `}
              {t("integration.auth.scopeChoice.forAgents", { agents: agents.join(", ") })}
            </>
          ) : (
            entry.description
          )
        }
        checked={ticked.includes(entry.value)}
        onCheckedChange={() => {
          setTicked((prev) => toggleValue(prev, entry.value));
          // A manual change ends the agents' claim on the scope.
          setAgentsOf(({ [entry.value]: _, ...rest }) => rest);
        }}
        data-testid={id}
      />
    );
  };

  return (
    <form
      id={formId}
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(ticked);
      }}
    >
      <p className="text-muted-foreground text-xs">{t("integration.auth.scopeChoice.help")}</p>
      {choice.baseline.length > 0 && (
        <ScopeGroup
          legend={t("integration.auth.scopeChoice.groupAlways")}
          data-testid={`${formId}-baseline`}
        >
          {choice.baseline.map((scope) => {
            const entry = catalog.find((e) => e.value === scope);
            return (
              <CheckboxField
                key={scope}
                id={`${formId}-${scope}`}
                label={<span title={scope}>{entry?.label ?? scope}</span>}
                description={entry?.description}
                checked
                disabled
              />
            );
          })}
        </ScopeGroup>
      )}
      {forDefaultTools.length > 0 && (
        <ScopeGroup legend={t("integration.auth.scopeChoice.groupDefaultTools")}>
          {forDefaultTools.map(option)}
        </ScopeGroup>
      )}
      {others.length > 0 && (
        <ScopeGroup
          legend={t(
            grouped
              ? "integration.auth.scopeChoice.groupOther"
              : "integration.auth.scopeChoice.groupAll",
          )}
        >
          {others.map(option)}
        </ScopeGroup>
      )}
      {choice.baseline.length === 0 && ticked.length === 0 && (
        <p className="text-muted-foreground text-xs" data-testid={`${formId}-nothing-requested`}>
          {t("integration.auth.scopeChoice.nothingRequested")}
        </p>
      )}
      <AgentQuickFill
        {...target}
        ticked={ticked}
        onAdd={(scopes, agent) => {
          setTicked((prev) => [...prev, ...scopes.filter((s) => !prev.includes(s))]);
          setAgentsOf((prev) => ({
            ...prev,
            ...Object.fromEntries(
              scopes.map((s) => [s, [...(prev[s] ?? []).filter((a) => a !== agent), agent]]),
            ),
          }));
        }}
      />
    </form>
  );
}

function ScopeGroup({
  legend,
  children,
  ...props
}: {
  legend: string;
  children: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" {...props}>
      <legend className="mb-2 text-xs font-medium">{legend}</legend>
      {children}
    </fieldset>
  );
}
