// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/**
 * The file field of a form. Its value, the address of a file or a list of them, is the only truth for
 * those that are up; the field itself holds the others, each on its way or refused.
 */

import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { errorId, type WidgetProps } from "@rjsf/utils";
import { isAttachmentUri } from "@appstrate/core/file-uri";
import type { FileFieldLimits } from "@appstrate/core/form";
import { formatBytes } from "@appstrate/core/format";
import { cn } from "../cn.ts";
import { Button } from "../components/button.tsx";
import { ChosenFile } from "../files/chosen-file.tsx";
import { openPicker } from "../files/picker.ts";
import { boundsOf, judgeOf, refusalText, type FileRefusal } from "../files/refusals.ts";
import { outcomeOf, type StoredFile } from "../files/uploads.ts";
import { useFileDrop } from "../use-file-drop.ts";
import { FileHostContext } from "./context.ts";

interface Chosen {
  /** Its rank among those chosen with it. */
  at: number;
  file: File;
  stop: AbortController;
  /** Absent: it is on its way. */
  refusal?: FileRefusal;
}

/** A file its host knows nothing of. */
const unknownAt = (uri: string): StoredFile => ({
  uri,
  name: uri.slice(uri.indexOf("://") + 3),
  type: "",
  size: 0,
});

export function FileWidget({
  id,
  value,
  onChange,
  disabled,
  readonly,
  options,
  rawErrors,
}: WidgetProps) {
  const host = useContext(FileHostContext)!;
  const { t, locale } = host;
  const limits = options as FileFieldLimits;
  const { accept, multiple, maxSize } = limits;
  const most = boundsOf(limits);

  const held = [value].flat().filter(isAttachmentUri);
  const [chosen, setChosen] = useState<readonly Chosen[]>([]);
  const closed = disabled || readonly;
  const locked = closed || chosen.some(({ refusal }) => !refusal);

  /** As they stand when an upload ends, or when the field leaves the screen. */
  const now = useRef({ held, chosen });
  useLayoutEffect(() => {
    now.current = { held, chosen };
  });
  useEffect(() => () => now.current.chosen.forEach(({ stop }) => stop.abort()), []);

  const add = async (files: readonly File[]) => {
    if (files.length === 0) return;
    const judge = judgeOf(limits, now.current.held.length);
    const added = files.map((file, at): Chosen => {
      return { at, file, stop: new AbortController(), refusal: judge(file) };
    });
    setChosen(added);
    const ends = await Promise.all(
      added.map(async (each) => {
        if (each.refusal) return [];
        const end = await outcomeOf(host.upload(each.file, each.stop.signal));
        if ("uri" in end) return [{ ...end, stop: each.stop }];
        const refusal: FileRefusal = { kind: "failed", code: end.refused };
        setChosen((all) => all.map((one) => (one === each ? { ...one, refusal } : one)));
        return [];
      }),
    );
    // One may be taken away once it is up, while others are not.
    const landed = ends.flat().filter(({ stop }) => !stop.signal.aborted);
    if (landed.length === 0) return;
    const uris = landed.map(({ uri }) => uri);
    setChosen((all) => all.filter(({ refusal }) => refusal));
    onChange(multiple ? [...now.current.held, ...uris] : uris[0]);
  };

  const { over, area } = useFileDrop(locked ? null : add);
  const control = {
    id,
    type: "button",
    "aria-labelledby": `${id}-label ${id}`,
    "aria-describedby": rawErrors?.length ? errorId(id) : undefined,
    onClick: () => !locked && openPicker(limits, add),
  } as const;

  return (
    <>
      <div className="flex flex-wrap items-start gap-1.5 empty:hidden">
        {held.map((uri, index) => (
          <ChosenFile
            key={`${uri} ${index}`}
            t={t}
            locale={locale}
            source={host.fileOf(uri) ?? unknownAt(uri)}
            disabled={locked}
            onRemove={() => {
              setChosen([]);
              onChange(multiple ? held.filter((_, at) => at !== index) : undefined);
            }}
          />
        ))}
        {chosen.map((each) => (
          <ChosenFile
            key={each.at}
            t={t}
            locale={locale}
            source={each.file}
            going={!each.refusal}
            reason={each.refusal && refusalText(each.refusal, host)}
            disabled={closed}
            onRemove={() => {
              each.stop.abort();
              setChosen((all) => all.filter((one) => one !== each && !one.refusal));
            }}
          />
        ))}
      </div>
      {held.length === 0 ? (
        <button
          {...control}
          aria-disabled={locked || undefined}
          aria-label={t("settings:file.addFile")}
          className={cn(
            "text-muted-foreground focus-visible:ring-ring flex flex-col items-center justify-center rounded-lg border-2 border-dashed p-6 text-center text-sm font-normal transition-colors focus-visible:ring-2 focus-visible:outline-none",
            over && "border-primary bg-primary/5",
            // Not `disabled`: it still refuses a drop, which the browser would open in place of the page.
            locked ? "opacity-60" : "hover:border-muted-foreground/50 cursor-pointer",
          )}
          {...area}
        >
          {t("settings:file.dragDrop")}
          {accept && (
            <span className="mt-1 text-xs">{refusalText({ kind: "type", accept }, host)}</span>
          )}
          {maxSize && (
            <span className="mt-1 text-xs">
              {t("settings:file.maxSize", { size: formatBytes(most.size, locale) })}
            </span>
          )}
        </button>
      ) : (
        held.length < most.count && (
          <Button {...control} variant="outline" size="sm" className="self-start" disabled={locked}>
            {t("settings:file.addFile")}
          </Button>
        )
      )}
    </>
  );
}
