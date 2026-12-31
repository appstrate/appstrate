// SPDX-License-Identifier: Apache-2.0

import { useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import type RjsfForm from "@rjsf/core";
import { SendHorizontalIcon, SlidersHorizontalIcon } from "lucide-react";
import { missingRequiredFields } from "@appstrate/core/input-resolution";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@appstrate/ui/components/popover";
import { ComposerBox } from "@appstrate/ui/composer/composer-box";
import { COMPOSER_HEAD_CLASS } from "@appstrate/ui/composer/composer-skeleton";
import { useComposer } from "@appstrate/ui/composer/use-composer";
import type { useSendMessage } from "../../hooks/use-mutations";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { useSpaceLabelOf } from "../../hooks/use-spaces";
import {
  fieldTitle,
  filePlaces,
  messageInputValues,
  takenSettings,
  type MessageParameters,
  type MessageTakes,
} from "../../lib/agent-input";
import { errorMessage } from "../../lib/mutation-error";
import { launchFromMessage } from "../../lib/run-launch";
import { drafts } from "../../stores/composer-drafts";
import { InputFields, LockedFields } from "../agent-input-form";
import { RunLaunchRecovery } from "../run-launch-recovery";
import { useSettings } from "./message-fields";
import { useThreadDrafts } from "./thread-drafts";
import { useTakesDrops } from "./use-takes-drops";

/**
 * What a message to an agent is written and sent in: its text, its files and the parameters that go
 * with it. Whoever draws it says to whom it goes and when it may.
 */
export function MessageForm({
  agentName,
  packageId,
  spaceId,
  takes,
  sender: { send, error, ...launcher },
  after,
  blocked,
  note,
  placeholder,
  head,
  autoFocus,
}: {
  agentName: string;
  packageId: string | null;
  spaceId: string;
  /** What it may hold; `undefined` until the agent is read. */
  takes: MessageTakes | undefined;
  sender: ReturnType<typeof useSendMessage>;
  /** The run it would follow: `null` before the first one, `undefined` until that is known. */
  after: { id: string; runNumber: number | null } | null | undefined;
  /** Its name, by default. */
  placeholder?: string;
} & Pick<ComponentProps<typeof ComposerBox>, "note" | "head" | "autoFocus"> &
  Pick<Parameters<typeof useComposer>[0], "blocked">) {
  const { t } = useTranslation(["agents", "chat"]);
  const words = useTranscriptWords();
  const spaceLabel = useSpaceLabelOf();
  const draftKey = useStore(useThreadDrafts(), (held) => held.draftKey);
  const parameters = takes?.parameters;
  const { settings, filled, values, set, refill } = useSettings(parameters?.input);
  const given = { filled, settings: takenSettings(takes, settings) };
  const [settingsOpen, setSettingsOpen] = useState(false);
  const askedForm = useRef<RjsfForm>(null);
  const settingsForm = useRef<RjsfForm>(null);
  const { isPending } = launcher;
  // The run it launches may be drawn before its launch is answered.
  const follows = isPending ? undefined : after;
  const composer = useComposer({
    ...words,
    drafts,
    draftKey,
    recipient: packageId ?? "",
    after: follows && follows.id,
    places: takes && filePlaces(takes),
    space: { id: spaceId, name: spaceLabel(spaceId) ?? "" },
    needs: takes?.message?.required ? "message" : "something",
    blocked,
    parameters: parameters
      ? {
          missing: missingRequiredFields(parameters.input, {
            continuesRun: after !== null,
            values: messageInputValues(parameters, given),
          })
            // The place of each file says whether it needs one.
            .open.filter((key) => !parameters.files.includes(key))
            .map((key) => fieldTitle(parameters.input, key)),
          changed: Object.keys(given.settings).length > 0,
          check: () => {
            const asksRight = askedForm.current?.validateForm() ?? true;
            const setRight = settingsForm.current?.validateForm() ?? true;
            if (!setRight) setSettingsOpen(true);
            return asksRight && setRight;
          },
        }
      : undefined,
    sending: isPending,
    send: (message, fields) =>
      send(launchFromMessage(parameters ?? null, message, { ...given, fields })),
  });
  useTakesDrops(composer.attach);

  const label = t("run.message.label", { agent: agentName });
  const { moved } = composer;
  const drawn = {
    wrapper: parameters?.form,
    value: values,
    onChange: set,
    disabled: isPending || composer.waiting,
    // A re-run's form may ask for the same fields on the same page.
    idPrefix: "message",
    // An empty list no one chose is no value.
    experimental_defaultFormStateBehavior: { emptyObjectFields: "skipEmptyDefaults" },
  } as const;
  return (
    <>
      <ComposerBox
        data-testid="exchange-message"
        composer={composer}
        label={label}
        placeholder={placeholder ?? label}
        autoFocus={autoFocus}
        head={head && <div className={COMPOSER_HEAD_CLASS}>{head}</div>}
        parameters={
          parameters &&
          parameters.asked.length > 0 && (
            <div data-testid="message-asked-fields" onBlur={refill}>
              <InputFields {...drawn} ref={askedForm} keys={parameters.asked} />
            </div>
          )
        }
        tools={
          parameters && (
            <MessageSettings
              parameters={parameters}
              given={given.settings}
              open={settingsOpen}
              onOpenChange={setSettingsOpen}
              onBlur={refill}
            >
              <InputFields {...drawn} ref={settingsForm} keys={parameters.settings} />
            </MessageSettings>
          )
        }
        action={
          moved
            ? { label: t("run.message.sendAfter", { number: follows?.runNumber }) }
            : { label: t("chat:composer.send"), icon: <SendHorizontalIcon /> }
        }
        note={moved ? t("run.message.moved") : note}
        refusal={error && !isPending && !launcher.refusal ? errorMessage(error) : null}
      />
      {/* Outside the form: what its own forms submit would send the message. */}
      {packageId && <RunLaunchRecovery launcher={launcher} packageId={packageId} />}
    </>
  );
}

/** « Paramètres »: those the message can go without, over the ones the space decides. */
function MessageSettings({
  parameters: { input, settings },
  given,
  open,
  onOpenChange,
  onBlur,
  children,
}: {
  parameters: MessageParameters;
  /** Those the person set. */
  given: Record<string, unknown>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onBlur: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation("agents");
  if (settings.length + input.locked_fields.length === 0) return null;
  const changed = settings.filter((key) => key in given).length;
  const label = t("run.message.settings");
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            // The name replaces the content, badge included.
            aria-label={changed > 0 ? `${label} (${changed})` : label}
            className="text-muted-foreground desktop-pointer:h-8 h-11 shrink-0 rounded-lg @max-md/composer:min-w-11 @max-md/composer:px-2"
          />
        }
      >
        <SlidersHorizontalIcon aria-hidden />
        <span className="@max-md/composer:hidden">{label}</span>
        {changed > 0 && (
          <Badge variant="secondary" className="rounded-sm px-1 font-normal">
            {changed}
          </Badge>
        )}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        // Validated with the message, closed or not.
        keepMounted={changed > 0}
        className="flex max-h-(--available-height) w-96 flex-col gap-4 overflow-y-auto"
        onBlur={onBlur}
      >
        <LockedFields wrapper={input} settings={input} />
        {children}
      </PopoverContent>
    </Popover>
  );
}
