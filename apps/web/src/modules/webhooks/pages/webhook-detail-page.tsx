// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useParams } from "react-router-dom";
import { Badge } from "@appstrate/ui/components/badge";
import { ResourceErrorState } from "@/components/page-states";
import { DetailTabPanel, DetailTabs, UnderlineTabList } from "@/components/detail-tabs";
import { UnderlineTabsSkeleton, Waiting } from "@/components/loading-skeletons";
import { SettingsPageBadges } from "@/components/settings/settings-page-actions";
import { usePageBreadcrumb } from "@/hooks/use-page-breadcrumb";
import { useStudioPath } from "@/hooks/use-scope";
import { useTabWithHash } from "@/hooks/use-tab-with-hash";
import { isQueryInFlight } from "@/lib/query-state";
import {
  WebhookDeliveriesTab,
  WebhookDeliverySkeleton,
} from "../components/webhook-deliveries-tab";
import { WebhookSettingsTab } from "../components/webhook-settings-tab";
import { useWebhook } from "../hooks/use-webhooks";

const WEBHOOK_TABS = ["deliveries", "settings"] as const;

/** The tab bar's box and the first tab's cards under it (the deliveries), while the webhook is read. */
function WebhookDetailSkeleton() {
  return (
    <Waiting>
      <UnderlineTabsSkeleton count={WEBHOOK_TABS.length} />
      <div className="flex flex-col gap-2">
        {Array.from({ length: 3 }, (_, i) => (
          <WebhookDeliverySkeleton key={i} />
        ))}
      </div>
    </Waiting>
  );
}

/**
 * One webhook, under the settings' Webhooks page: its URL is the settings heading (through the
 * crumb it appends), its status pills sit beside it.
 */
export function WebhookDetailPage() {
  const { t } = useTranslation(["settings", "common"]);
  const { id } = useParams<{ id: string }>();
  const query = useWebhook(id!);
  const { data: webhook, error } = query;

  const [tab, setTab] = useTabWithHash(WEBHOOK_TABS, "deliveries");
  const studioPath = useStudioPath();
  // The settings heading shows the last crumb: the webhook's URL under its list.
  usePageBreadcrumb(
    webhook
      ? [
          { label: t("settings:webhooks.pageTitle"), href: studioPath("settings/webhooks") },
          { label: webhook.url },
        ]
      : [],
  );

  if (isQueryInFlight(query)) return <WebhookDetailSkeleton />;
  if (error || !webhook) return <ResourceErrorState error={error} />;

  return (
    <div>
      <SettingsPageBadges>
        {webhook.level === "org" && <Badge variant="outline">{t("settings:source.org")}</Badge>}
        <Badge variant={webhook.enabled ? "success" : "secondary"}>
          {webhook.enabled
            ? t("settings:catalogue.filter.active")
            : t("settings:webhooks.inactive")}
        </Badge>
      </SettingsPageBadges>

      {/* The tabs sit under the page's heading, on a rule of their own. */}
      <DetailTabs value={tab} onChange={setTab}>
        <div className="mb-6 shadow-[inset_0_-1px_0_0_var(--color-border)]">
          <UnderlineTabList
            tabs={[
              { value: "deliveries", label: t("settings:webhooks.deliveries") },
              { value: "settings", label: t("settings:webhooks.settings") },
            ]}
          />
        </div>
        <DetailTabPanel value="deliveries">
          <WebhookDeliveriesTab webhookId={id!} />
        </DetailTabPanel>
        <DetailTabPanel value="settings">
          <WebhookSettingsTab key={webhook.id} webhook={webhook} />
        </DetailTabPanel>
      </DetailTabs>
    </div>
  );
}
