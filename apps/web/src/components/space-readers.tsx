// SPDX-License-Identifier: Apache-2.0

/**
 * What an exchange with an agent says of who else reads it: its runs are its space's. Nothing in a
 * personal space, whose person alone reads them, nor while the space is unknown.
 */

import { UsersRound } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Tooltip, TooltipContent, TooltipTrigger } from "@appstrate/ui/components/tooltip";
import { useSpaces } from "../hooks/use-spaces";

function useReadersText(spaceId: string | null | undefined): string | null {
  const { t } = useTranslation("agents");
  const { data: spaces } = useSpaces();
  const space = spaces?.find(({ id }) => id === spaceId);
  return space && !space.personal ? t("conversation.readableIn", { space: space.name }) : null;
}

/** By the message box. */
export function SpaceReadersNote({ spaceId }: { spaceId: string | null | undefined }) {
  const text = useReadersText(spaceId);
  if (!text) return null;
  return (
    <p className="text-muted-foreground mt-2 flex items-center justify-center gap-1.5 text-xs">
      <UsersRound aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate" title={text}>
        {text}
      </span>
    </p>
  );
}

/** The same in the page's header, which stays when the box does not; it has none when narrow. */
export function SpaceReadersIcon({ spaceId }: { spaceId: string | null | undefined }) {
  const text = useReadersText(spaceId);
  if (!text) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            className="text-muted-foreground flex size-8 shrink-0 items-center justify-center @max-4xl/bar:hidden"
          />
        }
      >
        <UsersRound className="size-4" role="img" aria-label={text} />
      </TooltipTrigger>
      <TooltipContent side="bottom">{text}</TooltipContent>
    </Tooltip>
  );
}
