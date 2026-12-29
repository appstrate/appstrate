// SPDX-License-Identifier: Apache-2.0

/** The call `?call=` names, open over « Appels »: its facts, and the agent's action it was made for. */

import { useTranslation } from "react-i18next";
import { Link, useSearchParams } from "react-router";
import { ArrowUpRight } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { useIntegrationCall, type IntegrationCall } from "../../hooks/use-integration-usage";
import { IN_PLACE, useRunPageLink, useTraceLink } from "../../hooks/use-run-page-href";
import { useCallAction } from "../../hooks/use-run-transcript";
import { useUrlModalTarget } from "../../hooks/use-url-modal";
import { toolText } from "../../lib/integration-calls";
import { CALL_PARAM } from "../../lib/usage-view";
import { CallDetail } from "../call-detail";
import { DetailSheet } from "../detail-sheet";
import { ErrorState } from "../page-states";

const keyOf = (call: IntegrationCall) => String(call.id);

export function CallPanel({
  packageId,
  rows,
}: {
  packageId: string;
  /** The loaded calls: the open one is drawn from them at once. */
  rows: readonly IntegrationCall[];
}) {
  const { t } = useTranslation("settings");
  const value = useSearchParams()[0].get(CALL_PARAM);
  const id = value !== null && /^[1-9]\d{0,14}$/.test(value) ? Number(value) : null;
  // Read by itself: the list drops a row its refetch pushes to a page not loaded.
  const read = useIntegrationCall(packageId, id);
  const call = read.data ?? rows.find((row) => row.id === id);
  const settled = id === null || read.data === null;
  const { target, close } = useUrlModalTarget(
    CALL_PARAM,
    call ? [call] : settled ? [] : undefined,
    keyOf,
  );
  const failure = call ? null : read.error;
  return (
    <DetailSheet
      open={target !== undefined || failure !== null}
      onClose={close}
      title={target ? toolText(target) : t("integration.usage.call.title")}
      actions={target && <RunLink call={target} />}
    >
      {target && <CallPanelBody call={target} />}
      {failure && <ErrorState error={failure} compact />}
    </DetailSheet>
  );
}

export function CallPanelBody({ call }: { call: IntegrationCall }) {
  return <CallDetail calls={[call]} action={useCallAction(call)} />;
}

/** The run the call was made in: its page, or the action's line of its Trace once it is read. */
export function RunLink({ call }: { call: IntegrationCall }) {
  const { t } = useTranslation("settings");
  const pageOf = useRunPageLink();
  const lineOf = useTraceLink();
  const action = useCallAction(call);
  const run = call.runId && {
    id: call.runId,
    packageId: call.agent_package_id,
    spaceId: call.spaceId,
  };
  const href = run && ((action?.state === "read" && lineOf(run, action.item)) || pageOf(run));
  if (!href) return null;
  return (
    <Button variant="outline" size="sm" render={<Link to={href} state={IN_PLACE} />}>
      <ArrowUpRight />
      {t("integration.usage.call.viewInRun")}
    </Button>
  );
}
