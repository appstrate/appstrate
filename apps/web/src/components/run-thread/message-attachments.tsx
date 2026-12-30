// SPDX-License-Identifier: Apache-2.0

import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PlusIcon } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@appstrate/ui/components/dropdown-menu";
import { FieldError } from "@appstrate/ui/components/field";
import { FileChip, FileChipRemove } from "@appstrate/ui/components/file-chip";
import { Spinner } from "@appstrate/ui/components/spinner";
import { useSchemaFormLabels } from "../../hooks/use-schema-form-labels";
import { fieldTitle, type MessageInput } from "../../lib/agent-input";
import { limitsOf } from "./message-fields";
import { useMessageDraft, type DraftFile } from "./thread-drafts";

/**
 * The files of the message, by field: named when the agent has several. One whose field the agent no
 * longer has stays, and says that it does not go, as each does while its fields cannot be read.
 */
export function MessageAttachments({
  input,
  fields,
  textOnly,
  disabled,
}: {
  input: MessageInput | undefined;
  /** Those a file can go to; unknown until the agent is read. */
  fields: string[] | undefined;
  /** They could not be read: no file goes with the message. */
  textOnly: boolean;
  disabled: boolean;
}) {
  const { t } = useTranslation("agents");
  const { files, change } = useMessageDraft();
  /** Why a file for `field` does not go. */
  const left = (field: string) => {
    if (textOnly) return t("run.message.fileKept");
    return fields && !fields.includes(field) ? t("run.message.fileNotTaken") : null;
  };
  const labels = useSchemaFormLabels();
  if (files.length === 0) return null;
  const remove = ({ id, upload }: DraftFile) => {
    upload.abort();
    change((held) => ({ files: held.files.filter((each) => each.id !== id) }));
  };
  return [...new Set(files.map(({ field }) => field))].map((field) => (
    <div key={field} className="flex flex-wrap items-center gap-2 px-2 pt-1">
      {fields && fields.length > 1 && fields.includes(field) && (
        <span className="text-muted-foreground text-xs">{fieldTitle(input, field)}</span>
      )}
      {files
        .filter((each) => each.field === field)
        .map((each) => (
          <div key={each.id} className="flex min-w-0 flex-col gap-1" data-testid="message-file">
            <FileChip
              name={each.file.name}
              mime={each.file.type}
              title={each.file.name}
              media={
                each.uri || each.error ? undefined : (
                  <Spinner aria-label={labels.uploading} className="mx-1 shrink-0" />
                )
              }
              sizeLabel={labels.formatSize(each.file.size)}
              remove={
                <FileChipRemove
                  aria-label={`${labels.removeItem} ${each.file.name}`}
                  disabled={disabled}
                  onClick={() => remove(each)}
                />
              }
            />
            <FieldError className="text-xs">{each.error ?? left(field)}</FieldError>
          </div>
        ))}
    </div>
  ));
}

/**
 * The button that attaches a file: its menu names the fields one can go to. It opens by itself over
 * `dropped` files, for their reader to say which field they are for.
 */
export function AttachButton({
  input,
  fields,
  attach,
  dropped,
  onAsked,
  disabled,
}: {
  input: MessageInput;
  fields: string[];
  attach: (field: string, files: File[]) => void;
  dropped: File[] | null;
  /** The dropped files have their field, or none was chosen. */
  onAsked: () => void;
  disabled: boolean;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const [open, setOpen] = useState(false);
  const pickers = useRef<Record<string, HTMLInputElement | null>>({});
  return (
    <>
      <DropdownMenu
        open={open || dropped !== null}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) onAsked();
        }}
      >
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground shrink-0"
              aria-label={t("chat:composer.attach")}
              disabled={disabled}
            />
          }
        >
          <PlusIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          title={dropped ? t("run.message.whichField", { count: dropped.length }) : undefined}
          sheetTitle={t("chat:composer.attach")}
        >
          {fields.map((field) => (
            <DropdownMenuItem
              key={field}
              onClick={() => (dropped ? attach(field, dropped) : pickers.current[field]?.click())}
            >
              {fieldTitle(input, field)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {/* Beside the menu, not in it: the choice comes back once the menu is gone. */}
      {fields.map((field) => {
        const { accept, multiple } = limitsOf(input, field);
        return (
          <input
            key={field}
            ref={(picker) => {
              pickers.current[field] = picker;
            }}
            type="file"
            hidden
            aria-label={fieldTitle(input, field)}
            accept={accept}
            multiple={multiple}
            onChange={(event) => {
              attach(field, Array.from(event.target.files ?? []));
              event.target.value = "";
            }}
          />
        );
      })}
    </>
  );
}
