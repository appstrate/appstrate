// SPDX-License-Identifier: Apache-2.0

/** The box a message is written in. What one surface has and another has not stands in its slots. */

import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  type ClipboardEvent,
  type ComponentProps,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { cn } from "../cn.ts";
import { Button } from "../components/button.tsx";
import { FieldError } from "../components/field.tsx";
import { Spinner } from "../components/spinner.tsx";
import { Textarea } from "../components/textarea.tsx";
import { useFileDrop } from "../use-file-drop.ts";
import { AttachButton } from "./attach-button.tsx";
import { ComposerFiles, type FileSlots } from "./composer-files.tsx";
import { isFocusInSidePanel, shouldAutofocusComposer } from "./composer-focus.ts";
import {
  COMPOSER_ACTIONS_CLASS,
  COMPOSER_BOX_CLASS,
  COMPOSER_FIELD_CLASS,
  COMPOSER_PARAMETERS_CLASS,
  COMPOSER_RECIPIENT_CLASS,
  COMPOSER_ROW_CLASS,
  COMPOSER_TEXT_CLASS,
  COMPOSER_TOOLS_CLASS,
} from "./composer-skeleton.tsx";
import { isSendKey } from "./send-key.ts";
import type { Composer } from "./use-composer.ts";

type Field =
  | {
      /** The name of its field. */
      label: string;
      /** Its name, by default. */
      placeholder?: string;
      field?: undefined;
    }
  | {
      /** In place of the `Textarea`, over the same `composer`: read-only while it is `leaving`. */
      field: ReactNode;
      label?: undefined;
      placeholder?: undefined;
    };

export function ComposerBox({
  composer,
  label,
  placeholder,
  field,
  recipient,
  head,
  attach,
  parameters,
  tools,
  actions,
  action,
  stop,
  note,
  refusal,
  autoFocus,
  noteOf,
  mediaOf,
  onOpenFile,
  "data-testid": testId,
}: Field &
  FileSlots & {
    composer: Composer;
    /** Whom it is for: a control that pads its text, which the field does not. */
    recipient?: ReactNode;
    head?: ReactNode;
    /** In place of `AttachButton`. */
    attach?: ReactNode;
    parameters?: ReactNode;
    tools?: ReactNode;
    /** Before the action. */
    actions?: ReactNode;
    /** An icon, or its label in words. Absent where a button outside calls `submit`. */
    action?: {
      label: string;
      icon?: ReactNode;
      variant?: ComponentProps<typeof Button>["variant"];
    };
    /** After the action: what stops the work under way. */
    stop?: ReactNode;
    /** Said while nothing keeps the message. */
    note?: ReactNode;
    /** The server's, in a sentence. */
    refusal?: ReactNode;
    /** Its field takes the focus as it appears, on a computer; `"if-free"`: unless something has it. */
    autoFocus?: boolean | "if-free";
    "data-testid"?: string;
  }) {
  const { leaving, moved, submit, says } = composer;
  const cell = useRef<HTMLDivElement>(null);
  const saysId = useId();
  const { over, area } = useFileDrop(composer.attach);
  const focusField = () =>
    cell.current
      ?.querySelector<HTMLElement>("textarea, [contenteditable]")
      ?.focus({ preventScroll: true });
  /** After a press: on a touch screen the keyboard would rise. */
  const giveFocusBack = () => {
    if (shouldAutofocusComposer()) focusField();
  };
  const onAppear = useEffectEvent(() => {
    if (!autoFocus || !shouldAutofocusComposer() || isFocusInSidePanel()) return;
    const { activeElement, body } = document;
    if (autoFocus === "if-free" && activeElement && activeElement !== body) return;
    focusField();
    const { length } = composer.read();
    cell.current?.querySelector("textarea")?.setSelectionRange(length, length);
  });
  useEffect(() => onAppear(), []);
  const said = says || note;
  /** For what only holds others: a press on it, not on them, is for the field. */
  const beside = {
    onMouseDown: (event: MouseEvent) => {
      if (event.button !== 0 || event.target !== event.currentTarget) return;
      event.preventDefault();
      focusField();
    },
  };
  const frame = {
    "data-testid": testId,
    className: cn(COMPOSER_BOX_CLASS, over && "border-primary bg-primary/5"),
    ...area,
    ...beside,
    // Before the field, whichever it is.
    onPasteCapture: (event: ClipboardEvent) => {
      const files = Array.from(event.clipboardData.files);
      if (files.length === 0 || !composer.attach) return;
      event.preventDefault();
      event.stopPropagation();
      composer.attach(files);
    },
    onKeyDown: (event: KeyboardEvent) => {
      // It would send as a press does, which names what the message now follows.
      if (moved && event.key === "Enter" && (event.target as Element).tagName === "INPUT")
        event.preventDefault();
    },
  };
  const content = (
    <>
      <div className={COMPOSER_RECIPIENT_CLASS}>{recipient}</div>
      {head}
      <ComposerFiles
        composer={composer}
        noteOf={noteOf}
        mediaOf={mediaOf}
        onOpenFile={onOpenFile}
        onGone={giveFocusBack}
      />
      <div className={COMPOSER_ROW_CLASS} {...beside}>
        <div ref={cell} className={COMPOSER_FIELD_CLASS}>
          {field ?? (
            <Textarea
              aria-label={label}
              placeholder={placeholder ?? label}
              value={composer.text}
              readOnly={leaving}
              enterKeyHint="send"
              className={cn(
                "field-sizing-content max-h-40 resize-none border-0 bg-transparent px-0 focus-visible:ring-0 focus-visible:ring-offset-0",
                "placeholder-shown:overflow-hidden placeholder-shown:whitespace-nowrap md:text-base",
                COMPOSER_TEXT_CLASS,
              )}
              onChange={(event) => composer.write(event.target.value)}
              onKeyDown={(event) => {
                if (!isSendKey(event.nativeEvent)) return;
                event.preventDefault();
                if (!moved) submit();
              }}
            />
          )}
        </div>
        <div className={COMPOSER_PARAMETERS_CLASS}>{parameters}</div>
        <div
          className={cn(
            COMPOSER_TOOLS_CLASS,
            said && "@md/composer:md-short:basis-auto @md/composer:flex-initial",
          )}
          {...beside}
        >
          {attach ?? <AttachButton composer={composer} />}
          {tools}
        </div>
        <div
          className={cn(
            COMPOSER_ACTIONS_CLASS,
            action && !action.icon && "basis-full justify-end @md/composer:basis-auto",
          )}
          {...beside}
        >
          {actions}
          {action && (
            <Button
              type="submit"
              variant={action.variant}
              size={action.icon ? "icon-sm" : "sm"}
              // Never `disabled` while it is under way: that drops the focus.
              disabled={!composer.sendable && !leaving}
              aria-disabled={leaving || undefined}
              aria-busy={leaving || undefined}
              aria-label={action.icon ? action.label : undefined}
              aria-describedby={says ? saysId : undefined}
              className={cn(
                "shrink-0 rounded-lg aria-disabled:pointer-events-none aria-disabled:opacity-50",
                !action.icon && "desktop-pointer:h-8 h-11",
              )}
              onClick={(event) => {
                // Not Enter in a parameter, which the browser hands on as a click.
                if (event.detail > 0 || document.activeElement === event.currentTarget)
                  giveFocusBack();
              }}
            >
              {leaving ? <Spinner /> : action.icon}
              {!action.icon && action.label}
            </Button>
          )}
          {stop}
        </div>
        {/* Wide, it comes and goes between its buttons: the box stays as tall. */}
        <p
          id={saysId}
          role="status"
          className={
            said
              ? "text-muted-foreground @md/composer:md-short:order-5 order-5 basis-full text-sm md:text-xs @md/composer:order-4 @md/composer:line-clamp-2 @md/composer:min-w-0 @md/composer:flex-1 @md/composer:basis-48"
              : "sr-only"
          }
        >
          {said}
        </p>
      </div>
      <FieldError>{refusal}</FieldError>
    </>
  );
  // Without an action of its own it stands in another form.
  if (!action) return <div {...frame}>{content}</div>;
  const send = (event: FormEvent) => {
    // React also hands it what a dialog opened from a slot submits.
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    submit();
  };
  return (
    <form {...frame} noValidate onSubmit={send}>
      {content}
    </form>
  );
}
