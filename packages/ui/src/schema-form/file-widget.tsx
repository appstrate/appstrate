// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/**
 * The file field of a form. Its value, the address of a file or a list of them, is the only truth for
 * those that are up; the field itself holds the others, each on its way or refused.
 */

import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { errorId, type WidgetProps } from "@rjsf/utils";
import type { FileFieldLimits } from "@appstrate/core/form";
import { cn } from "../cn.ts";
import { Button } from "../components/button.tsx";
import { ChosenFile } from "../files/chosen-file.tsx";
import { openPicker } from "../files/picker.ts";
import { boundsOf, judgeOf, limitsText, refusalText, type FileRefusal } from "../files/refusals.ts";
import { addressesIn, outcomeOf, unknownAt } from "../files/uploads.ts";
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
  const { multiple } = limits;

  const held = addressesIn(value);
  const [chosen, setChosen] = useState<readonly Chosen[]>([]);
  const closed = disabled || readonly;
  const locked = closed || chosen.some(({ refusal }) => !refusal);

  const root = useRef<HTMLDivElement>(null);
  /** As they stand when an upload ends, or when the field leaves the screen. */
  const now = useRef({ held, chosen });
  useLayoutEffect(() => {
    now.current = { held, chosen };
  });
  useEffect(() => () => now.current.chosen.forEach(({ stop }) => stop.abort()), []);

  const add = async (files: readonly File[]) => {
    // A picker may answer once its field has left the screen.
    if (files.length === 0 || !root.current) return;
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
        setChosen((all) => all.map((one) => (one === each ? { ...one, ...end } : one)));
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

  const full = held.length >= boundsOf(limits).count;
  const { over, area } = useFileDrop(locked || full ? null : add);
  const control = {
    id,
    type: "button",
    "aria-labelledby": `${id}-label ${id}`,
    "aria-describedby": rawErrors?.length ? errorId(id) : undefined,
    onClick: () => !locked && openPicker(limits, add),
  } as const;

  return (
    <div
      ref={root}
      role="group"
      aria-labelledby={`${id}-label`}
      className="flex flex-col gap-1.5"
      {...area}
    >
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
            // Not `disabled`, which would take the focus off it while its files go up.
            locked ? "opacity-60" : "hover:border-muted-foreground/50 cursor-pointer",
          )}
        >
          {t("settings:file.dragDrop")}
          {limitsText(limits, host).map((line) => (
            <span key={line} className="mt-1 text-xs">
              {line}
            </span>
          ))}
        </button>
      ) : (
        !full && (
          <Button {...control} variant="outline" size="sm" className="self-start" disabled={locked}>
            {t("settings:file.addFile")}
          </Button>
        )
      )}
    </div>
  );
}
