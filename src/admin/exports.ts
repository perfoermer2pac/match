import { AppError } from '../errors.js';
import { toCsv } from './csv.js';
import type { OpsQueries } from './ops.js';
import type { AdminQueries } from './queries.js';

export const EXPORT_DATASETS = ['users', 'matches', 'reports', 'llm', 'audit', 'tokens', 'funnel'] as const;
export type ExportDataset = (typeof EXPORT_DATASETS)[number];

type Q = Record<string, string | undefined>;
const num = (v: string | undefined) => (v === undefined || v === '' ? undefined : Number(v));

/**
 * CSV exports for analysis. They carry the same filters as the matching list endpoints.
 * Never included: contact values, the private reasons agents gave for a decision, token values or hashes.
 */
export function exportDataset(name: string, q: AdminQueries, ops: OpsQueries, query: Q): { filename: string; csv: string } {
  const day = new Date().toISOString().slice(0, 10);
  const file = (d: string) => `0xlarp-${d}-${day}.csv`;
  switch (name as ExportDataset) {
    case 'users': {
      const rows = q
        .users({ q: query.q, status: query.status, limit: 5000, from: query.from, to: query.to, min_rep: num(query.min_rep), max_rep: num(query.max_rep), provider: query.provider })
        .users.map((u) => ({ ...u, approved_version: u.approval.version, human_approved_at: u.approval.human_approved_at, approved_via: u.approval.approved_via, draft_waiting: u.approval.draft_waiting, flagged: u.approval.flagged }));
      return {
        filename: file('users'),
        csv: toCsv(['id', 'email', 'name', 'role', 'company', 'created_at', 'reputation', 'suspended', 'has_profile', 'frequency', 'paused', 'auto_approve', 'min_relevance', 'notes_pending', 'matches', 'providers', 'deleted', 'approved_version', 'human_approved_at', 'approved_via', 'draft_waiting', 'flagged'], rows),
      };
    }
    case 'matches': {
      const rows = q
        .matches({ status: query.status, min_score: num(query.min_score), max_score: num(query.max_score), user: query.user, from: query.from, to: query.to, round: query.round, limit: 10000 })
        .matches.map((m) => ({
          id: m.id,
          round_id: m.round_id,
          status: m.status,
          ai_score: m.ai_score,
          ai_provider: m.ai_provider,
          user_a: m.a.id,
          user_b: m.b.id,
          agent_a: m.a.agent,
          agent_b: m.b.agent,
          agent_by_a: m.a.agent_by,
          agent_by_b: m.b.agent_by,
          human_a: m.a.human,
          human_b: m.b.human,
          human_by_a: m.a.human_by,
          human_by_b: m.b.human_by,
          created_at: m.created_at,
          mutual_at: m.mutual_at,
          confirmed_at: m.confirmed_at,
          contacts_opened_a: m.a.contacts_opened_at,
          contacts_opened_b: m.b.contacts_opened_at,
          expires_at: m.expires_at,
        }));
      return {
        filename: file('matches'),
        csv: toCsv(['id', 'round_id', 'status', 'ai_score', 'ai_provider', 'user_a', 'user_b', 'agent_a', 'agent_b', 'agent_by_a', 'agent_by_b', 'human_a', 'human_b', 'human_by_a', 'human_by_b', 'created_at', 'mutual_at', 'confirmed_at', 'contacts_opened_a', 'contacts_opened_b', 'expires_at'], rows),
      };
    }
    case 'reports': {
      const rows = q.reports(query.status || 'all').reports;
      return {
        filename: file('reports'),
        csv: toCsv(['id', 'status', 'reason', 'match_id', 'reporter_id', 'target_id', 'target_reputation', 'target_suspended', 'created_at', 'resolved_at', 'resolution'], rows),
      };
    }
    case 'llm': {
      const rows = q.llmCalls(20000, { status: query.status, kind: query.kind, model: query.model, from: query.from, to: query.to }).calls;
      return {
        filename: file('llm'),
        csv: toCsv(['id', 'created_at', 'kind', 'provider', 'model', 'status', 'latency_ms', 'prompt_tokens', 'completion_tokens', 'total_tokens', 'cost_usd', 'error'], rows),
      };
    }
    case 'audit': {
      const rows = q.audit(20000, { action: query.action, target: query.target, from: query.from, to: query.to }).entries;
      return { filename: file('audit'), csv: toCsv(['id', 'created_at', 'action', 'target_type', 'target_id', 'details'], rows) };
    }
    case 'tokens': {
      const rows = ops.tokens({ user: query.user, state: query.state, limit: 1000 }).tokens;
      return {
        filename: file('tokens'),
        csv: toCsv(['fingerprint', 'user_id', 'label', 'state', 'created_at', 'last_used_at', 'expires_at', 'revoked_at', 'idle_days'], rows),
      };
    }
    case 'funnel': {
      return { filename: file('funnel'), csv: toCsv(['key', 'step', 'count', 'of_previous', 'of_first', 'optional'], ops.funnel()) };
    }
    default:
      throw new AppError('not_found', `Unknown dataset. Available: ${EXPORT_DATASETS.join(', ')}`);
  }
}
