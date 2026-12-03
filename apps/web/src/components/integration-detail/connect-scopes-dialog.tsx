// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import { Modal } from "../modal";
import { useHostedConnectPopup } from "../integration-connect/use-hosted-connect-popup";
import { useUrlModal } from "../../hooks/use-url-modal";
import { cn } from "@appstrate/ui/cn";
import {
  connectPopupInput,
  initialSelection,
  isToolIncluded,
  tickedScopes,
  toggleScope,
  toggleTool,
  toolOptions,
  type ScopeTarget,
  type ToolOption,
} from "./connect-scope-choice";
import { scopeLabels } from "../integration-connect/scope-labels";
import { ToolScopeGroups } from "./tool-scope-groups";
import { AgentScopeGroup } from "./agent-scope-group";
import { ScopeGroup } from "./scope-group";
import { OAuthClientChoiceField } from "../integration-connect/oauth-client-choice-modal";
import {
  clientChoiceRef,
  initialClientChoice,
  type ClientChoiceOptions,
} from "../../lib/integration-client-choice";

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
 *
 * `clientOptions`, when someone who manages the OAuth clients may pick one, adds the client field
 * above the scopes: one step, never a second dialog.
 */
export function ConnectScopesModal({
  forceAccountSelect,
  clientOptions,
  ...target
}: ScopeTarget & { forceAccountSelect: boolean; clientOptions: ClientChoiceOptions | null }) {
  const { t } = useTranslation(["settings", "agents", "common"]);
  const modal = useUrlModal(CONNECT_SCOPES_PARAM);
  const { openPopup } = useHostedConnectPopup();
  const [pickedClient, setPickedClient] = useState<string | null>(null);
  const formId = `connect-scopes-${target.authKey}`;

  if (modal.value !== target.authKey) return null;
  const options = toolOptions(target);
  const selectedClient = pickedClient ?? (clientOptions ? initialClientChoice(clientOptions) : "");
  const close = () => {
    setPickedClient(null);
    modal.close();
  };

  return (
    <Modal
      className={options.length > 0 ? "sm:max-w-3xl" : undefined}
      onClose={close}
      title={t("integration.auth.scopeChoice.title")}
      actions={
        <>
          <Button variant="outline" type="button" onClick={close}>
            {t("common:btn.cancel")}
          </Button>
          <Button type="submit" form={formId} data-testid={`${formId}-submit`}>
            {t("agents:detail.integrationConnect")}
          </Button>
        </>
      }
    >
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
        onSubmit={(ticked) => {
          const clientRef =
            clientOptions && clientChoiceRef(selectedClient, clientOptions.defaultRef);
          close();
          // Called from a submit, so the popup opens inside the user gesture.
          void openPopup({
            ...connectPopupInput(target, ticked, forceAccountSelect),
            ...(clientRef ? { clientRef } : {}),
          });
        }}
        {...target}
      />
    </Modal>
  );
}

export function ConnectScopesForm({
  formId,
  options: tools,
  onSubmit,
  ...target
}: ScopeTarget & {
  formId: string;
  /** `toolOptions(target)`, computed once by the caller. */
  options: ToolOption[];
  onSubmit: (ticked: string[]) => void;
}) {
  const { t } = useTranslation("settings");
  const { choice } = target;
  const [selection, setSelection] = useState(() => initialSelection(target));
  const ticked = tickedScopes(selection);
  const catalog = target.manifest.auths?.[target.authKey]?.scope_catalog ?? [];
  const included = tools.filter((tool) => isToolIncluded(selection, tool)).length;
  const twoPanes = tools.length > 0;
  const agents = <AgentScopeGroup {...target} selection={selection} onChange={setSelection} />;

  return (
    <form
      id={formId}
      className={cn(
        "flex flex-col gap-4",
        twoPanes && "sm:grid sm:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] sm:gap-x-6",
      )}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(ticked);
      }}
    >
      <p className="text-muted-foreground col-span-full text-xs">
        {t(
          twoPanes ? "integration.auth.scopeChoice.helpTools" : "integration.auth.scopeChoice.help",
        )}
      </p>
      {twoPanes && (
        <div className="flex min-w-0 flex-col gap-4">
          <ToolScopeGroups
            formId={formId}
            tools={tools}
            selection={selection}
            onToggle={(tool) => setSelection((prev) => toggleTool(prev, tool))}
            scopeLabels={(scopes) => scopeLabels(target.manifest, target.authKey, scopes)}
          />
          {agents}
        </div>
      )}
      <div
        className={cn(
          "flex min-w-0 flex-col gap-2",
          twoPanes && "bg-muted/40 self-start rounded-lg p-3 sm:sticky sm:top-0",
        )}
      >
        <ScopeGroup
          legend={t("integration.auth.scopeChoice.groupRequested")}
          data-testid={`${formId}-requested`}
        >
          {choice.baseline.map((scope) => {
            const entry = catalog.find((e) => e.value === scope);
            return (
              <CheckboxField
                key={scope}
                id={`${formId}-${scope}`}
                label={<span title={scope}>{entry?.label ?? scope}</span>}
                description={[entry?.description, t("integration.auth.scopeChoice.always")]
                  .filter(Boolean)
                  .join(" · ")}
                checked
                disabled
              />
            );
          })}
          {choice.selectable.map((entry) => {
            const id = `${formId}-${entry.value}`;
            const isTicked = ticked.includes(entry.value);
            const sources = selection.sources.filter(
              (source) => isTicked && source.scopes.includes(entry.value),
            );
            return (
              <CheckboxField
                key={entry.value}
                id={id}
                label={<span title={entry.value}>{entry.label}</span>}
                description={
                  [
                    entry.description,
                    sources.length > 0
                      ? t("integration.auth.scopeChoice.forSources", {
                          sources: sources.map((source) => source.label).join(", "),
                        })
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ") || undefined
                }
                checked={isTicked}
                onCheckedChange={() => setSelection((prev) => toggleScope(prev, entry.value))}
                data-testid={id}
              />
            );
          })}
        </ScopeGroup>
        {choice.baseline.length === 0 && ticked.length === 0 && (
          <p className="text-muted-foreground text-xs" data-testid={`${formId}-nothing-requested`}>
            {t("integration.auth.scopeChoice.nothingRequested")}
          </p>
        )}
        {included > 0 && (
          <p className="text-muted-foreground text-xs" data-testid={`${formId}-also-unlocks`}>
            {t("integration.auth.scopeChoice.alsoUnlocks", { count: included })}
          </p>
        )}
      </div>
      {twoPanes && (
        // On a phone the requested pane sits under the tools: this line keeps its count in view.
        <p
          className="bg-background text-muted-foreground sticky -bottom-6 border-t pt-2 pb-6 text-xs sm:hidden"
          data-testid={`${formId}-requested-count`}
        >
          {t("integration.auth.scopeChoice.requestedCount", {
            count: choice.baseline.length + ticked.length,
          })}
        </p>
      )}
      {!twoPanes && agents}
    </form>
  );
}
