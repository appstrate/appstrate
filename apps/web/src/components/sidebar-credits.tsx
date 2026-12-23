// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { Coins } from "lucide-react";
import { SidebarGroup } from "@appstrate/ui/components/sidebar";
import { useCanReach } from "../hooks/use-can-reach";
import { useBilling } from "../hooks/use-billing";
import { UsageBar } from "./usage-bar";
import { formatNumber } from "../lib/format-number";
import { USAGE_WARN } from "../lib/usage-severity";
import { useOrgPath } from "../hooks/use-scope";

/** The organization's credit gauge, above the profile once usage reaches the warning threshold. */
export function SidebarCredits() {
  const { t } = useTranslation();
  // The gauge links to the billing tab: fetched and drawn only where that tab
  // opens (the billing module loaded and `billing:read` granted).
  const billingHref = useOrgPath()("settings/billing");
  const shown = useCanReach()(billingHref);
  const { data: billing } = useBilling({ enabled: shown });

  // No placeholder while billing is read: most of the time the gauge would not follow it.
  if (!billing || billing.usage_percent < USAGE_WARN) return null;

  return (
    <SidebarGroup>
      <Link to={billingHref} className="block rounded-md px-2 py-2">
        <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
          <span className="text-sidebar-foreground/70 flex items-center gap-1.5">
            <Coins className="size-3.5" />
            {t("nav.credits")}
          </span>
          <span className="text-sidebar-foreground font-medium tabular-nums">
            {formatNumber(billing.credits_used)} / {formatNumber(billing.credit_quota)}
          </span>
        </div>
        <UsageBar
          percent={billing.usage_percent}
          label={t("nav.credits")}
          className="bg-sidebar-border h-1.5"
        />
      </Link>
    </SidebarGroup>
  );
}
