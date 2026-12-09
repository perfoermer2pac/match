/** Short HTML pages for the one-time profile confirmation link. Everything user-written is escaped. */

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function shell(title: string, body: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title>
<body style="font-family:system-ui,sans-serif;max-width:640px;margin:6vh auto;padding:0 16px;line-height:1.45;color:#111">
<h2>${esc(title)}</h2>${body}</body></html>`;
}

function value(v: unknown): string {
  if (Array.isArray(v)) {
    if (v.length === 0) return '<i>empty</i>';
    return `<ul>${v.map((x) => `<li>${typeof x === 'object' && x ? esc(Object.values(x).join(': ')) : esc(x)}</li>`).join('')}</ul>`;
  }
  if (v == null || v === '') return '<i>empty</i>';
  return esc(v);
}

function table(o: Record<string, unknown>): string {
  return `<table style="border-collapse:collapse;width:100%">${Object.entries(o)
    .map(([k, v]) => `<tr><td style="vertical-align:top;padding:4px 8px;color:#555;width:30%">${esc(k)}</td><td style="padding:4px 8px">${value(v)}</td></tr>`)
    .join('')}</table>`;
}

export function confirmPage(
  version: number,
  preview: { seen_by_candidates_before_intro: Record<string, unknown>; shown_only_after_both_confirm: Record<string, unknown>; private_never_shown: Record<string, unknown> },
): string {
  return shell(
    `0xLarp: approve your profile (version ${version})`,
    `<p>Your AI agent prepared this profile. Nothing is published until you approve it here.</p>
<h3>Other people see this on the anonymous card</h3>${table(preview.seen_by_candidates_before_intro)}
<h3>Shown only after you both confirm an intro</h3>${table(preview.shown_only_after_both_confirm)}
<h3>Private, used only for filtering</h3>${table(preview.private_never_shown)}
<p style="color:#555">Contacts are shared only after both people confirm. Social links are listed as given, not verified.</p>
<form method="post" style="margin-top:24px;display:flex;gap:12px">
<button name="action" value="approve" style="padding:10px 18px;font-size:16px">Approve this version</button>
<button name="action" value="reject" style="padding:10px 18px;font-size:16px">Reject</button>
</form>`,
  );
}

export function confirmResultPage(approved: boolean, version: number): string {
  return shell(
    approved ? '0xLarp: profile approved' : '0xLarp: profile rejected',
    approved
      ? `<p>Version ${version} is approved and will be used for matching. You can close this page and go back to your agent.</p>`
      : `<p>Version ${version} was rejected and will not be used. Tell your agent what to change.</p>`,
  );
}

export function linkErrorPage(reason: string): string {
  const msg: Record<string, string> = {
    unknown: 'This link is not valid.',
    used: 'This link was already used.',
    expired: 'This link expired. Ask your agent for a new one.',
    not_draft: 'This profile version is no longer waiting for approval.',
    bad_request: 'Unknown action.',
  };
  return shell('0xLarp: link not available', `<p>${esc(msg[reason] ?? msg.unknown)}</p>`);
}
