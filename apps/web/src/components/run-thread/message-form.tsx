// SPDX-License-Identifier: Apache-2.0

import { useEffect, useEffectEvent, useRef, useState, type ReactNode, type Ref } from "react";
import { useTranslation } from "react-i18next";
import type RjsfForm from "@rjsf/core";
import { SlidersHorizontalIcon } from "lucide-react";
import { missingRequiredFields } from "@appstrate/core/input-resolution";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { FieldError } from "@appstrate/ui/components/field";
import { Popover, PopoverContent, PopoverTrigger } from "@appstrate/ui/components/popover";
import { Textarea } from "@appstrate/ui/components/textarea";
import { cn } from "@appstrate/ui/cn";
import { COMPOSER_FRAME_CLASS } from "@appstrate/ui/transcript/turn";
import { PendingButton } from "@/components/app-ui/pending-button";
import type { useSendMessage } from "../../hooks/use-mutations";
import {
  fieldTitle,
  filePlaces,
  ownPlace,
  takenByMessage,
  type FilePlace,
  type MessageTakes,
} from "../../lib/agent-input";
import { errorMessage } from "../../lib/mutation-error";
import { launchFromMessage } from "../../lib/run-launch";
import { InputFields, LockedFields } from "../agent-input-form";
import { RunLaunchRecovery } from "../run-launch-recovery";
import { AttachButton, MessageAttachments } from "./message-attachments";
import { useAttach, useSettings } from "./message-fields";
import { unplacedFile, useMessageDraft, useThreadDrafts, writesMessage } from "./thread-drafts";

const NONE: string[] = [];

/**
 * What a message to an agent is written and sent in: its text, its files and the parameters that go
 * with it, kept in the thread's draft. Whoever draws it says to whom it goes and when it may.
 */
export function MessageForm({
  ref,
  agentName,
  packageId,
  takes,
  sender: { send, error, ...launcher },
  ready,
  waits = null,
  hint = null,
  after = null,
  placeholder,
  head,
}: {
  /** The field of its text. */
  ref?: Ref<HTMLTextAreaElement>;
  agentName: string;
  packageId: string | null;
  /** What it may hold; `undefined` until the agent is read: nothing leaves before. */
  takes: MessageTakes | undefined;
  sender: ReturnType<typeof useSendMessage>;
  /** Whether a message may leave, whatever is written. */
  ready: boolean;
  /** What it waits for, said before all else. */
  waits?: ReactNode;
  /** Said when nothing else is. */
  hint?: string | null;
  /**
   * The number of the run it would go after, once that is another one than it was written for: it
   * then leaves by the button alone, which names that run.
   */
  after?: number | null;
  /** Its name, by default. */
  placeholder?: string;
  /** Over its text. */
  head?: ReactNode;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const parameters = takes?.parameters;
  const input = parameters?.input;
  const draft = useMessageDraft();
  const { message, change } = draft;
  const { files, settings } = takenByMessage(takes, draft);
  const { filled, values, set, refill } = useSettings(input);
  const attach = useAttach(input);
  const drafts = useThreadDrafts();
  // Until their reader closes the menu that asks which field they go to.
  const [asks, setAsks] = useState(true);
  const [over, setOver] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const askedForm = useRef<RjsfForm>(null);
  const settingsForm = useRef<RjsfForm>(null);

  const { isPending } = launcher;
  const moved = after !== null;
  const asked = parameters?.asked ?? NONE;
  const changed = parameters?.settings.filter((key) => key in settings).length ?? 0;
  const sent =
    takes && launchFromMessage(takes.parameters, { text: message, files, filled, settings });
  const going = files.filter(({ error: refused }) => !refused);
  const uploading = going.some(({ uri }) => !uri);
  const writes = writesMessage({ message, files, settings });
  // A file says something by itself: with the message always, in a field where none is required.
  const says =
    message.trim() !== "" || going.some(({ place }) => place === null || !takes?.message?.required);
  const missing = [
    // Not named while nothing is prepared.
    ...(sent && writes && !says ? [t("run.message.name")] : []),
    ...(input
      ? [
          ...missingRequiredFields(input, sent?.input).open,
          ...parameters.requiredFiles.filter((key) => !going.some(({ place }) => place === key)),
        ].map((key) => fieldTitle(input, key))
      : []),
  ];
  const sendable = !!sent && ready && writes && !uploading && missing.length === 0;
  const submit = () => {
    if (!sendable || isPending) return;
    const asksRight = askedForm.current?.validateForm() ?? true;
    const setRight = settingsForm.current?.validateForm() ?? true;
    if (!setRight) setSettingsOpen(true);
    if (asksRight && setRight) send(sent);
  };
  const places = takes ? filePlaces(takes) : [];
  const own = takes && ownPlace(takes);
  const takesFiles = !isPending && places.length > 0;
  /** Files dropped or pasted: whether the message takes them. */
  const take = (given: File[]) => {
    if (given.length === 0 || !takesFiles) return false;
    if (own !== undefined) attach(own, given);
    else {
      draft.change((held) => ({ files: [...held.files, ...given.map(unplacedFile)] }));
      setAsks(true);
    }
    return true;
  };
  const waiting = draft.files.filter(({ place }) => place === undefined).length;
  /** Puts in `to` the files for no place. */
  const placeIn = (to: FilePlace) => {
    const held = drafts.getState().files;
    const given = held.filter(({ place }) => place === undefined).map(({ file }) => file);
    if (given.length === 0) return;
    draft.change(() => ({ files: held.filter(({ place }) => place !== undefined) }));
    attach(to, given);
  };
  const placeInOwn = useEffectEvent(() => {
    if (own !== undefined) placeIn(own);
  });
  useEffect(() => placeInOwn(), [own, waiting]);

  const notes = [
    moved && t("run.message.moved"),
    missing.length > 0 && t("run.message.missing", { fields: missing.join(", ") }),
  ].filter(Boolean);
  const drawn = {
    wrapper: parameters?.form,
    value: values,
    onChange: set,
    disabled: isPending,
    // A re-run's form may ask for the same fields on the same page.
    idPrefix: "message",
    // An empty list no one chose is no value.
    experimental_defaultFormStateBehavior: { emptyObjectFields: "skipEmptyDefaults" },
  } as const;
  return (
    <>
      <form
        data-testid="exchange-message"
        noValidate
        className={cn(COMPOSER_FRAME_CLASS, "gap-2", over && "border-primary bg-primary/5")}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        // Of its fields, and those of « Paramètres », which React has in it too.
        onBlur={refill}
        onKeyDown={(event) => {
          const { target } = event;
          if (moved && event.key === "Enter" && (target as Element).tagName === "INPUT")
            event.preventDefault();
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          if (!takesFiles) event.dataTransfer.dropEffect = "none";
          setOver(takesFiles);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          setOver(false);
          take(Array.from(event.dataTransfer.files));
        }}
        onPaste={(event) => {
          if (take(Array.from(event.clipboardData.files))) event.preventDefault();
        }}
      >
        {head}
        <MessageAttachments takes={takes} onPlace={() => setAsks(true)} disabled={isPending} />
        <Textarea
          ref={ref}
          aria-label={t("run.message.label", { agent: agentName })}
          placeholder={placeholder ?? t("run.message.label", { agent: agentName })}
          rows={2}
          enterKeyHint="send"
          className="field-sizing-content max-h-60 min-h-14 resize-none border-0 bg-transparent px-2 focus-visible:ring-0 focus-visible:ring-offset-0"
          value={message}
          readOnly={isPending}
          onChange={(event) => change(() => ({ message: event.target.value }))}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey) return;
            // The key that confirms an IME composition is the IME's (Safari: 229).
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (!moved) submit();
          }}
        />
        {asked.length > 0 && (
          <div className="max-h-60 overflow-y-auto px-2 py-1" data-testid="message-asked-fields">
            <InputFields {...drawn} ref={askedForm} keys={asked} />
          </div>
        )}
        {/* As tall whatever it holds: its buttons come once the agent is read, and its note comes and
            goes. One that names its run may go under it. */}
        <div
          className={cn(
            "desktop-pointer:min-h-9 flex min-h-12 items-center gap-2",
            moved && "flex-wrap",
          )}
        >
          {places.length > 0 && (
            <AttachButton
              input={input}
              places={places}
              attach={attach}
              waiting={asks && own === undefined ? waiting : 0}
              place={placeIn}
              onAsked={() => setAsks(false)}
              disabled={isPending}
            />
          )}
          {input && parameters.settings.length + input.locked_fields.length > 0 && (
            <Popover open={settingsOpen} onOpenChange={setSettingsOpen}>
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    // The name replaces the content, badge included.
                    aria-label={
                      changed > 0
                        ? `${t("run.message.settings")} (${changed})`
                        : t("run.message.settings")
                    }
                    className="text-muted-foreground desktop-pointer:h-9 h-11 shrink-0 max-sm:min-w-11 max-sm:px-2"
                  />
                }
              >
                <SlidersHorizontalIcon aria-hidden />
                <span className="max-sm:hidden">{t("run.message.settings")}</span>
                {changed > 0 && (
                  <Badge variant="secondary" className="rounded-sm px-1 font-normal">
                    {changed}
                  </Badge>
                )}
              </PopoverTrigger>
              <PopoverContent
                align="start"
                // Validated with the message, closed or not.
                keepMounted={Object.keys(settings).length > 0}
                className="flex max-h-(--available-height) w-96 flex-col gap-4 overflow-y-auto"
              >
                <LockedFields wrapper={input} settings={input} />
                <InputFields {...drawn} ref={settingsForm} keys={parameters.settings} />
              </PopoverContent>
            </Popover>
          )}
          <p
            role="status"
            className={cn(
              "text-muted-foreground mr-auto line-clamp-2 min-w-0 pl-2 text-xs max-sm:line-clamp-3",
              moved && "grow basis-60",
            )}
          >
            {waits ?? (notes.join(" ") || hint)}
          </p>
          <PendingButton
            type="submit"
            size="sm"
            className="shrink-0 max-sm:h-10"
            pending={isPending}
            disabled={!sendable}
          >
            {moved ? t("run.message.sendAfter", { number: after }) : t("chat:composer.send")}
          </PendingButton>
        </div>
        <FieldError className="px-2">
          {error && !isPending && !launcher.refusal ? errorMessage(error) : null}
        </FieldError>
      </form>
      {/* Outside the form: what its own forms submit would send the message. */}
      {packageId && <RunLaunchRecovery launcher={launcher} packageId={packageId} />}
    </>
  );
}
