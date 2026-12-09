import { listTokens } from '../auth/tokens.js';
import { AppError } from '../errors.js';
import { iso, parseJson } from '../util.js';
import type { Network } from './network.js';

/**
 * Data export and account deletion (TZ 8.6 / stage 2, done early because it is cheap and needed
 * before any public launch). The export contains only the person's own data: for every match only
 * their own side (decisions, private reasons), never the other person's decision or reason.
 */
export function exportMyData(net: Network, userId: string) {
  net.hit(userId, 'export_my_data');
  const db = net.db;
  const now = net.clock();
  const u = db.prepare('SELECT id, email, reputation, created_at FROM users WHERE id = ?').get(userId) as any;
  const all = <T = any>(sql: string, ...a: unknown[]) => db.prepare(sql).all(...a) as T[];
  const matches = all('SELECT * FROM matches WHERE user_a = ? OR user_b = ? ORDER BY created_at', userId, userId).map((m: any) => {
    const s = m.user_a === userId ? 'a' : 'b';
    return {
      match_id: m.id,
      status: m.status,
      created_at: iso(m.created_at),
      relevance: m.ai_score,
      relevance_for_you: m[`score_${s}`],
      you_get: m[`gets_${s}`],
      your_evaluation: m[`eval_${s}`],
      your_private_reason: m[`reason_${s}`],
      your_confirmation: m[`confirm_${s}`],
      contacts_opened_at: iso(m[`contacts_opened_${s}`]),
    };
  });
  const matchIds = matches.map((m) => m.match_id);
  const summaries = matchIds.length
    ? all(`SELECT match_id, summary, key_points, agreements, next_steps, created_at FROM call_summaries WHERE match_id IN (${matchIds.map(() => '?').join(',')})`, ...matchIds).map((s: any) => ({
        ...s,
        key_points: parseJson(s.key_points, []),
        agreements: parseJson(s.agreements, []),
        next_steps: parseJson(s.next_steps, []),
        created_at: iso(s.created_at),
      }))
    : [];
  return {
    exported_at: iso(now),
    account: { user_id: u.id, email: u.email, reputation: u.reputation, created_at: iso(u.created_at) },
    logins: all('SELECT provider, handle, created_at FROM identities WHERE user_id = ?', userId).map((i: any) => ({ ...i, created_at: iso(i.created_at) })),
    api_tokens: listTokens(db, userId, now),
    profile: net.getProfile(userId),
    profile_versions: all('SELECT version, status, data, created_at, decided_at, decided_via FROM profile_snapshots WHERE user_id = ? ORDER BY version', userId).map((s: any) => ({
      ...s,
      data: parseJson(s.data, null),
      created_at: iso(s.created_at),
      decided_at: iso(s.decided_at),
    })),
    contacts: net.getContactsOf(userId),
    meeting_prefs: net.getPrefs(userId),
    agent_notes: all('SELECT id, text, status, created_at, decided_at FROM agent_notes WHERE user_id = ? ORDER BY created_at', userId).map((n: any) => ({
      ...n,
      created_at: iso(n.created_at),
      decided_at: iso(n.decided_at),
    })),
    matches,
    feedback_given: all('SELECT match_id, rating, comment, created_at FROM feedback WHERE user_id = ?', userId).map((f: any) => ({ ...f, created_at: iso(f.created_at) })),
    blocks_made: all('SELECT created_at FROM blocks WHERE blocker_id = ?', userId).length,
    reports_made: all('SELECT match_id, reason, created_at FROM reports WHERE reporter_id = ?', userId).map((r: any) => ({ ...r, created_at: iso(r.created_at) })),
    call_summaries: summaries,
  };
}

/**
 * Deletes the account: profile and all its versions, contacts, settings, notes, login methods, tokens,
 * call transcripts and summaries of the person's matches. Open matches are closed (the other side is
 * not told why). Kept: anonymous match rows (other people's history and reputation stay consistent),
 * reports and blocks (moderation and safety of others), rate counters.
 */
export function deleteAccount(net: Network, userId: string, confirm: string) {
  if (confirm !== 'DELETE') throw new AppError('confirm_required', 'Pass confirm: "DELETE" after your human explicitly asked to delete the account. This cannot be undone.');
  const db = net.db;
  const now = net.clock();
  db.transaction(() => {
    db.prepare(
      `UPDATE matches SET status = 'closed', closed_reason = 'account_deleted' WHERE status IN ('proposed', 'mutual') AND (user_a = ? OR user_b = ?)`,
    ).run(userId, userId);
    const ids = (db.prepare('SELECT id FROM matches WHERE user_a = ? OR user_b = ?').all(userId, userId) as { id: string }[]).map((r) => r.id);
    for (const id of ids) {
      db.prepare('DELETE FROM call_transcripts WHERE match_id = ?').run(id);
      db.prepare('DELETE FROM call_summaries WHERE match_id = ?').run(id);
      db.prepare(`UPDATE call_jobs SET status = 'deleted', updated_at = ? WHERE match_id = ? AND status <> 'deleted'`).run(now, id);
      db.prepare(`UPDATE matches SET reason_a = CASE WHEN user_a = ? THEN NULL ELSE reason_a END, reason_b = CASE WHEN user_b = ? THEN NULL ELSE reason_b END WHERE id = ?`).run(userId, userId, id);
    }
    db.prepare('UPDATE feedback SET comment = NULL WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM approval_links WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM profile_snapshots WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM profiles WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM contacts WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM meeting_prefs WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM pair_scores WHERE user_lo = ? OR user_hi = ?').run(userId, userId);
    db.prepare('DELETE FROM agent_notes WHERE user_id = ?').run(userId);
    // One-time login codes are keyed by email: remove them while the email is still known (before users.email is cleared).
    const emails = new Set<string>();
    const own = db.prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email: string | null } | undefined;
    if (own?.email) emails.add(own.email.toLowerCase());
    for (const r of db.prepare(`SELECT provider_user_id FROM identities WHERE user_id = ? AND provider = 'email'`).all(userId) as { provider_user_id: string }[]) emails.add(r.provider_user_id.toLowerCase());
    for (const e of emails) db.prepare('DELETE FROM email_otps WHERE lower(email) = ?').run(e);
    db.prepare('DELETE FROM identities WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM api_tokens WHERE user_id = ?').run(userId);
    db.prepare('UPDATE oauth_logins SET token_plain = NULL WHERE user_id = ?').run(userId);
    db.prepare('UPDATE users SET email = NULL, deleted_at = ? WHERE id = ?').run(now, userId);
  })();
  return { deleted: true, note: 'The account and its data are deleted. Any API token of this account no longer works.' };
}
