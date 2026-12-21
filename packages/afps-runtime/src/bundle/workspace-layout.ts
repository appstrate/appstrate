// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Workspace-relative (posix) directory where a runner materialises the skill
 * members of a bundle: `{workspace}/.pi/skills/<packageId>/`. Shared because
 * the prompt points the agent at it and the runner writes the files there:
 * both sides must agree on one value.
 */
export const PI_SKILLS_DIR = ".pi/skills";
