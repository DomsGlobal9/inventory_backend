import { BRAND, button, esc, label, shell } from './brand';
import type { Rendered } from './onboarding';

/** Forgot password. The subject names the apps, because POS sends its own mail for its own password. */
export function passwordResetEmail(input: {
  base: string;
  recipientName: string;
  email: string;
  links: { shopName: string | null; url: string }[];
}): Rendered {
  const { links } = input;
  const several = links.length > 1;
  const shopOf = (l: { shopName: string | null }) => l.shopName || 'Your shop';
  const once = `${several ? 'Each link' : 'The link'} works once, for 30 minutes.`;
  const after = 'When you save a new password, every phone and computer signed in with this login is signed out. Sign in there again with the new one.';
  const pos = 'POS and the Boutique app have their own passwords. This does not change them.';
  const notYou = 'If you did not ask for this, ignore this email. Your password stays the same.';

  const body = `
<div>Choose a new password for <b style="color:${BRAND.ink};word-break:break-all">${esc(input.email)}</b>${several ? '. This email has a login in more than one shop, so there is a link for each' : ''}.</div>
${links.map(l => `${several ? `<div style="margin-top:18px">${label(shopOf(l))}</div>` : ''}${button(l.url, 'Choose a new password')}`).join('')}
<div style="font-size:13px;color:${BRAND.muted};text-align:center;margin-bottom:18px">${once}</div>
<div style="font-size:14px;margin-bottom:10px">${after}</div>
<div style="font-size:14px;color:${BRAND.muted};margin-bottom:12px">${pos}</div>`;

  return {
    subject: 'ScaleEzy Inventory and CRM password',
    html: shell({
      base: input.base,
      preheader: `Choose a new password. ${once}`,
      title: 'Choose a new password',
      subtitle: several ? 'Inventory and CRM' : `${shopOf(links[0])} · Inventory and CRM`,
      body,
      footer: notYou
    }),
    text: [
      `Hi ${input.recipientName},`,
      '',
      `Choose a new password for ${input.email}:`,
      '',
      ...links.flatMap(l => [several ? `${shopOf(l)}: ${l.url}` : l.url, '']),
      once, '', after, '', pos, '', notYou
    ].join('\n')
  };
}
