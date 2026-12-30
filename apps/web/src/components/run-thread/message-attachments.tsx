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
import {
  fieldTitle,
  filePlaces,
  ownPlace,
  type FilePlace,
  type MessageInput,
  type MessageTakes,
} from "../../lib/agent-input";
import { limitsOf } from "./message-fields";
import { useMessageDraft, type DraftFile } from "./thread-drafts";

/** The group of the files whose place the message no longer has. */
const GONE = Symbol("gone");

/**
 * The files of the message, by place: a field is named when there are other places. Those for none,
 * and those whose place is gone, stay, and say once that they do not go.
 */
export function MessageAttachments({
  takes,
  onPlace,
  disabled,
}: {
  /** Unknown until the agent is read. */
  takes: MessageTakes | undefined;
  /** Asks which field those for none go to. */
  onPlace: () => void;
  disabled: boolean;
}) {
  const { t } = useTranslation("agents");
  const { files, change } = useMessageDraft();
  const places = takes && filePlaces(takes);
  const groupOf = ({ place }: DraftFile) =>
    place === undefined || !places || places.includes(place) ? place : GONE;
  /** Why the `count` files of `group` do not go. */
  const left = (group: ReturnType<typeof groupOf>, count: number) => {
    if (!takes || count === 0 || group === null || typeof group === "string") return null;
    if (group === undefined && ownPlace(takes) !== undefined) return null;
    if (!takes.parameters) return t("run.message.fileNotInAnswer", { count });
    if (group === GONE) return t("run.message.fileNotTaken", { count });
    return t(places?.length ? "run.message.fileWaits" : "run.message.noFiles", { count });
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
      <div key={`${typeof group} ${String(group)}`} className="flex flex-col gap-1 px-2 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          {places && places.length > 1 && typeof group === "string" && (
            <span className="text-muted-foreground text-xs">
              {fieldTitle(takes?.parameters?.input, group)}
            </span>
          )}
          {held.map((each) => (
            <div key={each.id} className="flex min-w-0 flex-col gap-1" data-testid="message-file">
              <FileChip
                name={each.file.name}
                mime={each.file.type}
                title={each.file.name}
                media={
                  each.uri || each.error || each.place === undefined ? undefined : (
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
            {group === undefined && places && places.length > 1 && (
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
 * The button that attaches a file: its menu names the places one can go to. It opens by itself over
 * the `waiting` files, those for no place yet, for their reader to say which field they are for.
 */
export function AttachButton({
  input,
  places,
  attach,
  waiting,
  place,
  onAsked,
  disabled,
}: {
  /** Of the fields among `places`. */
  input: MessageInput | undefined;
  places: FilePlace[];
  attach: (place: FilePlace, files: File[]) => void;
  /** How many are asked about. */
  waiting: number;
  /** Puts them in a place. */
  place: (place: FilePlace) => void;
  /** They have their place, or none was chosen. */
  onAsked: () => void;
  disabled: boolean;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const [open, setOpen] = useState(false);
  const pickers = useRef(new Map<FilePlace, HTMLInputElement | null>());
  const titled = places.map(
    (to) => [to, to === null ? t("run.message.attach") : fieldTitle(input, to)] as const,
  );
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
          {titled.map(([to, title]) => (
            <DropdownMenuItem
              key={to ?? ""}
              onClick={() => (waiting > 0 ? place(to) : pickers.current.get(to)?.click())}
            >
              {title}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {/* Beside the menu, not in it: the choice comes back once the menu is gone. */}
      {titled.map(([to, title]) => {
        const { accept, multiple } = limitsOf(input, to);
        return (
          <input
            key={to ?? ""}
            ref={(picker) => {
              pickers.current.set(to, picker);
            }}
            type="file"
            hidden
            aria-label={title}
            accept={accept}
            multiple={multiple}
            onChange={(event) => {
              attach(to, Array.from(event.target.files ?? []));
              event.target.value = "";
            }}
          />
        );
      })}
    </>
  );
}
