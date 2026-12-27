// SPDX-License-Identifier: Apache-2.0

import type { BreadcrumbEntry } from "@/stores/breadcrumb-store";

/** The chat's trail, one segment: the conversation's name, a slot while it loads, else "Chat". */
export function chatTrailEntries(
  chat: string,
  title: string | null,
  loading: boolean,
): BreadcrumbEntry[] {
  if (title !== null) return [{ label: title }];
  return loading ? [{ label: "", slot: true }] : [{ label: chat }];
}
