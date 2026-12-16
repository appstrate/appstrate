// SPDX-License-Identifier: Apache-2.0

/**
 * The words of the session-less pages the API renders itself (the `/connect/start` and OAuth
 * callback popups). They read the SPA's own locale files, so a sentence the dashboard words by
 * refusal code (`apiError.<code>`) has one copy; the Dockerfile ships those two files for it.
 */

import type { Context } from "hono";
import en from "../../../web/src/locales/en/common.json";
import fr from "../../../web/src/locales/fr/common.json";
import { I18N_FALLBACK_LANGUAGE, I18N_SUPPORTED_LANGUAGES } from "../../../web/src/i18n-config.ts";

export type PopupLanguage = (typeof I18N_SUPPORTED_LANGUAGES)[number];
export type PopupKey = keyof typeof en & keyof typeof fr;

const BUNDLES: Record<PopupLanguage, Record<PopupKey, string>> = { fr, en };

/** The first language of an `Accept-Language` header the pages are written in, by descending `q`; French when none. */
export function popupLanguage(acceptLanguage: string | undefined): PopupLanguage {
  const ranked = (acceptLanguage ?? "")
    .split(",")
    .map((part, index) => {
      const [tag = "", ...params] = part.trim().split(";");
      const q = params.map((p) => /^\s*q=([\d.]+)\s*$/.exec(p)?.[1]).find((v) => v !== undefined);
      return { language: tag.trim().toLowerCase().split("-")[0], q: q ? Number(q) : 1, index };
    })
    .filter((entry) => entry.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);
  const supported: readonly string[] = I18N_SUPPORTED_LANGUAGES;
  const match = ranked.find(({ language }) => supported.includes(language ?? ""));
  return (match?.language as PopupLanguage | undefined) ?? I18N_FALLBACK_LANGUAGE;
}

/** The reader's language for this response, declared in `Vary` so no cache serves it to another reader. */
export function negotiatePopupLanguage(c: Context): PopupLanguage {
  c.header("Vary", "Accept-Language", { append: true });
  return popupLanguage(c.req.header("accept-language"));
}

/** `key` in `language`, its `{{name}}` placeholders filled from `vars`. */
export function popupText(
  language: PopupLanguage,
  key: PopupKey,
  vars: Record<string, string> = {},
): string {
  return BUNDLES[language][key].replace(/\{\{(\w+)\}\}/g, (_, name: string) => vars[name] ?? "");
}
