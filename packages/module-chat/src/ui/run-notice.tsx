// SPDX-License-Identifier: Apache-2.0

/**
 * What the conversation is told with no message: a run that finished after the turn that launched it
 * (its status, its page, what it published), or proposed changes of settings the person answered.
 */

import { FileIcon, InfoIcon } from "lucide-react";
import type {
  NoMessageReason,
  ProposalNotice,
  RunNotice,
} from "@appstrate/shared-types/chat/run-notice";
import { formatBytes } from "@appstrate/core/format";
import { Button } from "@appstrate/ui/components/button";
import { fileActivation } from "./file-activation.ts";
import { IntegrationSentence } from "./required-integration.tsx";
import { useChatHost } from "./runtime-context.ts";

/** Literal keys: the locale scan finds a key only where it is written whole. */
const REASON_KEYS = {
  author_left: "turn.notice.reason.authorLeft",
  chat_not_allowed: "turn.notice.reason.chatNotAllowed",
  no_model: "turn.notice.reason.noModel",
  usage_refused: "turn.notice.reason.usageRefused",
  integration_unavailable: "turn.notice.reason.integrationUnavailable",
  too_many: "turn.notice.reason.tooMany",
} satisfies Record<NonNullable<NoMessageReason["reason"]>, string>;

/** Why no message was opened; nothing when nothing refused one. */
function NoMessageLine({ reason, integration }: NoMessageReason) {
  const { t, assistantSettings } = useChatHost();
  if (!reason) return null;
  if (!integration) return <p>{t(REASON_KEYS[reason])}</p>;
  return (
    <p>
      <IntegrationSentence sentence={REASON_KEYS[reason]} integration={integration} />
      {assistantSettings ? (
        <>
          {" "}
          <Button
            variant="link"
            className="text-foreground h-auto p-0 font-normal underline"
            render={assistantSettings}
          >
            {t("composer.assistantSettings")}
          </Button>
        </>
      ) : null}
    </p>
  );
}

export function ProposalNoticeBlock({ notice }: { notice: ProposalNotice }) {
  const { t } = useChatHost();
  return (
    <div className="my-2 flex min-w-0 gap-2 text-sm" role="status">
      <InfoIcon aria-hidden className="text-muted-foreground mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <p>{t("turn.notice.proposal")}</p>
        <NoMessageLine {...notice} />
        <p className="text-muted-foreground text-xs">{t("turn.notice.proposal.resume")}</p>
      </div>
    </div>
  );
}

export function RunNoticeBlock({ notice }: { notice: RunNotice }) {
  const { t, lang, openFile, runHref } = useChatHost();
  const href = notice.packageId
    ? runHref(notice.packageId, notice.runId, notice.spaceId)
    : undefined;
  return (
    <div className="my-2 flex min-w-0 gap-2 text-sm" role="status">
      <InfoIcon aria-hidden className="text-muted-foreground mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <p>
          {t("turn.notice.run", { status: t(`common:status.${notice.status}`) })}
          {href ? (
            <>
              {" "}
              <a href={href} className="underline underline-offset-2">
                {t("turn.notice.run.open")}
              </a>
            </>
          ) : null}
        </p>
        <NoMessageLine {...notice} />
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
                      {formatBytes(file.size, lang)}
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
