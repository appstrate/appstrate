// SPDX-License-Identifier: Apache-2.0

/**
 * A connection of a model configuration: an API key typed here, or a subscription paired through
 * `OAuthPairingBody` (`ConnectSteps`; `PairingModal` only reconnects an existing one). It carries
 * only its secret: the label is renamed inline, the endpoint is the
 * configuration's. Its refusal is shown in the form, never toasted.
 *
 * Every « Connecter » opens here with the configuration's ways to connect (`connectChoices`): one
 * opens its form at once, several are asked first (`ConnectMethodBody`). Nothing picks one for
 * the caller.
 */

import { PendingButton } from "@/components/app-ui/pending-button";
import { useEffect, useId, useState } from "react";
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
import type { ConnectChoice, MadeConnection, ModelConfigInfo } from "../lib/model-configs";
import { connectionBody, connectionTestBody, keyUpdateBody } from "../lib/model-configs";
import { errorMessage } from "../lib/mutation-error";
import { usePairingDismissConfirm } from "../hooks/use-pairing-dismiss-confirm";
import { FormBody } from "./form-modal";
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
      choices: readonly ConnectChoice[];
    }
  | { kind: "edit"; credential: ModelProviderCredentialInfo };

/** One way to connect, picked, or an existing connection. */
type FormTarget =
  | { kind: "create"; config: Pick<ModelConfigInfo, "id" | "label">; choice: ConnectChoice }
  | { kind: "edit"; credential: ModelProviderCredentialInfo };

/** Mounted by the caller while open: the typed key starts fresh. */
export function CredentialFormModal({
  target,
  onClose,
}: {
  target: ConnectionFormTarget;
  /** Cancel, Escape, the close button; and after a connection. */
  onClose: () => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const [pending, setPending] = useState(false);
  const dismiss = usePairingDismissConfirm(onClose);

  if (target.kind === "create") {
    return (
      <>
        <Modal
          onClose={dismiss.requestClose}
          preventClose={pending}
          title={t("modelConfigs.connect.title", { label: target.config.label })}
        >
          <ConnectSteps
            config={target.config}
            choices={target.choices}
            onConnected={() => onClose()}
            onCancel={onClose}
            onBusyChange={dismiss.onBusyChange}
            onPendingChange={setPending}
          />
        </Modal>
        {dismiss.confirmDialog}
      </>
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
  return (
    <Modal
      onClose={onClose}
      preventClose={pending}
      title={t("credentials.form.editTitle", { label: target.credential.label })}
    >
      <ApiKeyBody
        target={target}
        onClose={onClose}
        onConnected={() => onClose()}
        onPendingChange={setPending}
      />
    </Modal>
  );
}

/**
 * A new connection without a frame: the way to connect (asked first when several), then its key
 * form or its pairing. The frame owns the title (`modelConfigs.connect.title`) and its close:
 * `onBusyChange` is a pairing in flight (guard the close with `usePairingDismissConfirm`),
 * `onPendingChange` a key being saved (refuse the close). `onCancel` is the Annuler of the method
 * step and the key form. `onSkip` adds « Connecter plus tard » to every step: a wizard that goes
 * on without a connection.
 */
export function ConnectSteps({
  config,
  choices,
  onConnected,
  onCancel,
  onSkip,
  onBusyChange,
  onPendingChange,
}: {
  config: Pick<ModelConfigInfo, "id" | "label">;
  choices: readonly ConnectChoice[];
  onConnected: (connection: MadeConnection) => void;
  onCancel: () => void;
  onSkip?: () => void;
  onBusyChange?: (busy: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const [picked, setPicked] = useState<ConnectChoice | null>(() =>
    choices.length === 1 ? (choices[0] ?? null) : null,
  );

  if (!picked) {
    return (
      <ConnectMethodBody choices={choices} onPick={setPicked} onClose={onCancel} onSkip={onSkip} />
    );
  }
  if (picked.provider.authMode === "oauth2") {
    return (
      <div className="flex flex-col gap-4">
        <p className="text-muted-foreground text-sm">{payerSentence(t, picked.owner, true)}</p>
        <OAuthPairingBody
          key={picked.provider.providerId}
          providerId={picked.provider.providerId}
          target={{ ownerType: picked.owner, configId: config.id }}
          onConnected={(id) => onConnected({ id, authMode: "oauth2" })}
          onBusyChange={onBusyChange}
        />
        {onSkip && (
          <DialogFooter>
            {/* No confirm: the pairing completes in the background (`PendingPairingsWatcher`). */}
            <Button type="button" variant="ghost" onClick={onSkip}>
              {t("modelConfigs.connect.later")}
            </Button>
          </DialogFooter>
        )}
      </div>
    );
  }
  return (
    <ApiKeyBody
      target={{ kind: "create", config, choice: picked }}
      onClose={onCancel}
      onConnected={onConnected}
      onSkip={onSkip}
      onPendingChange={onPendingChange}
    />
  );
}

/** « Comment vous connecter ? »: one tile per way, each saying how it connects and who pays. */
export function ConnectMethodBody({
  choices,
  onPick,
  onClose,
  onSkip,
}: {
  choices: readonly ConnectChoice[];
  onPick: (choice: ConnectChoice) => void;
  onClose: () => void;
  onSkip?: () => void;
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
        <FieldLegend variant="label" className="mb-0">
          {t("modelConfigs.connect.method.legend")}
        </FieldLegend>
        <RadioGroup
          value={value}
          onValueChange={(next) => setValue(next as string)}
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
        {onSkip && (
          <Button type="button" variant="ghost" className="sm:mr-auto" onClick={onSkip}>
            {t("modelConfigs.connect.later")}
          </Button>
        )}
        <Button type="button" variant="outline" onClick={onClose}>
          {t("btn.cancel", { ns: "common" })}
        </Button>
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

function ApiKeyBody({
  target,
  onClose,
  onConnected,
  onSkip,
  onPendingChange,
}: {
  target: FormTarget;
  onClose: () => void;
  onConnected: (connection: MadeConnection) => void;
  onSkip?: () => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const { credential, providerId, configId } =
    target.kind === "edit"
      ? {
          credential: target.credential,
          providerId: target.credential.providerId ?? "",
          configId: target.credential.config_id,
        }
      : {
          credential: null,
          providerId: target.choice.provider.providerId,
          configId: target.config.id,
        };

  const create = useCreateModelProviderCredential({ errorHandledByCaller: true });
  const update = useUpdateModelProviderCredential({ errorHandledByCaller: true });
  const mutation = credential ? update : create;
  const isPending = mutation.isPending;
  useEffect(() => onPendingChange?.(isPending), [isPending, onPendingChange]);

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

  const onSubmit = handleSubmit((data) => {
    if (target.kind === "edit") {
      update.mutate(
        { params: { path: { id: target.credential.id } }, body: keyUpdateBody(data.apiKey) },
        { onSuccess: onClose },
      );
    } else {
      create.mutate(
        {
          body: connectionBody({
            providerId,
            configId: target.config.id,
            apiKey: data.apiKey,
            ownerType: target.choice.owner,
          }),
        },
        { onSuccess: (created) => onConnected({ id: created.id, authMode: "api_key" }) },
      );
    }
  });

  return (
    <FormBody
      onClose={onClose}
      onSubmit={onSubmit}
      error={mutation.error ? errorMessage(mutation.error) : null}
      isPending={isPending}
      formProps={{ noValidate: true }}
      secondaryActions={
        <>
          <PendingButton
            type="button"
            variant="outline"
            className="sm:mr-auto"
            onClick={handleTest}
            pending={testMutation.isPending}
            disabled={!canTest}
          >
            {t("credentials.test")}
          </PendingButton>
          {onSkip && (
            <Button type="button" variant="ghost" onClick={onSkip} disabled={isPending}>
              {t("modelConfigs.connect.later")}
            </Button>
          )}
        </>
      }
    >
      {target.kind === "create" && (
        <p className="text-muted-foreground text-sm">
          {payerSentence(t, target.choice.owner, false)}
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
