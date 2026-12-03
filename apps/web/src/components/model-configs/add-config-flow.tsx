// SPDX-License-Identifier: Apache-2.0

/**
 * « Ajouter une configuration »: the service and who provides it, then a connection on that side,
 * then its models, in ONE modal whose body follows the step (`nextAddConfigStep`). Connecting
 * first lets a gateway's listing ask with the key just typed, instead of a second key field.
 * Closing (X, Escape, « Fermer ») always quits and keeps the configuration made at the first step;
 * only an explicit button advances, « Connecter plus tard » included (the configuration then stays
 * « À connecter »). The created configuration is
 * held here, not read back from the list, so the next step never waits on a refetch.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useProvidersRegistry } from "../../hooks/use-model-provider-credentials";
import { usePairingDismissConfirm } from "../../hooks/use-pairing-dismiss-confirm";
import { usePermissions } from "../../hooks/use-permissions";
import {
  nextAddConfigStep,
  type AddConfigEvent,
  type AddConfigStep,
} from "../../lib/add-config-steps";
import { connectChoices } from "../../lib/model-configs";
import { ConnectSteps } from "../credential-form-modal";
import { TextSkeleton } from "../loading-skeletons";
import { Modal } from "../modal";
import { ModelChoiceBody } from "../model-choice-dialog";
import { ErrorState } from "../page-states";
import { AddModelConfigBody } from "./model-config-dialogs";

export function AddConfigFlow({
  onClose,
  onFocus,
}: {
  onClose: () => void;
  /** The configuration the flow made: the host may open its row. */
  onFocus?: (configId: string) => void;
}) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const registryQuery = useProvidersRegistry();
  const [step, setStep] = useState<AddConfigStep>({ at: "service" });
  const [pending, setPending] = useState(false);
  const registry = registryQuery.data;

  const dispatch = (event: AddConfigEvent) => {
    const next = nextAddConfigStep(step, event);
    if (next) setStep(next);
    else onClose();
  };
  const cancel = () => dispatch({ kind: "cancelled" });
  // Only a pairing in flight asks before quitting, and only the connect step can have one.
  const dismiss = usePairingDismissConfirm(cancel);

  const title =
    step.at === "service"
      ? t("modelConfigs.add.title")
      : step.at === "connect"
        ? t("modelConfigs.connect.title", { label: step.config.label })
        : t("modelConfigs.choice.title", { label: step.config.label });

  return (
    <>
      <Modal
        onClose={step.at === "connect" ? dismiss.requestClose : cancel}
        preventClose={pending}
        title={title}
        stepKey={step.at}
      >
        {step.at === "service" &&
          (registry ? (
            <AddModelConfigBody
              registry={registry}
              onClose={cancel}
              onPendingChange={setPending}
              onCreated={(created) => {
                onFocus?.(created.id);
                const choices = connectChoices(
                  created,
                  registry,
                  {
                    org: can("model-provider-credentials:write"),
                    personal: can("model-provider-credentials:connect"),
                  },
                  [],
                );
                dispatch({ kind: "created", config: created, choices });
              }}
            />
          ) : registryQuery.error ? (
            // The registry the first step draws is not there yet (the onboarding opens it cold).
            <ErrorState error={registryQuery.error} compact />
          ) : (
            <TextSkeleton lines={3} className="py-2" />
          ))}
        {step.at === "connect" && (
          <ConnectSteps
            config={step.config}
            choices={step.choices}
            onConnected={(connection) => dispatch({ kind: "connected", connection })}
            onCancel={dismiss.requestClose}
            dismissLabel="close"
            onSkip={() => dispatch({ kind: "skipped" })}
            onBusyChange={dismiss.onBusyChange}
            onPendingChange={setPending}
          />
        )}
        {step.at === "models" && (
          <ModelChoiceBody
            config={step.config}
            keyId={step.keyId}
            tickNew
            onPendingChange={setPending}
            onClose={cancel}
            dismissLabel="close"
            onSaved={() => dispatch({ kind: "saved" })}
          />
        )}
      </Modal>
      {/* Only the connect step has a pairing to confirm; the flow never returns to it. */}
      {step.at === "connect" && dismiss.confirmDialog}
    </>
  );
}
