// SPDX-License-Identifier: Apache-2.0

import { CheckIcon } from "lucide-react";
import { IntegrationIcon } from "../components/integration-icon.tsx";
import { ActivityLabel, ActivityLine } from "./activity-line.tsx";
import { connectedSentence } from "./sentence-with-name.tsx";
import type { UserPart } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

type Resume = Omit<Extract<UserPart, { type: "integration_resumed" }>, "type">;

/** That an integration was connected, in place of the message its card sent. */
export function ConnectedLine({ resume }: { resume: Resume }) {
  const { t } = useTranscriptText();
  return (
    <ActivityLine lead={<IntegrationIcon src={resume.icon} className="size-4" />}>
      <ActivityLabel className="text-foreground">{connectedSentence(t, resume)}</ActivityLabel>
      <CheckIcon aria-hidden className="text-primary size-3.5 shrink-0" />
    </ActivityLine>
  );
}
