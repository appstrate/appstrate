// SPDX-License-Identifier: Apache-2.0

import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Bot, Check, ChevronsUpDown } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@appstrate/ui/components/command";
import { Popover, PopoverContent, PopoverTrigger } from "@appstrate/ui/components/popover";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { shouldAutofocusComposer } from "@appstrate/module-chat/composer-focus";
import { RecipientLineSkeleton } from "../../components/loading-skeletons";
import { PackageIcon } from "../../components/package-icon";
import { RetryAlert } from "../../components/retry-alert";
import { SpaceTilesOf, WorkingSpaceName } from "../../components/space-name";
import { useAllSpaces } from "../../hooks/use-scope";
import { useSpaceLabelOf } from "../../hooks/use-spaces";
import { matchesSearch } from "../../lib/strings";
import type { ChosenAgent, OfferedAgent, RecipientAgent } from "./use-recipients";

const ASSISTANT = "assistant";

/**
 * « À : », at the head of the box of a new conversation: whom it is for, and the list to choose
 * another. For the assistant it is drawn only once there is an agent to choose, or the agents could
 * not be read.
 */
export function RecipientLine({
  agents,
  pending,
  retry,
  current,
  arrived,
  disabled,
  onChoose,
}: {
  agents: readonly OfferedAgent[];
  pending: boolean;
  /** Reads the agents again, when that failed. */
  retry: (() => void) | null;
  /** `null`: the assistant. */
  current: ChosenAgent | null;
  /** The box is that of a recipient just chosen. */
  arrived: boolean;
  disabled?: boolean;
  onChoose: (agent: OfferedAgent | null) => void;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const spanning = useAllSpaces();
  const spaceLabel = useSpaceLabelOf();
  const trigger = useRef<HTMLButtonElement>(null);
  // Where the field does not take the focus by itself, it would bring up the keyboard.
  const onArrival = useEffectEvent(() => {
    if (arrived && !shouldAutofocusComposer()) trigger.current?.focus({ preventScroll: true });
  });
  useEffect(() => onArrival(), []);
  // Asked for again from the list, they are waited for there.
  if (!current && pending && !open) return <RecipientLineSkeleton />;
  if (!current && !pending && !retry && agents.length === 0) return null;

  const assistant = t("common:nav.assistant");
  const name = current?.name ?? assistant;
  const space = spanning && current ? spaceLabel(current.spaceId) : undefined;
  const choose = (agent: OfferedAgent | null) => {
    setOpen(false);
    setQuery("");
    onChoose(agent);
  };
  const row = (value: string, agent: OfferedAgent | null, icon: ReactNode, label: string) => {
    const chosen = value === (current?.packageId ?? ASSISTANT);
    return (
      <CommandItem
        key={value}
        value={value}
        aria-current={chosen || undefined}
        className="desktop-pointer:min-h-8 min-h-11"
        onSelect={() => choose(agent)}
      >
        {icon}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {spanning && agent && (
          <SpaceTilesOf spaceIds={agent.spaceIds} tilesOnly interactive={false} />
        )}
        <Check className={cn(!chosen && "opacity-0")} />
      </CommandItem>
    );
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            ref={trigger}
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-label={
              space ? t("recipient.namedIn", { name, space }) : t("recipient.named", { name })
            }
            className="desktop-pointer:h-8 h-11 max-w-full min-w-0 justify-start gap-2 self-start px-2 font-normal"
          />
        }
      >
        <span className="text-muted-foreground shrink-0">{t("recipient.to")}</span>
        {current ? <AgentIcon agent={current} /> : <Bot className="shrink-0" />}
        <span className="truncate">{name}</span>
        {current && <WorkingSpaceName spaceId={current.spaceId} className="shrink" />}
        <ChevronsUpDown className="shrink-0 opacity-50" />
      </PopoverTrigger>
      <PopoverContent className="w-80 max-w-[calc(100vw-2rem)] p-0" align="start">
        <Command
          label={t("recipient.search")}
          shouldFilter={false}
          defaultValue={current?.packageId ?? ASSISTANT}
        >
          <CommandInput
            value={query}
            onValueChange={setQuery}
            placeholder={t("recipient.search")}
          />
          <CommandList>
            {!pending && !retry && (
              <CommandEmpty className="px-4 py-6 text-center text-sm">
                {t("recipient.empty")}
              </CommandEmpty>
            )}
            <CommandGroup>
              {matchesSearch(query, [assistant]) && row(ASSISTANT, null, <Bot />, assistant)}
              {agents
                .filter((agent) => matchesSearch(query, [agent.name]))
                .map((agent) =>
                  row(agent.packageId, agent, <AgentIcon agent={agent} />, agent.name),
                )}
            </CommandGroup>
            {pending && (
              <div className="flex flex-col gap-1 p-1" aria-hidden>
                <Skeleton className="h-7 w-full" />
                <Skeleton className="h-7 w-full" />
              </div>
            )}
          </CommandList>
        </Command>
        {/* Outside the list, which takes Enter for its marked row. */}
        {retry && (
          <RetryAlert
            className="m-1 w-auto"
            message={t("catalogue.unavailable.agents")}
            onRetry={retry}
          />
        )}
      </PopoverContent>
    </Popover>
  );
}

function AgentIcon({ agent }: { agent: RecipientAgent }) {
  return (
    <PackageIcon
      type="agent"
      size="xs"
      id={agent.packageId}
      name={agent.name}
      icon={agent.icon}
      color={agent.color}
      className="shrink-0"
    />
  );
}
