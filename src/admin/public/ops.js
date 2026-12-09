// Operations pages of the admin panel: status, product metrics, tokens and sessions, exports.
// Uses helpers from app.js through window.AdminKit at call time. Every value is escaped.
(function () {
  const K = () => window.AdminKit;
  const bytes = (v) => (v == null ? '—' : v < 1024 ? v + ' B' : v < 1048576 ? (v / 1024).toFixed(1) + ' KB' : (v / 1048576).toFixed(1) + ' MB');
  const dur = (s) => {
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return (d ? d + 'd ' : '') + (h ? h + 'h ' : '') + m + 'm';
  };
  const share = (v) => (v == null ? '<span class="muted">no data yet</span>' : Math.round(v * 1000) / 10 + '%');
  const row = (k, v) => `<dt>${K().esc(k)}</dt><dd>${v}</dd>`;

  async function status() {
    const { main, api, esc, fmtDate, fmtNum } = K();
    const s = await api('/status');
    main.innerHTML = `
      <h1>Status <span class="tag ${s.ok ? 'good' : 'bad'}">${s.ok ? 'healthy' : 'problem'}</span></h1>
      ${s.alerts.map((a) => `<div class="banner ${a.level}">${esc(a.message)}</div>`).join('')}
      ${s.warnings.map((w) => `<div class="banner">${esc(w)}</div>`).join('')}
      <div class="row">
        <div class="card"><h2>Service</h2><dl>
          ${row('Version', esc(s.version) + (s.release ? ' · release <code>' + esc(s.release) + '</code>' : ''))}
          ${row('Node / env', esc(s.node) + ' · ' + esc(s.env))}
          ${row('Started', esc(fmtDate(s.started_at)) + ' · up ' + esc(dur(s.uptime_s)))}
          ${row('Public URL', esc(s.public_base_url))}
          ${row('Memory', fmtNum(s.memory_mb.rss) + ' MB rss · ' + fmtNum(s.memory_mb.heap_used) + ' MB heap')}
          ${row('Live MCP sessions', fmtNum(s.sessions.mcp_live))}
          ${row('Admin sessions', fmtNum(s.sessions.admin_active))}
          ${row('Failed admin logins', fmtNum(s.admin.failures.recent_failures) + ' in 15 min <span class="muted small">(memory, reset on restart)</span>')}
        </dl></div>
        <div class="card"><h2>Database</h2><dl>
          ${row('File', '<code>' + esc(s.db.path) + '</code>')}
          ${row('Size / WAL', bytes(s.db.size_bytes) + ' / ' + bytes(s.db.wal_bytes))}
          ${row('Schema version', esc(s.db.schema_version))}
          ${row('Journal mode', esc(s.db.journal_mode))}
          ${row('Integrity (quick_check)', s.db.quick_check === 'ok' ? '<span class="tag good">ok</span>' : '<span class="tag bad">' + esc(s.db.quick_check) + '</span>')}
        </dl></div>
        <div class="card"><h2>Integrations</h2><dl>
          ${row('AI provider', esc(s.llm.provider) + (s.llm.is_mock ? ' <span class="tag warn">MOCK</span>' : ''))}
          ${row('Model', esc(s.llm.model))}
          ${row('Mailer', s.mailer === 'resend' ? '<span class="tag good">resend</span>' : '<span class="tag warn">dev console</span>')}
          ${row('Login methods', s.login_methods.map((m) => '<span class="tag">' + esc(m) + '</span>').join(' '))}
          ${row('Admin access', (s.admin.password_set ? 'password ' : '') + (s.admin.token_set ? 'token' : ''))}
        </dl></div>
        <div class="card"><h2>Rounds</h2><dl>
          ${row('Interval', s.rounds.interval_minutes ? s.rounds.interval_minutes + ' min' : 'manual / cron')}
          ${row('Last started', esc(fmtDate(s.rounds.last_started_at)) + (s.rounds.last_age_minutes != null ? ' · ' + s.rounds.last_age_minutes + ' min ago' : ''))}
          ${row('Last finished', esc(fmtDate(s.rounds.last_finished_at)))}
          ${row('Errors in last round', fmtNum(s.rounds.last_errors))}
          ${row('Running now', s.rounds.running ? 'yes' : 'no')}
        </dl></div>
      </div>
      <p class="muted small">Public liveness check for monitors: <code>GET /health</code>. Prometheus text (admin token required): <code>GET /admin/api/metrics</code>.</p>`;
  }

  async function metrics() {
    const { main, api, esc, fmtNum } = K();
    const [k, o] = await Promise.all([api('/kpis'), api('/overview')]);
    const f = o.funnel;
    const top = Math.max(1, f[0].count);
    const kpi = (label, v, hint) => `<div class="kpi"><div class="l">${esc(label)}</div><div class="v">${share(v)}</div><div class="muted small">${esc(hint)}</div></div>`;
    main.innerHTML = `
      <h1>Product metrics</h1>
      <p class="muted">Counted from real data. No targets are set: they make sense only after the first real numbers. <a href="/admin/api/export/funnel" class="small">Funnel CSV</a></p>
      <div class="card" style="margin-bottom:16px"><h2>Funnel</h2><div class="funnel">
        ${f.map((s, i) => `<div class="bar"><div class="fill" style="width:${Math.max(0.5, (s.count / top) * 100)}%"></div>
          <span>${esc(s.step)}: <b>${fmtNum(s.count)}</b>${i ? ` <span class="muted">(${s.of_previous == null ? '—' : Math.round(s.of_previous * 100) + '%'} of previous · ${s.of_first == null ? '—' : Math.round(s.of_first * 100) + '%'} of proposed)</span>` : ''}</span></div>`).join('')}
      </div><p class="muted small">"Met" means the contacts were opened by at least one side or a call summary exists. Feedback is optional and is not required for the step.</p></div>
      <div class="grid">
        ${kpi('Proposed → both confirmed', k.confirmed_of_proposed, 'confirmed / proposed')}
        ${kpi('Confirmed → contacts opened', k.contacts_opened_of_confirmed, 'met / confirmed')}
        ${kpi('Confirmed with feedback', k.feedback_of_confirmed, 'optional, not a target')}
        ${kpi('Useful among feedback', k.useful_of_feedback, k.counts.feedback.useful + ' useful of ' + (k.counts.feedback.useful + k.counts.feedback.not_useful + k.counts.feedback.no_show))}
        ${kpi('No-show among feedback', k.no_show_of_feedback, 'no_show / feedback')}
        ${kpi('Decisions made by the agent', k.agent_decisions_of_auto_approve, 'among people with auto_approve on (' + k.counts.auto_approve_decisions + ' decisions)')}
        ${kpi('Agent notes approved', k.notes_approved_of_proposed, 'approved / all proposed (' + k.counts.notes_total + ')')}
        ${kpi('Notes approved of decided', k.notes_approved_of_decided, 'approved / (approved + rejected)')}
        ${kpi('Came back after 7 days', k.returned_after_7d, 'of ' + k.returned_after_7d_base + ' people older than 7 days; approximate, only the last token use is stored')}
        <div class="kpi"><div class="l">Call summaries</div><div class="v">${fmtNum(k.calls.summaries)}</div><div class="muted small">${Object.entries(k.calls.jobs_by_status).map(([n2, c]) => esc(n2) + ' ' + c).join(' · ') || 'no requests yet'}; ${fmtNum(k.calls.transcripts_stored)} raw transcript(s) stored. Counters only, no text.</div></div>
      </div>`;
  }

  async function tokens(params) {
    const { main, api, post, esc, fmtDate, fmtNum, tokenState, empty, filterBar, bindFilter, route } = K();
    const qs = new URLSearchParams([...params.entries()].filter(([, v]) => v));
    const [t, s] = await Promise.all([api('/tokens?' + qs), api('/sessions')]);
    main.innerHTML = `
      <h1>Tokens &amp; sessions</h1>
      <p class="muted">Token values and hashes are never shown or exported. The id is the first 8 characters of the stored hash.</p>
      <div class="grid">
        <div class="kpi"><div class="l">Active tokens</div><div class="v">${fmtNum(t.totals.active)}</div></div>
        <div class="kpi"><div class="l">Revoked</div><div class="v">${fmtNum(t.totals.revoked)}</div></div>
        <div class="kpi"><div class="l">Expired</div><div class="v">${fmtNum(t.totals.expired)}</div><div class="muted small">${t.has_expiry_column ? '' : 'tokens have no expiry yet'}</div></div>
        <div class="kpi"><div class="l">Live MCP sessions</div><div class="v">${fmtNum(s.mcp_live_sessions)}</div><div class="muted small">in memory, reset on restart</div></div>
        <div class="kpi"><div class="l">Email codes, 24 h</div><div class="v">${fmtNum(s.email_codes_24h.sent)}</div><div class="muted small">${fmtNum(s.email_codes_24h.used)} used · ${fmtNum(s.email_codes_24h.locked)} locked</div></div>
        <div class="kpi"><div class="l">OAuth logins, 24 h</div><div class="v">${fmtNum(Object.values(s.oauth_logins_24h).reduce((a, b) => a + b, 0))}</div><div class="muted small">${Object.entries(s.oauth_logins_24h).map(([k, v]) => esc(k) + ' ' + v).join(' · ') || 'none'}</div></div>
      </div>
      ${filterBar([
        { name: 'state', label: 'any state', options: ['', 'active', 'revoked', 'expired'] },
        { name: 'user', label: 'user id', width: 170 },
      ], params, '#/tokens', 'tokens')}
      <div class="tablewrap" style="margin-bottom:20px">${
        t.tokens.length
          ? `<table><thead><tr><th>Id</th><th>User</th><th>State</th><th>Created</th><th>Last used</th><th>Expires</th><th></th></tr></thead><tbody>
          ${t.tokens.map((x) => `<tr><td><code>${esc(x.fingerprint)}</code></td>
            <td><a href="#/users/${esc(x.user_id)}">${esc(x.name || x.email || x.user_id)}</a></td><td>${tokenState(x.state)}</td>
            <td class="small">${esc(fmtDate(x.created_at))}</td><td class="small">${esc(fmtDate(x.last_used_at))}${x.idle_days != null ? ` <span class="muted">(${x.idle_days} d ago)</span>` : ''}</td>
            <td class="small">${esc(fmtDate(x.expires_at))}</td>
            <td>${x.state === 'active' ? `<button class="btn danger" data-revoke="${esc(x.fingerprint)}">Revoke…</button>` : ''}</td></tr>`).join('')}
          </tbody></table>`
          : empty('No tokens')
      }</div>
      <h2>Admin sessions</h2><div class="tablewrap">${
        s.admin_sessions.length
          ? `<table><thead><tr><th>Id</th><th>Created</th><th>Expires</th><th>State</th></tr></thead><tbody>${s.admin_sessions.map((a) => `<tr><td><code>${esc(a.fingerprint)}</code></td><td class="small">${esc(fmtDate(a.created_at))}</td><td class="small">${esc(fmtDate(a.expires_at))}</td><td>${tokenState(a.active ? 'active' : 'expired')}</td></tr>`).join('')}</tbody></table>`
          : empty('No admin sessions')
      }</div>`;
    bindFilter('#/tokens');
    main.querySelectorAll('[data-revoke]').forEach((b) =>
      b.addEventListener('click', async () => {
        const reason = prompt('Revoke this token? The agent must log in again. Reason?');
        if (!reason) return;
        try {
          await post(`/tokens/${encodeURIComponent(b.dataset.revoke)}/revoke`, { reason });
          route();
        } catch (e) {
          alert(e.message);
        }
      }),
    );
  }

  async function exportsPage() {
    const { main, esc } = K();
    const sets = [
      ['users', 'Users: id, email, name, role, company, reputation, status, prefs, logins'],
      ['matches', 'Matches: pair, score, agent and human decisions, timestamps (no private reasons)'],
      ['reports', 'Reports: reason, target, status'],
      ['llm', 'AI calls: model, latency, tokens, cost'],
      ['audit', 'Admin audit log'],
      ['tokens', 'Tokens: id, user, state, dates (no values)'],
      ['funnel', 'Funnel steps and conversion'],
    ];
    main.innerHTML = `<h1>Exports</h1>
      <p class="muted">CSV, UTF-8. Cells that start with = + - @ are prefixed with a quote so spreadsheets do not run them. Contact values and the private reasons for decisions are never exported. Every export is written to the audit log. Filters from each list page are applied to its export button.</p>
      <div class="tablewrap"><table><tbody>${sets.map(([k, d]) => `<tr><td><b>${esc(k)}</b></td><td>${esc(d)}</td><td><a class="btn" style="text-decoration:none" href="/admin/api/export/${k}">Download CSV</a></td></tr>`).join('')}</tbody></table></div>`;
  }

  window.AdminOps = { pages: { status, metrics, tokens, exports: exportsPage } };
})();
