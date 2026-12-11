// SPDX-License-Identifier: Apache-2.0

import { useBreadcrumb, type BreadcrumbEntry } from "../stores/breadcrumb-store";

/** A page's own trail. */
export function usePageBreadcrumb(entries: BreadcrumbEntry[]) {
  useBreadcrumb(entries);
}
