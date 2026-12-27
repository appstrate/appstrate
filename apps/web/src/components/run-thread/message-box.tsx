// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { FieldError } from "@appstrate/ui/components/field";
import { Textarea } from "@appstrate/ui/components/textarea";
import { cn } from "@appstrate/ui/cn";
import { THREAD_WIDTH_CLASS } from "@appstrate/ui/transcript/turn";
import { PendingButton } from "@/components/app-ui/pending-button";
import { useSendMessage } from "../../hooks/use-mutations";
import { usePackageDetail } from "../../hooks/use-packages";
import { usePermissions } from "../../hooks/use-permissions";
import { launchInput } from "../../lib/agent-input";
import { isAtRest, takesMessage } from "../../lib/exchange-message";
import { errorMessage } from "../../lib/mutation-error";
import { VERSION_DRAFT } from "../../lib/version-selector";
import { RunLaunchRecovery } from "../run-launch-recovery";
import { useMessageDraft } from "./thread-drafts";

/**
 * Where the reader goes on with an exchange of theirs (`isOwnExchange`) by a message in `field`, after
 * `run`, its last one: at the version `run` executed, when that version takes one as a text and asks
 * for nothing else. What was typed stays while a run goes, while it waits for an answer, and when a
 * launch is refused.
 */
export function MessageBox({
  run,
  field,
  agentName,
}: {
  run: EnrichedRun;
  field: string;
  agentName: string;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const { can } = usePermissions();
  const mayLaunch = can("agents:run");
  const { data: agent } = usePackageDetail("agent", run.packageId ?? undefined, {
    enabled: mayLaunch,
    version: run.version_ref,
  });
  const [message, setMessage] = useMessageDraft();
  const { send, error, ...launcher } = useSendMessage(run, field, { onSent: () => setMessage("") });

  const rests = isAtRest(run);
  if (!mayLaunch || !agent || !takesMessage(launchInput(agent.input), field)) return null;
  if (run.status === "input_required") return null;
  const empty = !message.trim();
  const submit = () => {
    if (!empty && rests && !launcher.isPending) send(message.trim());
  };
  return (
    <div className={cn("mx-auto px-4 pb-4", THREAD_WIDTH_CLASS)}>
      <form
        data-testid="exchange-message"
        className="border-border bg-card focus-within:ring-ring flex flex-col gap-2 rounded-lg border p-2 focus-within:ring-2"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Textarea
          aria-label={t("run.message.label", { agent: agentName })}
          placeholder={t("run.message.label", { agent: agentName })}
          rows={2}
          enterKeyHint="send"
          className="field-sizing-content max-h-60 min-h-14 resize-none border-0 bg-transparent px-2 focus-visible:ring-0 focus-visible:ring-offset-0"
          value={message}
          readOnly={launcher.isPending}
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey) return;
            // The key that confirms an IME composition is the IME's (Safari: 229).
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            submit();
          }}
        />
        <div className="flex flex-wrap items-center justify-end gap-2 pl-2">
          <p className="text-muted-foreground mr-auto min-w-0 text-xs">
            {!rests
              ? t("run.message.wait")
              : run.version_ref === VERSION_DRAFT
                ? t("run.question.draft")
                : null}
          </p>
          <PendingButton
            type="submit"
            size="sm"
            className="max-sm:h-10"
            pending={launcher.isPending}
            disabled={empty || !rests}
          >
            {t("chat:composer.send")}
          </PendingButton>
        </div>
        <FieldError className="px-2">
          {error && !launcher.isPending && !launcher.refusal ? errorMessage(error) : null}
        </FieldError>
      </form>
      {/* Outside the form: what its own forms submit would send the message. */}
      {run.packageId && (
        <RunLaunchRecovery
          launcher={launcher}
          packageId={run.packageId}
          integrationEntries={agent.dependencies.integrations}
        />
      )}
    </div>
  );
}
