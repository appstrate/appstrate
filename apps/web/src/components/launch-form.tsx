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
  inputChanges,
  launchInputValues,
  subsetWrapper,
  withoutEmptied,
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
  takes: asked,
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
  /** With every value, whether the box or the form holds it. */
  onLaunch: (said: Said, values: Values) => void;
  head?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const form = useRef<AgentInputFormHandle>(null);
  const [uploads, countUpload] = useReducer((count: number, by: number) => count + by, 0);
  const isPending = useIsLaunching(draftKey);
  // Another form would lose the files of this one that are on their way: it waits for them.
  const [takes, setTakes] = useState(asked);
  if (asked !== takes && uploads === 0) setTakes(asked);
  const { message, parameters } = takes;
  const { input, files } = parameters;
  // Held: what the person set over what the run was given (`undefined` once emptied), and what the
  // form made by itself of each input of the agent: its version and its settings may change meanwhile.
  const [own, setOwn] = useState<Values>(given ?? {});
  const [filled, setFilled] = useState<Record<string, Values>>({});
  const inputKey = JSON.stringify(input);
  const values = launchInputValues(input, { ...filled[inputKey], ...own });
  const set = (next: Values, byPerson: boolean) => {
    for (const [key, value] of Object.entries(inputChanges(values, next))) {
      // What the form makes of a value of `own` stays with it.
      if (byPerson || key in own) setOwn((held) => ({ ...held, [key]: value }));
      else setFilled((held) => ({ ...held, [inputKey]: { ...held[inputKey], [key]: value } }));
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
      if (!message) return onLaunch(null, values);
      const others = Object.entries(values).filter(([key]) => !files.includes(key));
      const held = fileValues(input, { ...empty, ...fields });
      onLaunch(said, { ...Object.fromEntries(others), ...held });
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
      formProps={{ noValidate: true, onBlur: () => setOwn(withoutEmptied) }}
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
