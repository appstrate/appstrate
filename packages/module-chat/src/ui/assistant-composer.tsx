// SPDX-License-Identifier: Apache-2.0

/**
 * A message to the assistant being written, in the thread or in the place of a sent one: a draft of
 * the page in the box every message has, its text in assistant-ui's Lexical field.
 */

import type { ComponentProps, ReactNode } from "react";
import { useAuiState } from "@assistant-ui/react";
import { cn } from "@appstrate/ui/cn";
import { ComposerBox } from "@appstrate/ui/composer/composer-box";
import { COMPOSER_TEXT_CLASS } from "@appstrate/ui/composer/composer-skeleton";
import type { Composer } from "@appstrate/ui/composer/use-composer";
import { isImageMime } from "@appstrate/core/mime";
import { ComposerEditor } from "./composer-input.tsx";
import { CommandPopover, CommandTriggers } from "./composer-popover.tsx";
import { DraftComposerScope } from "./draft-composer.tsx";
import { DraftFileMedia } from "./file-attachment.tsx";
import { useChatHost } from "./runtime-context.ts";
import {
  DraftSkillsProvider,
  useConversationSkillsContext,
  useDraftSkillsOf,
} from "./use-conversation-skills.ts";

/**
 * The field's placeholder while it is empty. `short`: the model it names, which stands alone on a
 * narrow line, never a sentence cut before it. CSS picks the span, so the first render is already
 * the right one.
 */
function ComposerPlaceholder({
  placeholder,
  short,
}: {
  placeholder: string;
  short: string | null;
}) {
  const empty = useAuiState((s) => s.composer.text === "");
  if (!empty) return null;
  return (
    <div
      aria-hidden
      className={cn(
        "text-muted-foreground pointer-events-none absolute inset-x-0 top-0 truncate",
        COMPOSER_TEXT_CLASS,
      )}
    >
      {short ? (
        <>
          <span className="@md/composer:hidden">{short}</span>
          <span className="hidden @md/composer:inline">{placeholder}</span>
        </>
      ) : (
        placeholder
      )}
    </div>
  );
}

export function AssistantComposer({
  composer,
  message,
  label,
  placeholder,
  shortPlaceholder = null,
  autofocus,
  inThread,
  escape,
  head,
  ...box
}: Omit<
  ComponentProps<typeof ComposerBox>,
  "field" | "placeholder" | "noteOf" | "mediaOf" | "onOpenFile"
> &
  Pick<ComponentProps<typeof ComposerEditor>, "autofocus" | "inThread"> & {
    composer: Composer;
    /** See `useAssistantComposer`. */
    message: string;
    label: string;
    placeholder: string;
    shortPlaceholder?: string | null;
    /** What Escape stops, once the `/` menu is closed. */
    escape?: () => void;
    head?: ReactNode;
  }) {
  const { t, drafts, modelSends, openFile } = useChatHost();
  const skills = useDraftSkillsOf(useConversationSkillsContext()?.skills ?? null, message);
  const pending = composer.sending || composer.waiting;
  return (
    <DraftComposerScope
      subscribe={drafts.subscribe}
      read={composer.read}
      write={composer.write}
      canCancel={escape !== undefined}
      cancel={() => escape?.()}
    >
      <DraftSkillsProvider value={skills}>
        <CommandTriggers>
          <ComposerBox
            {...box}
            composer={composer}
            head={
              <>
                {head}
                <CommandPopover />
              </>
            }
            field={
              <>
                <ComposerPlaceholder placeholder={placeholder} short={shortPlaceholder} />
                <ComposerEditor
                  label={label}
                  placeholder={placeholder}
                  autofocus={autofocus}
                  inThread={inThread}
                  readOnly={pending}
                  onEnter={composer.submit}
                />
              </>
            }
            // A file the selected model is declared unable to take only gets its pointer.
            noteOf={({ source: { type } }) => {
              if (isImageMime(type) && !modelSends.image) return t("composer.imageNotSent");
              return type === "application/pdf" && !modelSends.pdf
                ? t("composer.pdfNotSent")
                : null;
            }}
            mediaOf={(file) =>
              isImageMime(file.type) ? <DraftFileMedia file={file} /> : undefined
            }
            onOpenFile={(local) => openFile({ local })}
          />
        </CommandTriggers>
      </DraftSkillsProvider>
    </DraftComposerScope>
  );
}
