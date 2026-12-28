// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { MessageSquare } from "lucide-react";
import { describeExchange } from "../lib/run-conversation";
import { RunCountPill } from "./run-count-pill";

/** How many runs the exchange a line stands for holds (`describeExchange`). */
export function ExchangePill({ run }: { run: Parameters<typeof describeExchange>[0] }) {
  const { t } = useTranslation("agents");
  const exchange = describeExchange(run, t);
  if (!exchange) return null;
  const { counts, words } = exchange;
  return (
    <RunCountPill
      icon={MessageSquare}
      counts={counts}
      words={words}
      total={words.whole}
      beside="long"
    />
  );
}
