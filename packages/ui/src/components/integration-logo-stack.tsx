// SPDX-License-Identifier: Apache-2.0

import { cn } from "../cn.ts";
import { IntegrationIcon } from "./integration-icon.tsx";
import { LabelledTileStack, NamedTileStack } from "./named-tile-stack.tsx";
import { Skeleton } from "./skeleton.tsx";
import { STACK_TILE, TileStack } from "./tile-stack.tsx";
import { useUiLabels } from "./ui-labels.ts";

/** An integration as the stack names and draws it: its manifest `icon`, null when none. */
interface StackedIntegration {
  id: string;
  name: string;
  icon: string | null;
}

/**
 * The integrations an agent uses, the way a list names spaces ({@link NamedTileStack}): their
 * logos stacked, the first one's name, the others counted as « +N » with every name in its
 * tooltip, one a line. With `tilesOnly`, for a line with no room for a name (a chat's panel, a
 * run's line in the thread), the logos alone ({@link LabelledTileStack}), the names in a tooltip
 * over the stack. The tile is a space tile's ({@link STACK_TILE}), filled by the logo on its white
 * ground (`IntegrationIcon`), clipped to the tile's corners. One named in `inactive` (a required
 * integration not active in the space, which refuses the launch) is dimmed and said so. Nothing
 * when the agent uses none. The one stack every surface draws an agent's integrations with.
 */
export function IntegrationLogoStack({
  integrations,
  inactive,
  tilesOnly = false,
}: {
  integrations: readonly StackedIntegration[];
  inactive?: readonly string[];
  /** The logos alone, then « +N »: for a line with no room for a name. */
  tilesOnly?: boolean;
}) {
  const labels = useUiLabels();
  if (integrations.length === 0) return null;
  const isInactive = (id: string) => inactive?.includes(id) ?? false;
  const named = integrations.map((integration) => ({
    id: integration.id,
    text: isInactive(integration.id)
      ? labels.integrationInactive(integration.name)
      : integration.name,
  }));
  const label = labels.integrationsNamed(named.map((n) => n.text).join(", "));
  const renderLogo = (integration: StackedIntegration, className: string) => (
    <span
      data-testid="integration-logo"
      // A hairline drawn over the logo's edge (an outline paints above the content): a logo's white
      // ground on a white card would otherwise have no edge, and the stacked tiles would run together.
      className={cn(
        "flex shrink-0 overflow-hidden outline -outline-offset-1 outline-black/10",
        STACK_TILE,
        className,
      )}
    >
      <IntegrationIcon
        src={integration.icon}
        className={cn("size-4 rounded-none", isInactive(integration.id) && "opacity-40 grayscale")}
        padding="p-px"
        fallbackClassName="size-3"
      />
    </span>
  );
  // One name a line: an agent may use more integrations than a line holds.
  const list = (
    <>
      <p className="font-medium">{labels.integrations}</p>
      <ul>
        {named.map((entry) => (
          <li key={entry.id}>{entry.text}</li>
        ))}
      </ul>
    </>
  );
  if (!tilesOnly) {
    const lead = integrations[0]!;
    return (
      <NamedTileStack
        items={integrations}
        keyOf={(integration) => integration.id}
        render={renderLogo}
        tileClass={STACK_TILE}
        name={lead.name}
        nameTitle={named[0]!.text}
        others={integrations.length - 1}
        othersLabel={label}
        othersContent={list}
        testId="integration-stack"
        tilesTestId="integration-logo-stack"
      />
    );
  }
  return (
    <LabelledTileStack
      items={integrations}
      keyOf={(integration) => integration.id}
      render={renderLogo}
      tileClass={STACK_TILE}
      label={label}
      content={list}
      testId="integration-logo-stack"
    />
  );
}

/** {@link IntegrationLogoStack}'s tiles while its list loads: three, overlapping as the logos do. */
export function IntegrationLogoStackSkeleton() {
  return (
    <TileStack
      items={["a", "b", "c"]}
      keyOf={(key) => key}
      render={(_, className) => <Skeleton className={cn(STACK_TILE, className)} />}
      tileClass={STACK_TILE}
    />
  );
}
