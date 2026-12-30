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
 * The files of the message, by field: named when the agent has several. Those for no field, and those
 * whose field the agent no longer has, stay, and say once that they do not go.
 */
export function MessageAttachments({
  input,
  fields,
  onPlace,
  disabled,
}: {
  input: MessageInput | undefined;
  /** Those a file can go to; unknown until the agent is read. */
  fields: string[] | undefined;
  /** Asks which field those for none go to. */
  onPlace: () => void;
  disabled: boolean;
}) {
  const { t } = useTranslation("agents");
  const { files, change } = useMessageDraft();
  /** Its field; `null` for none yet, `undefined` for one the agent no longer has. */
  const groupOf = ({ field }: DraftFile) =>
    field === null || !fields || fields.includes(field) ? field : undefined;
  /** Why the `count` files of `group` do not go. */
  const left = (group: ReturnType<typeof groupOf>, count: number) => {
    if (count === 0) return null;
    if (group === undefined) return t("run.message.fileNotTaken", { count });
    // The only field takes them by itself.
    if (group !== null || !fields || fields.length === 1) return null;
    return t(fields.length > 1 ? "run.message.fileWaits" : "run.message.noFiles", { count });
  };
  const labels = useSchemaFormLabels();
  if (files.length === 0) return null;
  const remove = ({ id, upload }: DraftFile) => {
    upload.abort();
    change((held) => ({ files: held.files.filter((each) => each.id !== id) }));
  };
  return [...new Set(files.map(groupOf))].map((group) => {
    const held = files.filter((each) => groupOf(each) === group);
    const why = left(group, held.filter(({ error }) => !error).length);
    return (
      <div key={`${typeof group} ${group}`} className="flex flex-col gap-1 px-2 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          {fields && fields.length > 1 && group && (
            <span className="text-muted-foreground text-xs">{fieldTitle(input, group)}</span>
          )}
          {held.map((each) => (
            <div key={each.id} className="flex min-w-0 flex-col gap-1" data-testid="message-file">
              <FileChip
                name={each.file.name}
                mime={each.file.type}
                title={each.file.name}
                media={
                  each.uri || each.error || group === null ? undefined : (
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
              <FieldError className="text-xs">{each.error}</FieldError>
            </div>
          ))}
        </div>
        {why && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <FieldError className="text-xs">{why}</FieldError>
            {group === null && fields && fields.length > 1 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="desktop-pointer:h-8 h-11"
                disabled={disabled}
                onClick={onPlace}
              >
                {t("run.message.chooseField")}
              </Button>
            )}
          </div>
        )}
      </div>
    );
  });
}

/**
 * The button that attaches a file: its menu names the fields one can go to. It opens by itself over
 * the `waiting` files, those for no field yet, for their reader to say which one they are for.
 */
export function AttachButton({
  input,
  fields,
  attach,
  waiting,
  place,
  onAsked,
  disabled,
}: {
  input: MessageInput;
  fields: string[];
  attach: (field: string, files: File[]) => void;
  /** How many are asked about. */
  waiting: number;
  /** Puts them in a field. */
  place: (field: string) => void;
  /** They have their field, or none was chosen. */
  onAsked: () => void;
  disabled: boolean;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const [open, setOpen] = useState(false);
  const pickers = useRef<Record<string, HTMLInputElement | null>>({});
  return (
    <>
      <DropdownMenu
        open={open || waiting > 0}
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
          title={waiting > 0 ? t("run.message.whichField", { count: waiting }) : undefined}
          sheetTitle={t("chat:composer.attach")}
        >
          {fields.map((field) => (
            <DropdownMenuItem
              key={field}
              onClick={() => (waiting > 0 ? place(field) : pickers.current[field]?.click())}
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
