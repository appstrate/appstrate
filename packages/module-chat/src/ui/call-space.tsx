// SPDX-License-Identifier: Apache-2.0

import { useChatHost } from "./runtime-context.ts";

/**
 * The space a tool call acted in (`outcomeSpaceOf`, the one its response names), named by the host. In a
 * thread column under 30rem (`@container/thread`, `thread.tsx`), or outside any thread column, a
 * line has no room for the name: the space's tile stands alone, the name in its title.
 */
export function CallSpace({ spaceId }: { spaceId: string | undefined }) {
  const { renderSpaces } = useChatHost();
  if (!spaceId) return null;
  return (
    <span className="text-muted-foreground flex max-w-40 min-w-0 shrink-0 items-center text-xs">
      <span className="hidden min-w-0 items-center @min-[30rem]/thread:flex">
        {renderSpaces([spaceId])}
      </span>
      <span className="flex items-center @min-[30rem]/thread:hidden">
        {renderSpaces([spaceId], { tilesOnly: true })}
      </span>
    </span>
  );
}
