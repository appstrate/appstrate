// SPDX-License-Identifier: Apache-2.0

/**
 * What a model of unknown modalities (an alias, a custom model) is sent: images included. Kept
 * apart from the model binding, which reads the Pi SDK, because the chat composer reads it in the
 * browser.
 */
export const UNKNOWN_INPUT_MODALITIES = ["text", "image"] as const;
