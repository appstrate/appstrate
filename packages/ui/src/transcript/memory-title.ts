// SPDX-License-Identifier: Apache-2.0

/**
 * The title a keyed memory reads under. The one key the platform names in its instructions
 * (`apps/api/src/services/chat-messages/rules.ts`) is worded; any other is its writer's own word.
 */
export function memoryTitle(key: string, t: (key: string) => string): string {
  return key === "preferences" ? t("memory.preferences") : key;
}
