// SPDX-License-Identifier: Apache-2.0

/** The files of the message being written: where each goes, what keeps it, what its person may do. */

import type { ReactNode } from "react";
import { localPreviewKind } from "@appstrate/core/mime";
import { Button } from "../components/button.tsx";
import { ChosenFile } from "../files/chosen-file.tsx";
import { refusalText } from "../files/refusals.ts";
import type { StoredFile } from "../files/uploads.ts";
import type { FileMark, JudgedFile } from "./files.ts";
import type { Composer } from "./use-composer.ts";

export interface FileSlots {
  /** Said under a file that nothing keeps: what of it is not read. */
  noteOf?: (file: JudgedFile) => string | null;
  /** The picture of a file the platform keeps. */
  mediaOf?: (file: StoredFile) => ReactNode;
  /** Shows a file chosen here, of those a browser can. */
  onOpenFile?: (file: File) => void;
}

/** What keeps a file, in a few words under it. */
function reasonOf(mark: FileMark, { t, locale, space }: Composer): string | undefined {
  switch (mark.kind) {
    case "unplaced":
      return t("composer.file.unplaced");
    case "untaken":
      return t("composer.file.untaken");
    case "elsewhere":
      return "id" in space ? t("composer.file.elsewhere", { space: space.name }) : undefined;
    case "uploading":
    case "unread":
      return undefined;
    default:
      return refusalText(mark, { t, locale });
  }
}

export function ComposerFiles({
  composer,
  noteOf,
  mediaOf,
  onOpenFile,
  onGone,
}: FileSlots & {
  composer: Composer;
  /** What was pressed is gone with the press. */
  onGone: () => void;
}) {
  const { files, places, space, t, locale } = composer;
  if (files.length === 0) return null;
  const has = (kind: FileMark["kind"]) => files.some(({ mark }) => mark?.kind === kind);
  const chipOf = (file: JudgedFile) => {
    const { id, source, mark } = file;
    const name = source.name || t("file.unnamed");
    return (
      <ChosenFile
        key={id}
        data-testid="message-file"
        t={t}
        locale={locale}
        source={source}
        name={name}
        media={"uri" in source ? mediaOf?.(source) : undefined}
        going={mark?.kind === "uploading"}
        reason={mark ? reasonOf(mark, composer) : undefined}
        note={mark ? null : noteOf?.(file)}
        action={
          onOpenFile && !("uri" in source) && localPreviewKind(source.type)
            ? { label: t("file.previewOf", { name }), onActivate: () => onOpenFile(source) }
            : null
        }
        disabled={composer.sending}
        onRemove={() => {
          composer.remove(id);
          onGone();
        }}
      />
    );
  };
  const actOf = (label: string, onClick: () => void) => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="desktop-pointer:h-8 h-11"
      onClick={onClick}
    >
      {label}
    </Button>
  );
  const addHere = () => {
    composer.addHere();
    onGone();
  };
  return (
    <div className="flex flex-col gap-1.5">
      {/* In the order of the places: a group that moves has its reasons read out again. */}
      {[undefined, ...places].map((place) => {
        const to = place?.id;
        const held = files.filter((file) => file.to === to);
        if (held.length === 0) return null;
        // A field is named when its files could be somewhere else.
        const name = place && place.id !== null && places.length > 1 ? place.label : undefined;
        return (
          <div
            key={`${typeof to} ${to}`}
            role={name && "group"}
            aria-label={name}
            className="flex flex-wrap items-start gap-1.5"
          >
            {name && (
              <span aria-hidden className="text-muted-foreground py-2 text-xs">
                {name}
              </span>
            )}
            {held.map(chipOf)}
          </div>
        );
      })}
      <div className="flex flex-wrap gap-1.5 empty:hidden">
        {has("unplaced") && actOf(t("composer.chooseField"), () => composer.setMenuOpen(true))}
        {has("elsewhere")
          ? "id" in space && actOf(t("composer.addHere", { space: space.name }), addHere)
          : has("failed") && actOf(t("common:btn.retry"), addHere)}
      </div>
    </div>
  );
}
