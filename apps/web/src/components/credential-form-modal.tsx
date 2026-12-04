// SPDX-License-Identifier: Apache-2.0

/**
 * A connection of a model configuration: an API key typed here, or a subscription paired through
 * `OAuthPairingBody` (`ConnectSteps`; `PairingModal` also frames the pairing that reconnects an
 * existing one). It carries only its secret: the label is renamed inline, the endpoint is the
 * configuration's. Its refusal is shown in the form, never toasted.
 *
 * Every « Connecter » opens here with the configuration's ways to connect (`connectChoices`): one
 * opens its form at once, several are asked first (`ConnectMethodBody`). Nothing picks one for
 * the caller.
 *
 * Footer of every connect view: navigation at the start (« Retour », then « Connecter plus
 * tard »), the dismiss button at the end (« Annuler », or « Fermer » once the configuration
 * exists: `dismissLabel`) with the view's primary action (« Continuer », « Enregistrer »; the
 * pairing view has none) and, on the key form, « Tester » before them.
 */

import { PendingButton } from "@/components/app-ui/pending-button";
import { useId, useState } from "react";
import { useWatch } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { KeyRound, Link2 } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { DialogFooter } from "@appstrate/ui/components/dialog";
import { FieldLegend, FieldSet } from "@appstrate/ui/components/field";
import { Input } from "@appstrate/ui/components/input";
import { RadioGroup } from "@appstrate/ui/components/radio-group";
import type { TestResult } from "@appstrate/shared-types";
import { FormItem } from "@/components/app-ui/form-item";
import { ChoiceTile } from "./app-ui/choice-tile";
import { useAppForm } from "../hooks/use-app-form";
import {
  useCreateModelProviderCredential,
  useTestModelProviderCredentialInline,
  useUpdateModelProviderCredential,
  type ModelProviderCredentialInfo,
} from "../hooks/use-model-provider-credentials";
import type {
  ConnectChoice,
  ConnectChoices,
  MadeConnection,
  ModelConfigInfo,
} from "../lib/model-configs";
import { connectionBody, connectionTestBody, keyUpdateBody } from "../lib/model-configs";
import { focusOnMount } from "../lib/focus-on-mount";
import { errorMessage } from "../lib/mutation-error";
import { usePairingDismissConfirm } from "../hooks/use-pairing-dismiss-confirm";
import { DismissButton, FormBody, type DismissLabel } from "./form-modal";
import { Modal } from "./modal";
import { OAuthPairingBody } from "./oauth-pairing-body";
import { PairingModal } from "./pairing-modal";
import { TestResultSpan } from "./test-result-span";

/**
 * What the form connects: a new connection of a configuration, by one of its ways to connect
 * (never empty), or an existing connection.
 */
export type ConnectionFormTarget =
  | {
      kind: "create";
      config: Pick<ModelConfigInfo, "id" | "label">;
      choices: ConnectChoices;
    }
  | { kind: "edit"; credential: ModelProviderCredentialInfo };

type ConfigRef = Pick<ModelConfigInfo, "id" | "label">;

/** Mounted by the caller while open: the typed key starts fresh. */
export function CredentialFormModal({
  target,
  onClose,
}: {
  target: ConnectionFormTarget;
  /** Cancel, Escape, the close button; and after a connection. */
  onClose: () => void;
}) {
  const { t } = useTranslation("settings");
  if (target.kind === "create") {
    return (
      <CreateConnectionModal config={target.config} choices={target.choices} onClose={onClose} />
    );
  }
  if (target.credential.authMode === "oauth2") {
    // The menu opens this only for a caller holding the connection's `reconnect` action.
    return (
      <PairingModal
        title={t("credentials.form.reconnectTitle", { label: target.credential.label })}
        onClose={onClose}
        providerId={target.credential.providerId ?? ""}
        target={{ credentialId: target.credential.id }}
        onConnected={() => onClose()}
      />
    );
  }
  return <EditKeyModal credential={target.credential} onClose={onClose} />;
}

function CreateConnectionModal({
  config,
  choices,
  onClose,
}: {
  config: ConfigRef;
  choices: ConnectChoices;
  onClose: () => void;
}) {
  const { t } = useTranslation("settings");
  const [pending, setPending] = useState(false);
  const dismiss = usePairingDismissConfirm(onClose);
  return (
    <>
      <Modal
        onClose={dismiss.requestClose}
        preventClose={pending}
        title={t("modelConfigs.connect.title", { label: config.label })}
      >
        <ConnectSteps
          config={config}
          choices={choices}
          onConnected={() => onClose()}
          onCancel={dismiss.requestClose}
          onBusyChange={dismiss.onBusyChange}
          onPendingChange={setPending}
        />
      </Modal>
      {dismiss.confirmDialog}
    </>
  );
}

function EditKeyModal({
  credential,
  onClose,
}: {
  credential: ModelProviderCredentialInfo;
  onClose: () => void;
}) {
  const { t } = useTranslation("settings");
  const [pending, setPending] = useState(false);
  return (
    <Modal
      onClose={onClose}
      preventClose={pending}
      title={t("credentials.form.editTitle", { label: credential.label })}
    >
      <ApiKeyBody
        kind="edit"
        credential={credential}
        onCancel={onClose}
        onSaved={onClose}
        onPendingChange={setPending}
      />
    </Modal>
  );
}

/**
 * A new connection without a frame: the way to connect (asked first when several), then its key
 * form or its pairing. The frame owns the title (`modelConfigs.connect.title`) and its close:
 * `onBusyChange` is a pairing in flight (guard the close with `usePairingDismissConfirm`),
 * `onPendingChange` a key being saved (refuse the close). `onCancel` is the dismiss button of every
 * view, the pairing's included, so a host passes its guarded close (a pairing may be in flight);
 * `dismissLabel` is its text. `onSkip` adds « Connecter plus tard » to every step: a wizard that goes
 * on without a connection. With several ways, a form has « Retour » to the method step; once the
 * caller has moved between views, the new view takes the focus.
 */
export function ConnectSteps({
  config,
  choices,
  onConnected,
  onCancel,
  dismissLabel = "cancel",
  onSkip,
  onBusyChange,
  onPendingChange,
}: {
  config: ConfigRef;
  choices: ConnectChoices;
  onConnected: (connection: MadeConnection) => void;
  onCancel: () => void;
  dismissLabel?: DismissLabel;
  onSkip?: () => void;
  onBusyChange?: (busy: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const alone = choices.length === 1;
  const [picked, setPicked] = useState<ConnectChoice | null>(alone ? choices[0] : null);
  // The first view is reached by the frame (its title takes the focus, or the dialog's own
  // first focus); only a move inside the step gives the focus to the view it shows.
  const [moved, setMoved] = useState(false);
  const goTo = (choice: ConnectChoice | null) => {
    setMoved(true);
    setPicked(choice);
  };
  // With one way, the tiles were skipped: the view says who pays itself.
  const onBack = alone ? undefined : () => goTo(null);

  if (!picked) {
    return (
      <ConnectMethodBody
        choices={choices}
        onPick={goTo}
        onCancel={onCancel}
        dismissLabel={dismissLabel}
        onSkip={onSkip}
        focusLegend={moved}
      />
    );
  }
  if (picked.provider.authMode === "oauth2") {
    return (
      <div className="flex flex-col gap-4">
        {alone ? (
          <p className="text-muted-foreground text-sm">{payerSentence(t, picked.owner, true)}</p>
        ) : (
          <h3
            ref={moved ? focusOnMount : undefined}
            tabIndex={-1}
            className="text-sm font-medium outline-none"
          >
            {t("modelConfigs.connect.subscription", { name: picked.provider.displayName })}
          </h3>
        )}
        <OAuthPairingBody
          key={picked.provider.providerId}
          providerId={picked.provider.providerId}
          target={{ ownerType: picked.owner, configId: config.id }}
          onConnected={(id) => onConnected({ id, authMode: "oauth2" })}
          onBusyChange={onBusyChange}
        />
        <DialogFooter>
          <ConnectNav onBack={onBack} onSkip={onSkip} />
          {/* The host's guarded close: it asks before leaving a pairing in flight. */}
          <DismissButton label={dismissLabel} onClick={onCancel} />
        </DialogFooter>
      </div>
    );
  }
  return (
    <ApiKeyBody
      kind="create"
      config={config}
      choice={picked}
      onCancel={onCancel}
      dismissLabel={dismissLabel}
      onConnected={onConnected}
      onBack={onBack}
      onSkip={onSkip}
      onPendingChange={onPendingChange}
      showPayer={alone}
      autoFocus={moved}
    />
  );
}

/** The footer's start: where the flow goes other than forward, « Retour » then « Connecter plus tard ». */
function ConnectNav({
  onBack,
  onSkip,
  disabled = false,
}: {
  onBack?: () => void;
  onSkip?: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation(["settings", "common"]);
  if (!onBack && !onSkip) return null;
  return (
    <div className="flex flex-col gap-2 sm:mr-auto sm:flex-row">
      {onBack && (
        <Button type="button" variant="ghost" onClick={onBack} disabled={disabled}>
          {t("btn.back", { ns: "common" })}
        </Button>
      )}
      {onSkip && (
        <Button type="button" variant="ghost" onClick={onSkip} disabled={disabled}>
          {t("modelConfigs.connect.later")}
        </Button>
      )}
    </div>
  );
}

/** « Comment vous connecter ? »: one tile per way, each saying how it connects and who pays. */
export function ConnectMethodBody({
  choices,
  onPick,
  onCancel,
  dismissLabel = "cancel",
  onSkip,
  focusLegend = false,
}: {
  choices: readonly ConnectChoice[];
  onPick: (choice: ConnectChoice) => void;
  onCancel: () => void;
  dismissLabel?: DismissLabel;
  onSkip?: () => void;
  /** The step was reached from another view of the connect step: the legend takes the focus. */
  focusLegend?: boolean;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const idPrefix = useId();
  const [value, setValue] = useState<string | null>(null);
  const keyOf = (choice: ConnectChoice) => `${choice.owner}:${choice.provider.providerId}`;
  const chosen = choices.find((choice) => keyOf(choice) === value) ?? null;

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (chosen) onPick(chosen);
      }}
    >
      <FieldSet className="@container gap-3">
        <FieldLegend
          variant="label"
          className="mb-0 outline-none"
          ref={focusLegend ? focusOnMount : undefined}
          tabIndex={-1}
        >
          {t("modelConfigs.connect.method.legend")}
        </FieldLegend>
        <RadioGroup
          value={value}
          onValueChange={(next) => {
            if (typeof next === "string") setValue(next);
          }}
          className="grid-cols-1 gap-3 @md:grid-cols-2"
        >
          {choices.map((choice) => {
            const subscription = choice.provider.authMode === "oauth2";
            const id = `${idPrefix}-${keyOf(choice)}`;
            return (
              <ChoiceTile
                key={keyOf(choice)}
                id={id}
                value={keyOf(choice)}
                icon={subscription ? Link2 : KeyRound}
                title={
                  subscription
                    ? t("modelConfigs.connect.subscription", { name: choice.provider.displayName })
                    : t("modelConfigs.connect.apiKey")
                }
                description={t(
                  subscription
                    ? "modelConfigs.connect.method.subscription"
                    : "modelConfigs.connect.method.apiKey",
                )}
              >
                <span className="text-muted-foreground text-xs font-normal">
                  {payerSentence(t, choice.owner, subscription)}
                </span>
              </ChoiceTile>
            );
          })}
        </RadioGroup>
      </FieldSet>
      <DialogFooter>
        <ConnectNav onSkip={onSkip} />
        <DismissButton label={dismissLabel} onClick={onCancel} />
        <Button type="submit" disabled={!chosen}>
          {t("modelConfigs.connect.method.continue")}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Who pays, and what that connection serves: an organization subscription serves less than its key. */
function payerSentence(
  t: (key: string) => string,
  ownerType: "org" | "user",
  subscription: boolean,
): string {
  if (ownerType === "user") return t("modelConfigs.payer.user");
  return t(subscription ? "modelConfigs.payer.orgSubscription" : "modelConfigs.payer.org");
}

type ApiKeyBodyProps = {
  onCancel: () => void;
  dismissLabel?: DismissLabel;
  onPendingChange?: (pending: boolean) => void;
} & (
  | {
      /** A new key: it ends in `onConnected`, with the way back and on that `ConnectSteps` offers. */
      kind: "create";
      config: ConfigRef;
      choice: ConnectChoice;
      onConnected: (connection: MadeConnection) => void;
      onBack?: () => void;
      onSkip?: () => void;
      /** The tiles were skipped: the form says who pays. */
      showPayer?: boolean;
      autoFocus?: boolean;
    }
  | {
      /** A key replaced: the save closes. */
      kind: "edit";
      credential: ModelProviderCredentialInfo;
      onSaved: () => void;
    }
);

function ApiKeyBody(props: ApiKeyBodyProps) {
  const { onCancel, dismissLabel, onPendingChange } = props;
  const { t } = useTranslation(["settings", "common"]);
  const { credential, providerId, configId } =
    props.kind === "edit"
      ? {
          credential: props.credential,
          providerId: props.credential.providerId ?? "",
          configId: props.credential.config_id,
        }
      : {
          credential: null,
          providerId: props.choice.provider.providerId,
          configId: props.config.id,
        };

  const create = useCreateModelProviderCredential({ errorHandledByCaller: true });
  const update = useUpdateModelProviderCredential({ errorHandledByCaller: true });
  const mutation = credential ? update : create;
  const isPending = mutation.isPending;

  const {
    register,
    handleSubmit,
    control,
    showError,
    formState: { errors },
  } = useAppForm<{ apiKey: string }>({ defaultValues: { apiKey: "" } });
  const apiKey = useWatch({ control, name: "apiKey" });

  const testMutation = useTestModelProviderCredentialInline();
  // A new test clears the last result: the mutation drops its data when it starts.
  const testResult: TestResult | null = testMutation.isError
    ? {
        ok: false,
        latency: 0,
        error: "INTERNAL_ERROR",
        message: t("test.failed", { ns: "common" }),
      }
    : (testMutation.data ?? null);
  const canTest = !!apiKey.trim() || !!credential;

  const handleTest = () =>
    testMutation.mutate({
      body: connectionTestBody({
        providerId,
        configId,
        apiKey,
        credentialId: credential?.id ?? null,
      }),
    });

  // The frame refuses to close from the start of the save to its end, however it ends.
  const settled = { onSettled: () => onPendingChange?.(false) };
  const onSubmit = handleSubmit((data) => {
    onPendingChange?.(true);
    if (props.kind === "edit") {
      update.mutate(
        { params: { path: { id: props.credential.id } }, body: keyUpdateBody(data.apiKey) },
        { ...settled, onSuccess: props.onSaved },
      );
    } else {
      const { config, choice } = props;
      create.mutate(
        {
          body: connectionBody({
            providerId,
            configId: config.id,
            apiKey: data.apiKey,
            ownerType: choice.owner,
          }),
        },
        {
          ...settled,
          onSuccess: (created) => props.onConnected({ id: created.id, authMode: "api_key" }),
        },
      );
    }
  });

  return (
    <FormBody
      onCancel={onCancel}
      dismissLabel={dismissLabel}
      onSubmit={onSubmit}
      error={mutation.error ? errorMessage(mutation.error) : null}
      isPending={isPending}
      formProps={{ noValidate: true }}
      secondaryActions={
        <>
          {props.kind === "create" && (
            <ConnectNav onBack={props.onBack} onSkip={props.onSkip} disabled={isPending} />
          )}
          <PendingButton
            type="button"
            variant="outline"
            onClick={handleTest}
            pending={testMutation.isPending}
            disabled={!canTest}
          >
            {t("credentials.test")}
          </PendingButton>
        </>
      }
    >
      {props.kind === "create" && props.showPayer && (
        <p className="text-muted-foreground text-sm">
          {payerSentence(t, props.choice.owner, false)}
        </p>
      )}
      <FormItem
        id="pk-apiKey"
        label={t("credentials.form.apiKey")}
        error={showError("apiKey") ? errors.apiKey?.message : undefined}
      >
        <Input
          type="password"
          autoComplete="off"
          autoFocus={props.kind === "create" && props.autoFocus}
          {...register("apiKey", {
            validate: (v) => (!v.trim() ? t("validation.required", { ns: "common" }) : undefined),
          })}
          placeholder={t("credentials.form.apiKeyPlaceholder")}
        />
      </FormItem>
      {/* In the body: beside the footer's buttons, a long refusal pushed them out of the dialog. */}
      {testResult && (
        <div role="status">
          <TestResultSpan
            result={testResult}
            successKey="credentials.testSuccess"
            failedKey="credentials.testFailed"
            wrap
          />
        </div>
      )}
    </FormBody>
  );
}
