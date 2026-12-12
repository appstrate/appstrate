// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus, Webhook } from "lucide-react";
import { useWebhooks } from "../hooks/use-webhooks";
import { EmptyState, EmptyStateAction } from "@/components/page-states";
import { DataTable } from "@/components/data-table";
import { SettingsPageActions } from "@/components/settings/settings-page-actions";
import type { MenuAction } from "@/lib/menu-action";
import { useWebhookColumns } from "../components/webhook-columns";
import { WebhookCreateModal } from "../components/webhook-create-modal";
import { usePermissions } from "@/hooks/use-permissions";
import { useStudioPath } from "@/hooks/use-scope";
import { webhookResource } from "@/lib/webhook-permissions";

export function WebhooksPage() {
  const { t } = useTranslation(["settings", "common"]);
  const [creating, setCreating] = useState(false);
  const { can } = usePermissions();
  const studioPath = useStudioPath();

  const { data: webhooks, isLoading, error } = useWebhooks();
  const columns = useWebhookColumns();

  // One grant per level (`webhooks` in the space, `org-webhooks` across the
  // org); the modal offers the levels the caller holds.
  const createLevels = (["space", "org"] as const).filter((level) =>
    can(`${webhookResource(level)}:write`),
  );
  const create: MenuAction = {
    id: "create",
    icon: Plus,
    label: t("settings:webhooks.createTitle"),
    onSelect: () => setCreating(true),
    hidden: createLevels.length === 0,
  };

  return (
    <div>
      <SettingsPageActions primary={create} />

      <DataTable
        tableId="webhooks"
        label={t("settings:webhooks.pageTitle")}
        columns={columns}
        rows={webhooks ?? []}
        rowKey={(wh) => wh.id}
        rowHref={(wh) => studioPath(`settings/webhooks/${wh.id}`)}
        rowLabel={(wh) => wh.url}
        isLoading={isLoading}
        failure={error}
        empty={
          <EmptyState message={t("settings:webhooks.empty")} icon={Webhook} compact>
            <EmptyStateAction action={create} />
          </EmptyState>
        }
      />

      {creating && !create.hidden && (
        <WebhookCreateModal levels={createLevels} onClose={() => setCreating(false)} />
      )}
    </div>
  );
}
