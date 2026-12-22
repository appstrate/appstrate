// SPDX-License-Identifier: Apache-2.0

/**
 * "What can this assistant do for me": the caller's role and a verdict per chat
 * act (`useChatAccess`), on the panel's access page. Lives in the SHELL
 * (everything it reads is host state). A role preview (`X-View-As`) needs no
 * logic here: `/api/orgs` and `/api/spaces` already answer AS the persona; the
 * summary only marks it. The verdicts judge the spaces the conversation acts in, not the working
 * space the shell happens to stand in: every space the chat acts in, or the origin space alone for
 * a limited conversation, as the turn does. The role line names the working space while one is
 * selected; in « Tous les espaces » it names the organization role, and the conversation's origin
 * space by name (`accessStanding`). In « Tous les espaces » each granted row stacks the tiles of the
 * spaces granting it, named in a tooltip; with a space selected the rows name none.
 */

import { useTranslation } from "react-i18next";
import { CheckIcon, EyeIcon, ShieldIcon, XIcon } from "lucide-react";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { cn } from "@appstrate/ui/cn";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { SpaceTilesOf } from "../../components/space-name";
import { useViewAs } from "../../stores/view-as-store";
import type { ResolvedChatCapability } from "./chat-access";
import { useChatAccess, type ConversationScope } from "./use-chat-access";

export function ChatAccessSummary({
  conversation,
}: {
  conversation: ConversationScope | null | undefined;
}) {
  const { t } = useTranslation("chat");
  const access = useChatAccess(conversation);
  const spanning = useSpansSpaces();
  const persona = useViewAs();
  if (!access) return <Skeleton className="h-64 w-full rounded-md" />;
  const { standing, capabilities } = access;
  const RoleIcon = persona ? EyeIcon : ShieldIcon;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2 text-sm">
        <RoleIcon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
        <span className="min-w-0 truncate font-medium">{standing.headline}</span>
      </div>
      <ChatCapabilityList capabilities={capabilities} namesSpaces={spanning} />
      <p className="text-muted-foreground border-t pt-3 text-xs">
        {t(standing.line.key, standing.line.params)}
      </p>
      {persona ? (
        <p className="text-muted-foreground text-xs">{t("context.access.previewing")}</p>
      ) : null}
    </div>
  );
}

/** One item per capability with the verdict INSIDE it; the icon is `aria-hidden`, the spoken verdict follows the label. */
export function ChatCapabilityList({
  capabilities,
  namesSpaces = false,
}: {
  capabilities: readonly ResolvedChatCapability[];
  /** « Tous les espaces »: a granted row names the spaces granting it. */
  namesSpaces?: boolean;
}) {
  const { t } = useTranslation(["chat"]);
  return (
    <ul className="flex flex-col gap-2">
      {capabilities.map((capability) => {
        const granted = capability.verdict === "granted";
        return (
          <li key={capability.id} className="flex items-center gap-2 text-sm">
            {granted ? (
              <CheckIcon aria-hidden="true" className="text-success size-4 shrink-0" />
            ) : (
              <XIcon aria-hidden="true" className="text-muted-foreground/60 size-4 shrink-0" />
            )}
            <span
              className={cn(granted ? "text-foreground" : "text-muted-foreground line-through")}
            >
              {t(`chat:${capability.labelKey}`)}
            </span>
            <span className="sr-only">
              {", "}
              {t(granted ? "chat:context.access.granted" : "chat:context.access.denied")}
            </span>
            {namesSpaces && granted && (
              <SpaceTilesOf spaceIds={capability.spaceIds} tilesOnly className="ml-auto" />
            )}
          </li>
        );
      })}
    </ul>
  );
}
