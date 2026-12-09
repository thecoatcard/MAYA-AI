import { escapeHtml, type EmailPreviewData } from "../lib/emailPreview.js";
import { THEMES, type EmailFormat, type EmailTheme } from "../lib/emailRevise.js";

const FONT = "font-family:Arial,Helvetica,sans-serif;";

export const PROFESSIONAL_HTML = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;${FONT}"><tr><td style="padding:24px 20px;border-top:4px solid #4f46e5;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;"><tr><td style="font-size:15px;line-height:1.6;color:#222222;">
<p style="margin:0 0 14px;">Hi Priya,</p>
<p style="margin:0 0 14px;">Thanks for the walkthrough on Tuesday. Here is a short summary of what we agreed, so we are aligned before the launch review.</p>
<ul style="margin:0 0 14px;padding-left:20px;"><li>Launch date stays on <b style="color:#4f46e5;">12 December</b>.</li><li>Design freezes on 28 November; copy edits continue until 5 December.</li><li>I will send the revised budget by Friday.</li></ul>
<p style="margin:0 0 14px;">Could you confirm the Q4 numbers in the attached summary? If anything looks off, reply here and I will fix it today.</p>
<p style="margin:0;">Best regards,<br>Anand Shukla<br><span style="color:#666666;font-size:13px;">Product Lead, Coatcard</span></p>
</td></tr></table></td></tr></table>`;

export const CUSTOM_HTML = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef1f8;${FONT}"><tr><td align="center" style="padding:20px 10px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;background:#ffffff;border-radius:10px;overflow:hidden;">
<tr><td style="background:#4f46e5;padding:40px 28px;text-align:center;color:#ffffff;">
<div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;opacity:.8;">Coatcard Launch</div>
<h1 style="margin:10px 0 8px;font-size:28px;line-height:1.2;">Something new lands 12 December</h1>
<p style="margin:0 0 20px;font-size:15px;line-height:1.5;opacity:.9;">A faster way to turn conversations into finished decks, docs and reports.</p>
<a href="https://example.com/launch" style="display:inline-block;background:#ffffff;color:#4f46e5;font-weight:bold;text-decoration:none;padding:12px 26px;border-radius:999px;">Reserve your spot</a>
</td></tr>
<tr><td style="padding:24px 20px 8px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td width="50%" valign="top" style="padding:0 6px 0 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f7fd;border-radius:8px;"><tr><td style="padding:16px;">
<div style="font-size:16px;font-weight:bold;color:#1f2350;margin-bottom:6px;">Build in minutes</div>
<div style="font-size:13px;line-height:1.5;color:#555a78;">Describe what you need and get a polished first draft you can edit.</div></td></tr></table></td>
<td width="50%" valign="top" style="padding:0 0 0 6px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f7fd;border-radius:8px;"><tr><td style="padding:16px;">
<div style="font-size:16px;font-weight:bold;color:#1f2350;margin-bottom:6px;">Stays on your machine</div>
<div style="font-size:13px;line-height:1.5;color:#555a78;">Files are created locally. Nothing is sent without your approval.</div></td></tr></table></td>
</tr></table></td></tr>
<tr><td style="padding:20px 28px 28px;text-align:center;font-size:12px;line-height:1.6;color:#8a8fa8;border-top:1px solid #eceef6;">Coatcard, 1 Example Street, Pune<br>You are receiving this because you asked for launch updates. <a href="https://example.com/unsubscribe" style="color:#4f46e5;">Unsubscribe</a></td></tr>
</table></td></tr></table>`;

const PROFESSIONAL_TEXT = `Hi Priya,

Thanks for the walkthrough on Tuesday. Here is a short summary of what we agreed, so we are aligned before the launch review.

- Launch date stays on 12 December.
- Design freezes on 28 November; copy edits continue until 5 December.
- I will send the revised budget by Friday.

Could you confirm the Q4 numbers in the attached summary? If anything looks off, reply here and I will fix it today.

Best regards,
Anand Shukla
Product Lead, Coatcard`;

const CUSTOM_TEXT = `COATCARD LAUNCH
Something new lands 12 December

A faster way to turn conversations into finished decks, docs and reports.
Reserve your spot: https://example.com/launch

Build in minutes - describe what you need and get a polished first draft.
Stays on your machine - files are created locally; nothing is sent without approval.

Unsubscribe: https://example.com/unsubscribe`;

export type EmailStyle = "professional" | "custom" | "plain";

export function sampleEmail(style: EmailStyle): EmailPreviewData {
  const base = { kind: "email" as const, from: "Anand Shukla <anand@example.com>", to: "Priya Nair <priya@example.com>", cc: "team@example.com" };
  if (style === "custom") return { ...base, subject: "Launch day is 12 December", html: CUSTOM_HTML, text: CUSTOM_TEXT, attachments: [{ name: "launch-brief.pdf", size: 182400 }] };
  if (style === "plain") return { ...base, subject: "Notes from Tuesday", text: PROFESSIONAL_TEXT, attachments: [{ name: "q4-summary.xlsx", size: 20900 }] };
  return { ...base, subject: "Notes and next steps from Tuesday", html: PROFESSIONAL_HTML, text: PROFESSIONAL_TEXT, attachments: [{ name: "q4-summary.xlsx", size: 20900 }] };
}

const BASE_ACCENT = /#4f46e5/gi;
/** Mock-only recolouring: swap the sample accent colour. `accent` wins over `theme`. */
export function recolor(html: string, theme?: EmailTheme, accent?: string): string {
  const c = accent ?? THEMES.find((t) => t.id === theme)?.color;
  return c ? html.replace(BASE_ACCENT, c) : html;
}

export interface MockEmailState { base: EmailPreviewData; format: EmailFormat; theme?: EmailTheme; accent?: string; revision?: string }

/** Render the mock email for the current design and revision note. */
export function renderMockEmail(st: MockEmailState): EmailPreviewData {
  const sample = sampleEmail(st.format === "custom" ? "custom" : st.format === "plain" ? "plain" : "professional");
  const note = st.revision ? `[revised: ${st.revision}]` : "";
  const text = (note ? note + "\n\n" : "") + (st.format === "custom" ? CUSTOM_TEXT : PROFESSIONAL_TEXT);
  const html = sample.html ? (note ? `<p style="margin:0;padding:10px 20px;background:#fff8e1;color:#7a5b00;font:13px Arial,sans-serif;">${escapeHtml(note)}</p>` : "") + recolor(sample.html, st.theme, st.accent) : undefined;
  const subject = st.revision ? `[revised: ${st.revision.slice(0, 40)}] ${st.base.subject.replace(/^\[revised:[^\]]*\]\s*/, "")}` : st.base.subject;
  return { ...st.base, subject, text, html, attachments: sample.attachments };
}
