// SPDX-License-Identifier: Apache-2.0

import { escapeHtml } from "@appstrate/core/html";
import type { EmailPropsMap, OrgRole, RenderedEmail, SupportedLocale } from "../types.ts";

const strings = {
  fr: {
    subject: "Invitation à rejoindre {orgName}",
    body: "{inviterName} vous invite à rejoindre l'organisation {orgName} avec le rôle « {role} ».",
    cta: "Accepter l'invitation :",
    footer: "Ce lien expire dans 7 jours.",
  },
  en: {
    subject: "Invitation to join {orgName}",
    body: "{inviterName} invites you to join {orgName} with the role “{role}”.",
    cta: "Accept the invitation:",
    footer: "This link expires in 7 days.",
  },
} satisfies Record<SupportedLocale, Record<string, string>>;

// Same wording and casing as the role names the dashboard shows.
export const orgRoleLabels = {
  fr: {
    owner: "Propriétaire",
    admin: "Administrateur",
    member: "Utilisateur standard",
    guest: "Invité",
  },
  en: {
    owner: "Owner",
    admin: "Administrator",
    member: "Standard user",
    guest: "Guest",
  },
} satisfies Record<SupportedLocale, Record<OrgRole, string>>;

function interpolate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => vars[key] ?? `{${key}}`);
}

export function renderInvitationEmail(props: EmailPropsMap["invitation"]): RenderedEmail {
  const { inviteUrl, orgName, inviterName, role, locale } = props;
  const s = strings[locale] ?? strings.fr;

  const vars = {
    orgName: escapeHtml(orgName),
    inviterName: escapeHtml(inviterName),
    role: escapeHtml((orgRoleLabels[locale] ?? orgRoleLabels.fr)[role]),
  };

  const subject = interpolate(s.subject, { orgName }).replace(/[\r\n]/g, "");

  const html = `<p>${interpolate(s.body, vars)}</p>
<p>${s.cta} <a href="${escapeHtml(inviteUrl)}">${escapeHtml(inviteUrl)}</a></p>
<p>${s.footer}</p>`;

  return { subject, html };
}
