// SPDX-License-Identifier: Apache-2.0

/** A run that finished after the turn that launched it: its status, its page, what it published. */

import { FileIcon, InfoIcon } from "lucide-react";
import type { RunNotice } from "../run-notice.ts";
import { fileActivation } from "./file-activation.ts";
import { runStatusLineKey } from "./run-events.ts";
import { useChatHost } from "./runtime-context.ts";

export function RunNoticeBlock({ notice }: { notice: RunNotice }) {
  const { t, openFile, formatBytes, runHref } = useChatHost();
  const href = notice.packageId
    ? runHref(notice.packageId, notice.runId, notice.spaceId)
    : undefined;
  return (
    <div className="my-2 flex min-w-0 gap-2 text-sm" role="status">
      <InfoIcon aria-hidden className="text-muted-foreground mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <p>
          {t("turn.notice.run", { status: t(runStatusLineKey(notice.status)) })}
          {href ? (
            <>
              {" "}
              <a href={href} className="underline underline-offset-2">
                {t("turn.notice.run.open")}
              </a>
            </>
          ) : null}
        </p>
        {notice.files.length > 0 ? (
          <>
            <ul className="flex flex-col gap-1">
              {notice.files.map((file) => {
                const { onActivate, label } = fileActivation(
                  { id: file.id, name: file.name, spaceId: notice.spaceId },
                  openFile,
                  t,
                );
                return (
                  <li key={file.id} className="flex min-w-0 items-center gap-1.5">
                    <FileIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
                    <button
                      type="button"
                      onClick={onActivate}
                      aria-label={label}
                      className="min-w-0 truncate text-left underline-offset-2 hover:underline"
                    >
                      {file.name || t("file.unnamed")}
                    </button>
                    <span className="text-muted-foreground shrink-0 text-xs">
                      {formatBytes(file.size)}
                    </span>
                  </li>
                );
              })}
            </ul>
            <p className="text-muted-foreground text-xs">{t("turn.notice.run.resume")}</p>
          </>
        ) : null}
      </div>
    </div>
  );
}
