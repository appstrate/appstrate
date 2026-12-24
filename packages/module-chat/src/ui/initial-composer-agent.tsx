// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState, type RefObject } from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { ledByAgent } from "./agent-prompt-part.ts";
import { CatalogueReadNotice } from "./catalogue-read-notice.tsx";
import { namesAgent } from "./directive-send.ts";
import { useChatHost } from "./runtime-context.ts";
import { useChatCommands, useKnownAgent } from "./use-chat-commands.ts";

/** The agent a new conversation opens on, as the host names it. */
export interface InitialAgent {
  packageId: string;
  spaceId: string;
}

/**
 * Puts the agent handed to a new conversation at the head of what its composer holds, once
 * (`seededRef`), as soon as the commands list names it. Meanwhile the composer is the person's: what
 * they typed stays, and an agent they chose themselves is kept instead. Draws why nothing came: the
 * list does not offer the agent, or could not be read.
 */
export function InitialComposerAgent({
  agent,
  seededRef,
}: {
  agent: InitialAgent;
  seededRef: RefObject<boolean>;
}) {
  const { t } = useChatHost();
  const aui = useAui();
  const commands = useChatCommands(true);
  const known = useKnownAgent(agent);
  const editing = useAuiState((s) => s.composer.isEditing);
  const unread = commands.data?.unavailable?.includes("agents") ?? false;
  // Final: a later read that names the agent must not write into a message being composed.
  const [absent, setAbsent] = useState(false);
  if (!absent && !known && commands.isSuccess && !commands.isFetching && !unread) setAbsent(true);

  useEffect(() => {
    if (!known || absent || !editing || seededRef.current) return;
    seededRef.current = true;
    const { text } = aui.composer.getState();
    if (!namesAgent(text)) aui.composer.setText(ledByAgent(text, known), { origin: "user" });
  }, [aui, known, absent, editing, seededRef]);

  return (
    <>
      <div role="status" className="empty:hidden">
        {absent ? (
          <Alert role={undefined} variant="warning" size="sm">
            <AlertDescription>{t("composer.agentUnavailable")}</AlertDescription>
          </Alert>
        ) : null}
      </div>
      {!known && !absent && (
        <CatalogueReadNotice
          sources={unread ? ["agents"] : undefined}
          failed={commands.isError}
          retry={() => void commands.refetch()}
          busy={commands.isFetching}
        />
      )}
    </>
  );
}
