// SPDX-License-Identifier: Apache-2.0

/**
 * A connection of a model configuration: an API key typed here, or a subscription paired through
 * `PairingModal`. It carries only its secret: the label is renamed inline, the endpoint is the
 * configuration's. Its refusal is shown in the form, never toasted.
 *
 * Every « Connecter » opens here with the configuration's ways to connect (`connectChoices`): one
 * opens its form at once, several are asked first (`ConnectMethodBody`). Nothing picks one for
 * the caller.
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
import type { ConnectChoice, ModelConfigInfo } from "../lib/model-configs";
import { connectionBody, connectionTestBody, keyUpdateBody } from "../lib/model-configs";
import { errorMessage } from "../lib/mutation-error";
import { FormModal } from "./form-modal";
import { Modal } from "./modal";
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

/** A connection just made: a key can list the endpoint's models, a subscription never does. */
export interface MadeConnection {
  id: string;
  authMode: "api_key" | "oauth2";
}

/** One way to connect, picked. */
type FormTarget =
  | { kind: "create"; config: Pick<ModelConfigInfo, "id" | "label">; choice: ConnectChoice }
  | { kind: "edit"; credential: ModelProviderCredentialInfo };

/** Mounted by the caller while open: the typed key starts fresh. */
export function CredentialFormModal({
  target,
  onClose,
  onConnected,
}: {
  target: ConnectionFormTarget;
  /** Cancel, Escape, the close button; and after a connection when `onConnected` is absent. */
  onClose: () => void;
  /** A new connection was made. */
  onConnected?: (connection: MadeConnection) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const [picked, setPicked] = useState<ConnectChoice | null>(() =>
    target.kind === "create" && target.choices.length === 1 ? (target.choices[0] ?? null) : null,
  );
  const connected = onConnected ?? (() => onClose());

  if (target.kind === "edit") {
    return <ConnectionForm target={target} onClose={onClose} onConnected={connected} />;
  }
  if (!picked) {
    return (
      <Modal
        onClose={onClose}
        title={t("modelConfigs.connect.title", { label: target.config.label })}
      >
        <ConnectMethodBody choices={target.choices} onPick={setPicked} onClose={onClose} />
      </Modal>
    );
  }
  return (
    <ConnectionForm
      target={{ kind: "create", config: target.config, choice: picked }}
      onClose={onClose}
      onConnected={connected}
    />
  );
}

/** « Comment vous connecter ? »: one tile per way, each saying how it connects and who pays. */
export function ConnectMethodBody({
  choices,
  onPick,
  onClose,
}: {
  choices: readonly ConnectChoice[];
  onPick: (choice: ConnectChoice) => void;
  onClose: () => void;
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

function ConnectionForm({
  target,
  onClose,
  onConnected,
}: {
  target: FormTarget;
  onClose: () => void;
  /** A new connection was made (an edit closes instead). */
  onConnected: (connection: MadeConnection) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);

  if (target.kind === "create" && target.choice.provider.authMode === "oauth2") {
    return (
      <PairingModal
        title={t("modelConfigs.connect.title", { label: target.config.label })}
        onClose={onClose}
        providerId={target.choice.provider.providerId}
        target={{ ownerType: target.choice.owner, configId: target.config.id }}
        onConnected={(id) => onConnected({ id, authMode: "oauth2" })}
      >
        <p className="text-muted-foreground text-sm">
          {payerSentence(t, target.choice.owner, true)}
        </p>
      </PairingModal>
    );
  }
  if (target.kind === "edit" && target.credential.authMode === "oauth2") {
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
  return <ApiKeyForm target={target} onClose={onClose} onConnected={onConnected} />;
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

function ApiKeyForm({
  target,
  onClose,
  onConnected,
}: {
  target: FormTarget;
  onClose: () => void;
  onConnected: (connection: MadeConnection) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const { credential, providerId, configId, title } =
    target.kind === "edit"
      ? {
          credential: target.credential,
          providerId: target.credential.providerId ?? "",
          configId: target.credential.config_id,
          title: t("credentials.form.editTitle", { label: target.credential.label }),
        }
      : {
          credential: null,
          providerId: target.choice.provider.providerId,
          configId: target.config.id,
          title: t("modelConfigs.connect.title", { label: target.config.label }),
        };

  const create = useCreateModelProviderCredential({ errorHandledByCaller: true });
  const update = useUpdateModelProviderCredential({ errorHandledByCaller: true });
  const mutation = credential ? update : create;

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
    <FormModal
      onClose={onClose}
      title={title}
      onSubmit={onSubmit}
      error={mutation.error ? errorMessage(mutation.error) : null}
      isPending={mutation.isPending}
      formProps={{ noValidate: true }}
      secondaryActions={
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
    </FormModal>
  );
}
