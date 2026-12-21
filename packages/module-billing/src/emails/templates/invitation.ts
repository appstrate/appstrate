// SPDX-License-Identifier: Apache-2.0

import { escapeHtml } from "@appstrate/core/html";
import { orgRoleLabels, type EmailPropsMap, type RenderedEmail } from "@appstrate/emails";
import { ctaButton, interpolate, wrapBillingLayout } from "../layout.ts";

const strings = {
  fr: {
    subject: "Invitation à rejoindre {orgName} sur Appstrate",
    heading: "Vous êtes invité",
    body: '{inviterName} vous invite à rejoindre <strong style="color:#1a1a1a;">{orgName}</strong> en tant que <strong style="color:#1a1a1a;">{role}</strong>.',
    button: "Accepter l'invitation",
    fallback: "Ou copiez ce lien dans votre navigateur :",
    footer: "Ce lien expire dans 7 jours.",
  },
  en: {
    subject: "Invitation to join {orgName} on Appstrate",
    heading: "You are invited",
    body: '{inviterName} invites you to join <strong style="color:#1a1a1a;">{orgName}</strong> as <strong style="color:#1a1a1a;">{role}</strong>.',
    button: "Accept the invitation",
    fallback: "Or copy this link into your browser:",
    footer: "This link expires in 7 days.",
  },
} as const;

export function renderBillingInvitationEmail(props: EmailPropsMap["invitation"]): RenderedEmail {
  const { inviteUrl, orgName, inviterName, role, locale } = props;
  const s = strings[locale] ?? strings.fr;

  const safeOrgName = escapeHtml(orgName);
  const safeInviterName = escapeHtml(inviterName);
  const safeRole = escapeHtml((orgRoleLabels[locale] ?? orgRoleLabels.fr)[role]);
  const vars = { orgName: safeOrgName, inviterName: safeInviterName, role: safeRole };

  const subject = interpolate(s.subject, { orgName }).replace(/[\r\n]/g, "");

  const content = `
<h1 style="margin:0 0 16px;font-size:22px;font-weight:600;color:#1a1a1a;">${s.heading}</h1>
<p style="margin:0 0 8px;font-size:15px;line-height:1.6;color:#525252;">${interpolate(s.body, vars)}</p>
${ctaButton(s.button, inviteUrl)}
<p style="margin:0 0 4px;font-size:13px;color:#737373;">${s.fallback}</p>
<p style="margin:0;font-size:13px;word-break:break-all;"><a href="${inviteUrl}" style="color:#6d28d9;">${escapeHtml(inviteUrl)}</a></p>`;

  return {
    subject,
    html: wrapBillingLayout({ locale, content, footer: s.footer }),
  };
}
