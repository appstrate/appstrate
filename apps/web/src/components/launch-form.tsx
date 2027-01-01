// SPDX-License-Identifier: Apache-2.0

import { useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { isMultipleFileField } from "@appstrate/core/form";
import { FieldError } from "@appstrate/ui/components/field";
import { ComposerBox } from "@appstrate/ui/composer/composer-box";
import { shouldAutofocus } from "@appstrate/ui/keyboard";
import { useAgentComposer } from "../hooks/use-agent-composer";
import { useIsLaunching } from "../hooks/use-mutations";
import {
  filePlaces,
  fileValues,
  initialInputValues,
  inputChanges,
  sameInputValue,
  subsetWrapper,
  type launchTakes,
} from "../lib/agent-input";
import type { Said } from "../lib/run-launch";
import {
  AgentInputForm,
  type AgentInputFormHandle,
  type AgentInputFormProps,
} from "./agent-input-form";
import { FormModal } from "./form-modal";

type Values = AgentInputFormProps["value"];

/** No draft is written under it. */
const NO_DRAFT = "";

/**
 * The dialog a run is launched from: the message to its agent, in the box every message has, over its
 * parameters. « Lancer » is the action of that box, which holds every file, those of the fields
 * included; without a message the form draws its file fields itself.
 */
export function LaunchForm({
  title,
  onClose,
  agentName,
  packageId,
  spaceId,
  draftKey,
  takes,
  isRead = true,
  kept,
  given,
  stored,
  autoFocus = true,
  onLaunch,
  head,
  children,
}: Pick<AgentInputFormProps, "stored"> & {
  title: string;
  onClose: () => void;
  agentName: string;
  packageId: string;
  /** Where it launches, and where its files go up. */
  spaceId: string;
  draftKey: string;
  /** When it takes no message, what is written waits under its key. */
  takes: ReturnType<typeof launchTakes>;
  /** Until then nothing leaves. */
  isRead?: boolean;
  /** Why a message is needed though the agent can go without, or takes none: nothing leaves then. */
  kept?: string;
  /** The parameters of the run launched again, which it opens on. */
  given?: Values;
  autoFocus?: boolean;
  /** With every value, whether the box or the form holds it; `edited`: the person set some. */
  onLaunch: (said: Said, values: Values, edited: boolean) => void;
  head?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const form = useRef<AgentInputFormHandle>(null);
  const [uploads, countUpload] = useReducer((count: number, by: number) => count + by, 0);
  const isPending = useIsLaunching(draftKey);
  const { message, parameters } = takes;
  const { input, files } = parameters;
  // Held: what the person set (`undefined` once emptied), and what the form made by itself of a
  // value (of none, a `const`) while that stands. The agent's own values may change meanwhile.
  const [own, setOwn] = useState<Values>({});
  const [filled, setFilled] = useState<{ key: string; of: unknown; value: unknown }[]>([]);
  const start = initialInputValues(input, input, given);
  const standing = filled.filter(({ key, of }) => sameInputValue(of, start[key]));
  const made = Object.fromEntries(standing.map(({ key, value }) => [key, value]));
  const values = initialInputValues(input, input, { ...given, ...made, ...own });
  const edited = Object.keys(own).length > 0;
  const set = (next: Values, byPerson: boolean) => {
    for (const [key, value] of Object.entries(inputChanges(values, next))) {
      // What the form makes of a value of the person's stays theirs.
      if (byPerson || key in own) setOwn((held) => ({ ...held, [key]: value }));
      else setFilled((held) => [...held, { key, of: start[key], value }]);
    }
  };
  // A list of files the run was given is what the box holds: left out, the settings would fill it.
  const lists = files.filter(
    (key) => given && key in given && isMultipleFileField(input.schema.properties[key]!),
  );
  const empty = Object.fromEntries(lists.map((key) => [key, []]));
  const needed = message?.required ? t("common:apiError.message_required") : kept;
  const composer = useAgentComposer({
    spaceId,
    draftKey: message ? draftKey : NO_DRAFT,
    recipient: packageId,
    places: message ? filePlaces(takes, empty) : [],
    needs: needed ? "message" : "nothing",
    needed,
    // A field shows its own uploads.
    blocked: !isRead || uploads > 0,
    parameters: { missing: [], check: () => form.current?.validate() ?? true },
    sending: isPending,
    send: (said, fields) => {
      if (!message) return onLaunch(null, values, edited);
      const others = Object.entries(values).filter(([key]) => !files.includes(key));
      const held = fileValues(input, { ...empty, ...fields });
      onLaunch(said, { ...Object.fromEntries(others), ...held }, edited);
    },
  });
  const wrapper = useMemo(() => {
    if (!message) return parameters.form;
    const keys = Object.keys(parameters.form.schema.properties);
    const others = keys.filter((key) => !parameters.files.includes(key));
    return subsetWrapper(parameters.form, others) ?? undefined;
  }, [message, parameters]);
  return (
    <FormModal
      inSpace
      onClose={onClose}
      title={title}
      onSubmit={(event) => {
        event.preventDefault();
        composer.submit();
      }}
      isPending={isPending}
      submitLabel={t("input.run")}
      submitDisabled={!composer.sendable}
      // Its fields say what is wrong with them, whichever key or button launches.
      formProps={{ noValidate: true }}
    >
      {head}
      {message ? (
        <ComposerBox
          data-testid="launch-message"
          composer={composer}
          label={t("run.message.label", { agent: agentName })}
          autoFocus={autoFocus}
        />
      ) : (
        <FieldError>{kept}</FieldError>
      )}
      <AgentInputForm
        ref={form}
        wrapper={wrapper}
        settings={input}
        value={values}
        onChange={set}
        stored={stored}
        onUploads={countUpload}
        disabled={isPending}
        autoFocus={autoFocus && !message && shouldAutofocus()}
      />
      {children}
    </FormModal>
  );
}
