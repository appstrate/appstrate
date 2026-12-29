// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { CheckIcon } from "lucide-react";
import { IntegrationIcon } from "../components/integration-icon.tsx";
import { ActivityLabel, ActivityLine } from "./activity-line.tsx";

/** That an integration was connected, in place of the message its card sent. */
export function ConnectedLine({
  icon,
  children,
}: {
  icon: string | null | undefined;
  children: ReactNode;
}) {
  return (
    <ActivityLine lead={<IntegrationIcon src={icon} className="size-4" />}>
      <ActivityLabel className="text-foreground">{children}</ActivityLabel>
      <CheckIcon aria-hidden className="text-primary size-3.5 shrink-0" />
    </ActivityLine>
  );
}
