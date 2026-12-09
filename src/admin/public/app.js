// Agent Net admin SPA: vanilla JS, hash routes, all data from /admin/api. Every value is escaped.
(function () {
  const main = document.getElementById('main');

  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmtDate = (s) => (s ? new Date(s).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—');
  const fmtNum = (v) => (v == null ? '—' : Number(v).toLocaleString('en-US'));
  const fmtUsd = (v) => (v == null ? 'unknown' : '$' + Number(v).toFixed(v < 0.01 ? 6 : 4));
  const pct = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '—');
  const yn = (v, by) => {
    if (v == null) return '<span class="tag">pending</span>';
    const t = v === 'yes' ? 'good' : 'bad';
    return `<span class="tag ${t}">${esc(v)}</span>${by ? ` <span class="muted small">${esc(by)}</span>` : ''}`;
  };
  const statusTag = (s) => {
    const cls = { confirmed: 'good', mutual: 'blue', proposed: 'warn', closed: '', expired: '', blocked: 'bad', open: 'warn', dismissed: '', approved: 'good', draft: 'warn', rejected: 'bad', superseded: '', replaced: '', done: 'good', refused: 'bad', awaiting_consent: 'warn', ready: 'blue', processing: 'blue', withdrawn: '', deleted: '' }[s] ?? '';
    return `<span class="tag ${cls}">${esc(s)}</span>`;
  };
  /** Filter form from a field list; the same query string feeds the page, the API and the CSV export link. */
  function filterBar(fields, params, hashBase, exportName) {
    const input = (f) => {
      if (f.options) return `<select name="${f.name}" title="${esc(f.label)}">${f.options.map((o) => `<option value="${esc(o)}" ${params.get(f.name) === o ? 'selected' : ''}>${esc(o || f.label)}</option>`).join('')}</select>`;
      return `<input name="${f.name}" type="${f.type || 'text'}" ${f.step ? `step="${f.step}"` : ''} placeholder="${esc(f.label)}" title="${esc(f.label)}" value="${esc(params.get(f.name) || '')}" style="width:${f.width || 130}px">`;
    };
    const qs = new URLSearchParams([...params.entries()].filter(([, v]) => v));
    return `<form class="filters" id="f">${fields.map(input).join('')}<button class="btn">Filter</button>
      ${exportName ? `<a class="btn" style="text-decoration:none" href="/admin/api/export/${exportName}?${esc(qs)}" title="CSV with the current filters. The export is written to the audit log.">Export CSV</a>` : ''}</form>`;
  }
  function bindFilter(hashBase) {
    document.getElementById('f').addEventListener('submit', (e) => {
      e.preventDefault();
      location.hash = hashBase + '?' + new URLSearchParams([...new FormData(e.target).entries()].filter(([, v]) => v));
    });
  }
  const tokenState = (st) => `<span class="tag ${st === 'active' ? 'good' : st === 'revoked' ? 'bad' : ''}">${esc(st)}</span>`;
  const approvalTag = (a) =>
    (a.human_approved_at ? `<span class="tag good">v${esc(a.version)} · ${esc(a.approved_via)}</span>` : '<span class="tag">none</span>') +
    (a.draft_waiting ? ' <span class="tag warn">draft waiting</span>' : '') +
    (a.flagged ? ' <span class="tag bad">flags</span>' : '');
  const flagList = (f) => (f ? Object.entries(f).map(([field, codes]) => `<span class="tag warn">${esc(field)}: ${esc([].concat(codes).join(', '))}</span>`).join(' ') : '<span class="muted">none</span>');
  const empty = (text) => `<div class="empty">${esc(text)}</div>`;

  async function api(path, opts) {
    const res = await fetch('/admin/api' + path, {
      credentials: 'same-origin',
      headers: opts && opts.body ? { 'Content-Type': 'application/json' } : {},
      ...opts,
    });
    if (res.status === 401) {
      location.href = '/admin/login';
      throw new Error('unauthorized');
    }
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.error || 'HTTP ' + res.status);
    return data;
  }
  const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });

  // ---------- pages ----------

  async function dashboard() {
    const [o, ts] = await Promise.all([api('/overview'), api('/timeseries?days=30')]);
    const k = (label, value, sub) => `<div class="kpi"><div class="l">${esc(label)}</div><div class="v">${value}</div>${sub ? `<div class="muted small">${sub}</div>` : ''}</div>`;
    const f = o.funnel;
    const top = Math.max(1, f[0].count);
    main.innerHTML = `
      <h1>Dashboard</h1>
      ${(o.alerts || []).map((a) => `<div class="banner ${a.level}">${esc(a.message)}</div>`).join('')}
      ${o.llm.is_mock ? '<div class="banner">AI provider is MOCK (no real AI). Set OPENROUTER_API_KEY for real matching.</div>' : ''}
      <div class="grid">
        ${k('Registered users', fmtNum(o.users.total), `${fmtNum(o.users.with_profile)} with profile`)}
        ${k('Active (not paused)', fmtNum(o.users.active), `${fmtNum(o.users.paused)} paused · ${fmtNum(o.users.suspended)} suspended`)}
        ${k('Profiles approved by a human', fmtNum(o.profiles.approved), `${fmtNum(o.profiles.drafts_waiting)} draft(s) waiting · ${o.profiles.flagged ? `<a href="#/flags">${fmtNum(o.profiles.flagged)} with soft flags</a>` : '0 flagged'}`)}
        ${k('Pending agent notes', fmtNum(o.notes.pending), `${fmtNum(o.notes.approved)} approved`)}
        ${k('Rounds run', fmtNum(o.rounds.total), o.rounds.last_at ? 'last ' + esc(fmtDate(o.rounds.last_at)) : 'none yet')}
        ${k('Candidates generated', fmtNum(o.matches.candidates))}
        ${k('Mutual (both agents yes)', fmtNum(o.matches.both_agents_yes))}
        ${k('Intros confirmed', fmtNum(o.matches.confirmed))}
        ${k('Contacts opened', fmtNum(o.matches.contacts_opened))}
        ${k('Feedback', `${fmtNum(o.feedback.useful)} / ${fmtNum(o.feedback.not_useful)} / ${fmtNum(o.feedback.no_show)}`, 'useful / not useful / no-show')}
        ${k('Reports open', fmtNum(o.moderation.reports_open), `${fmtNum(o.moderation.reports_total)} total · ${fmtNum(o.moderation.blocks)} blocks`)}
        ${k('auto_approve on', fmtNum(o.users.auto_approve), `decisions: ${fmtNum(o.matches.decisions.by_human)} human · ${fmtNum(o.matches.decisions.by_agent)} agent`)}
        ${k('LLM calls', fmtNum(o.llm.calls), `${fmtNum(o.llm.errors)} errors · avg ${o.llm.avg_latency_ms == null ? '—' : fmtNum(o.llm.avg_latency_ms) + ' ms'}`)}
        ${k('LLM tokens', fmtNum(o.llm.total_tokens), o.llm.total_tokens == null ? 'not reported' : `${fmtNum(o.llm.prompt_tokens)} in · ${fmtNum(o.llm.completion_tokens)} out`)}
        ${k('LLM cost (reported)', esc(fmtUsd(o.llm.cost_usd)), o.llm.calls_without_cost ? `${fmtNum(o.llm.calls_without_cost)} calls without cost data` : 'from provider usage')}
      </div>
      <div class="row">
        <div class="card"><h2>Conversion funnel</h2><div class="funnel">
          ${f.map((s, i) => `<div class="bar"><div class="fill" style="width:${Math.max(0.5, (s.count / top) * 100)}%"></div>
            <span>${esc(s.step)}: <b>${fmtNum(s.count)}</b>${i ? ` <span class="muted">(${pct(s.count, f[i - 1].count)} of previous)</span>` : ''}</span></div>`).join('')}
        </div></div>
        <div class="card"><h2>AI relevance scores (all candidates, scale 0–${o.score_scale || 1})</h2><div id="c-hist"></div></div>
      </div>
      <div class="row">
        <div class="card"><h2>Activity, last 30 days</h2><div id="c-activity"></div></div>
        <div class="card"><h2>New users & LLM calls, last 30 days</h2><div id="c-users"></div></div>
      </div>
      <div class="card"><h2>Matches by status</h2>
        ${Object.keys(o.matches.by_status).length ? Object.entries(o.matches.by_status).map(([s, c]) => `${statusTag(s)} ${fmtNum(c)}`).join(' &nbsp; ') : empty('No matches yet')}
        <p class="muted small">AI provider: ${esc(o.llm.provider)}. Models used: ${o.llm.models.length ? o.llm.models.map((m) => esc(m.model) + ' (' + fmtNum(m.calls) + ')').join(', ') : 'none yet'}.</p>
      </div>`;
    if (o.matches.candidates) Charts.bars(document.getElementById('c-hist'), o.score_histogram.map((x) => ({ label: String(x.from), value: x.count })));
    else document.getElementById('c-hist').innerHTML = empty('No candidates yet');
    Charts.line(document.getElementById('c-activity'), ts.labels, [
      { name: 'Candidates', values: ts.candidates },
      { name: 'Mutual', values: ts.mutual },
      { name: 'Confirmed', values: ts.confirmed },
      { name: 'Rounds', values: ts.rounds },
    ]);
    Charts.line(document.getElementById('c-users'), ts.labels, [
      { name: 'New users', values: ts.users },
      { name: 'LLM calls', values: ts.llm_calls },
    ]);
  }

  async function users(params) {
    const qs = new URLSearchParams([...params.entries()].filter(([, v]) => v));
    const d = await api('/users?' + qs);
    main.innerHTML = `
      <h1>Users <span class="muted small">${fmtNum(d.total)}</span></h1>
      ${filterBar([
        { name: 'q', label: 'Search name, email, role, company, id', width: 300 },
        { name: 'status', label: 'any status', options: ['', 'active', 'paused', 'suspended', 'no_profile', 'auto_approve', 'draft_waiting', 'not_approved', 'flagged', 'deleted'] },
        { name: 'provider', label: 'any login', options: ['', 'email', 'github', 'google', 'x'] },
        { name: 'from', label: 'joined from', type: 'date' },
        { name: 'to', label: 'joined to', type: 'date' },
        { name: 'min_rep', label: 'min reputation', type: 'number', step: '0.05', width: 120 },
        { name: 'max_rep', label: 'max reputation', type: 'number', step: '0.05', width: 120 },
      ], params, '#/users', 'users')}
      <div class="tablewrap">${
        d.users.length
          ? `<table><thead><tr><th>Name</th><th>Role / company</th><th>Email</th><th>Logins</th><th>Frequency</th><th>min_rel</th><th>auto</th><th>Rep.</th><th>Matches</th><th>Status</th><th>Profile approval</th><th>Joined</th></tr></thead><tbody>
          ${d.users.map((u) => `<tr class="click" data-href="#/users/${esc(u.id)}">
            <td>${u.name ? esc(u.name) : '<span class="muted">no profile</span>'}${u.notes_pending ? ' <span class="tag warn">note pending</span>' : ''}</td>
            <td>${esc(u.role || '')}<div class="muted small">${esc(u.company || '')}</div></td>
            <td>${esc(u.email || '—')}</td><td>${u.providers.map((p) => `<span class="tag">${esc(p)}</span>`).join(' ')}</td>
            <td>${esc(u.frequency || '—')}</td><td>${u.min_relevance ?? '—'}</td><td>${u.auto_approve ? '<span class="tag blue">on</span>' : 'off'}</td>
            <td class="score">${Number(u.reputation).toFixed(2)}</td><td>${fmtNum(u.matches)}</td>
            <td>${u.deleted ? '<span class="tag bad">deleted</span>' : u.suspended ? '<span class="tag bad">suspended</span>' : u.paused ? '<span class="tag">paused</span>' : u.has_profile ? '<span class="tag good">active</span>' : '<span class="tag">incomplete</span>'}</td>
            <td>${approvalTag(u.approval)}</td>
            <td class="small">${esc(fmtDate(u.created_at))}</td></tr>`).join('')}
          </tbody></table>`
          : empty('No users match this filter')
      }</div>`;
    bindFilter('#/users');
  }

  function list(items) {
    return items && items.length ? `<ul class="plain">${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : '<span class="muted">—</span>';
  }

  function matchTable(ms, opts) {
    if (!ms.length) return empty('No matches');
    return `<table><thead><tr><th>Pair</th><th>Score</th><th>Explanation</th><th>Agent A</th><th>Agent B</th><th>Human A</th><th>Human B</th><th>Status</th><th>Created / expires</th></tr></thead><tbody>
      ${ms.map((m) => `<tr>
        <td><a href="#/users/${esc(m.a.id)}">${esc(m.a.name || m.a.id)}</a><div class="muted small">${esc(m.a.role || '')}</div>
            <a href="#/users/${esc(m.b.id)}">${esc(m.b.name || m.b.id)}</a><div class="muted small">${esc(m.b.role || '')}</div></td>
        <td class="score">${Math.round(Number(m.ai_score))}</td>
        <td class="expl">${esc(m.summary)}${opts && opts.full ? `<div class="muted small">A gets: ${esc(m.a.gets)}<br>B gets: ${esc(m.b.gets)}</div>` : ''}
          <div class="muted small">${esc(m.ai_provider)}</div></td>
        <td>${yn(m.a.agent, m.a.agent_by)}${m.a.reason ? `<div class="muted small">${esc(m.a.reason)}</div>` : ''}</td>
        <td>${yn(m.b.agent, m.b.agent_by)}${m.b.reason ? `<div class="muted small">${esc(m.b.reason)}</div>` : ''}</td>
        <td>${yn(m.a.human, m.a.human_by)}${m.a.contacts_opened_at ? '<div class="muted small">contacts opened</div>' : ''}</td>
        <td>${yn(m.b.human, m.b.human_by)}${m.b.contacts_opened_at ? '<div class="muted small">contacts opened</div>' : ''}</td>
        <td>${statusTag(m.status)}</td>
        <td class="small">${esc(fmtDate(m.created_at))}<div class="muted">exp ${esc(fmtDate(m.expires_at))}</div></td></tr>`).join('')}
      </tbody></table>`;
  }

  async function userDetail(id) {
    const u = await api('/users/' + encodeURIComponent(id));
    const p = u.profile;
    const pr = u.prefs;
    const pending = u.notes.find((n) => n.status === 'pending');
    main.innerHTML = `
      <p><a href="#/users">← Users</a></p>
      <h1>${esc(p ? p.name : u.email || u.id)} ${u.deleted_at ? '<span class="tag bad">deleted</span>' : ''}${u.suspended_at ? '<span class="tag bad">suspended</span>' : ''}</h1>
      <div class="row">
        <div class="card"><h2>Profile</h2>${
          p
            ? `<dl>
            <dt>Role</dt><dd>${esc(p.role)}</dd><dt>Company</dt><dd>${esc(p.company || '—')}</dd>
            <dt>Что могу (offers)</dt><dd>${list(p.offers)}</dd>
            <dt>Что ищу (seeks)</dt><dd>${list(p.seeks)}</dd>
            <dt>Agent note</dt><dd>${p.agent_note ? `<div class="note">${esc(p.agent_note)}</div>` : '<span class="muted">none approved</span>'}</dd>
            <dt>Pending note</dt><dd>${pending ? `<div class="note">${esc(pending.text)}</div><span class="muted small">${pending.word_count} words · ${esc(fmtDate(pending.created_at))}</span>` : '<span class="muted">—</span>'}</dd>
            <dt>Topics</dt><dd>${(p.topics || []).map((t) => `<span class="tag">${esc(t)}</span>`).join(' ') || '—'}</dd>
            <dt>Language / tz</dt><dd>${esc(p.language)} · ${esc(p.timezone)}</dd>
            <dt>Social links</dt><dd>${p.social_links.length ? p.social_links.map((l) => `${esc(l.network)}: ${esc(l.handle_or_url)}`).join('<br>') : '—'} <span class="muted small">(not verified)</span></dd>
            <dt>Past jobs</dt><dd>${list(p.past_jobs)}</dd>
            <dt>Exclusions</dt><dd>${list(p.exclusions)}</dd>
            <dt>Contacts shared</dt><dd>${u.contacts_shared.length ? u.contacts_shared.map((c) => `<span class="tag">${esc(c)}</span>`).join(' ') : '—'} <span class="muted small">(values hidden)</span></dd>
          </dl>`
            : empty('No profile yet')
        }</div>
        <div>
          <div class="card" style="margin-bottom:16px"><h2>Account</h2><dl>
            <dt>User id</dt><dd><code>${esc(u.id)}</code></dd><dt>Email</dt><dd>${esc(u.email || '—')}</dd>
            <dt>Logins</dt><dd>${u.identities.map((i) => `<span class="tag">${esc(i.provider)}</span> ${esc(i.handle || '')}`).join('<br>')}</dd>
            <dt>Joined</dt><dd>${esc(fmtDate(u.created_at))}</dd>
            <dt>Reputation</dt><dd class="score">${Number(u.reputation).toFixed(2)}</dd>
            ${u.suspended_at ? `<dt>Suspended</dt><dd>${esc(fmtDate(u.suspended_at))}: ${esc(u.suspended_reason)}</dd>` : ''}
          </dl></div>
          <div class="card" style="margin-bottom:16px"><h2>Profile approval</h2>${
            u.approval.live
              ? `<dl><dt>Live version</dt><dd>v${esc(u.approval.live.version)}</dd><dt>human_approved_at</dt><dd>${esc(fmtDate(u.approval.live.human_approved_at))}</dd><dt>approved_via</dt><dd><span class="tag blue">${esc(u.approval.live.approved_via)}</span></dd></dl>`
              : '<p class="muted">No approved profile: this person is not in matching.</p>'
          }${
            u.approval.snapshots.length
              ? `<table><thead><tr><th>Ver.</th><th>Status</th><th>Created</th><th>Decided</th><th>Soft flags</th></tr></thead><tbody>${u.approval.snapshots.map((x) => `<tr><td>v${esc(x.version)}</td><td>${statusTag(x.status)}</td><td class="small">${esc(fmtDate(x.created_at))}</td><td class="small">${x.decided_at ? esc(fmtDate(x.decided_at)) + ' · ' + esc(x.decided_via || '') : '—'}</td><td>${flagList(x.flags)}</td></tr>`).join('')}</tbody></table>`
              : ''
          }<p class="muted small">Flags are hints for review (links or phone numbers in public fields). View only.</p></div>
          <div class="card" style="margin-bottom:16px"><h2>Call summaries</h2>${
            Object.keys(u.call_summaries.jobs_by_status).length
              ? `<p>${Object.entries(u.call_summaries.jobs_by_status).map(([k2, c]) => `${statusTag(k2)} ${fmtNum(c)}`).join(' &nbsp; ')}</p>`
              : '<p class="muted">none</p>'
          }<p class="muted small">Counters only. Summary and transcript text is visible to the two participants alone.</p></div>
          <div class="card" style="margin-bottom:16px"><h2>Meeting prefs</h2>${
            pr
              ? `<dl><dt>Frequency</dt><dd>${esc(pr.frequency)}</dd><dt>Max intros</dt><dd>${pr.max_intros}</dd>
              <dt>min_relevance</dt><dd>${pr.min_relevance}</dd><dt>auto_approve</dt><dd>${pr.auto_approve ? '<span class="tag blue">on</span>' : 'off'}</dd>
              <dt>Paused</dt><dd>${pr.paused ? 'yes' : 'no'}</dd><dt>Last round</dt><dd>${pr.last_round_at ? esc(fmtDate(new Date(pr.last_round_at).toISOString())) : '—'}</dd></dl>`
              : empty('Not set')
          }</div>
          <div class="card" style="margin-bottom:16px"><h2>Access tokens <span class="muted small">(values are never shown)</span></h2>${
            u.tokens && u.tokens.length
              ? `<table><thead><tr><th>Id</th><th>State</th><th>Created</th><th>Last used</th><th>Expires</th></tr></thead><tbody>${u.tokens.map((t) => `<tr><td><code>${esc(t.fingerprint)}</code></td><td>${tokenState(t.state)}</td><td class="small">${esc(fmtDate(t.created_at))}</td><td class="small">${esc(fmtDate(t.last_used_at))}</td><td class="small">${esc(fmtDate(t.expires_at))}</td></tr>`).join('')}</tbody></table>`
              : empty('No tokens')
          }</div>
          <div class="card"><h2>Admin actions</h2>
            <div class="filters">
              ${u.suspended_at ? '<button class="btn" id="a-unsuspend">Unsuspend</button>' : '<button class="btn danger" id="a-suspend">Suspend…</button>'}
              <input id="rep" type="number" step="0.05" min="0" max="1.5" value="${Number(u.reputation).toFixed(2)}" style="width:90px">
              <button class="btn" id="a-rep">Set reputation…</button>
              <button class="btn danger" id="a-revoke">Revoke all tokens…</button>
            </div><p class="muted small">Every action asks for a reason and is written to the audit log.</p><p id="a-msg"></p>
          </div>
        </div>
      </div>
      <div class="card" style="margin-bottom:16px"><h2>Reports</h2>
        ${u.reports_against.length || u.reports_by.length
          ? `<p><b>Against this user:</b> ${u.reports_against.length}</p>${u.reports_against.map((r) => `<div class="small">${esc(fmtDate(r.created_at))} · ${statusTag(r.status)} ${esc(r.reason)}</div>`).join('')}
             <p><b>Filed by this user:</b> ${u.reports_by.length}</p>`
          : empty('No reports')}
      </div>
      <h2>Matches history</h2><div class="tablewrap">${matchTable(u.matches, { full: true })}</div>`;
    const msg = document.getElementById('a-msg');
    const act = async (fn) => {
      try {
        await fn();
        route();
      } catch (e) {
        msg.innerHTML = `<span class="err">${esc(e.message)}</span>`;
      }
    };
    const s = document.getElementById('a-suspend');
    if (s) s.onclick = () => { const reason = prompt('Reason for suspension'); if (reason) act(() => post(`/users/${encodeURIComponent(u.id)}/suspend`, { reason })); };
    const us = document.getElementById('a-unsuspend');
    if (us) us.onclick = () => { const reason = prompt('Reason for unsuspending'); if (reason !== null) act(() => post(`/users/${encodeURIComponent(u.id)}/unsuspend`, { reason })); };
    document.getElementById('a-revoke').onclick = () => {
      const reason = prompt('Revoke every access token of this person? They must log in again. Reason?');
      if (reason) act(() => post(`/users/${encodeURIComponent(u.id)}/revoke-tokens`, { reason }));
    };
    document.getElementById('a-rep').onclick = () => {
      const value = Number(document.getElementById('rep').value);
      const reason = prompt(`Set reputation to ${value}. Reason?`);
      if (reason) act(() => post(`/users/${encodeURIComponent(u.id)}/reputation`, { value, reason }));
    };
  }

  async function matches(params) {
    const qs = new URLSearchParams();
    for (const k of ['status', 'min_score', 'max_score', 'from', 'to', 'round', 'user']) if (params.get(k)) qs.set(k, params.get(k));
    const d = await api('/matches?' + qs);
    main.innerHTML = `
      <h1>Matches & candidates <span class="muted small">${fmtNum(d.matches.length)} shown</span></h1>
      ${filterBar([
        { name: 'status', label: 'any status', options: ['', 'proposed', 'mutual', 'confirmed', 'closed', 'expired', 'blocked'] },
        { name: 'min_score', label: 'min score', type: 'number', step: '5', width: 110 },
        { name: 'max_score', label: 'max score', type: 'number', step: '5', width: 110 },
        { name: 'from', label: 'created from', type: 'date' },
        { name: 'to', label: 'created to', type: 'date' },
        { name: 'round', label: 'round id', width: 150 },
        { name: 'user', label: 'user id', width: 150 },
      ], params, '#/matches', 'matches')}
      <div class="tablewrap">${matchTable(d.matches, { full: true })}</div>`;
    bindFilter('#/matches');
  }

  async function rounds(params) {
    const errorsOnly = params.get('errors_only') === '1';
    const d = await api('/rounds' + (errorsOnly ? '?errors_only=1' : ''));
    main.innerHTML = `<h1>Rounds</h1><div class="filters"><a class="btn" style="text-decoration:none;${errorsOnly ? '' : 'font-weight:600'}" href="#/rounds">all</a><a class="btn" style="text-decoration:none;${errorsOnly ? 'font-weight:600' : ''}" href="#/rounds?errors_only=1">with errors</a></div><div class="tablewrap">${
      d.rounds.length
        ? `<table><thead><tr><th>Started</th><th>Duration</th><th>Provider</th><th>Seekers (due)</th><th>Pool</th><th>Shortlist calls</th><th>Pairs scored (AI)</th><th>From cache</th><th>Below threshold</th><th>Matches created</th><th>Errors</th></tr></thead><tbody>
        ${d.rounds.map((r) => `<tr><td>${esc(fmtDate(r.started_at))}</td><td>${r.duration_ms == null ? 'running' : (r.duration_ms / 1000).toFixed(1) + ' s'}</td>
          <td>${esc(r.provider || '—')}</td><td>${fmtNum(r.eligible)}</td><td>${fmtNum(r.pool)}</td><td>${fmtNum(r.shortlist_calls)}</td><td>${fmtNum(r.scored_pairs)}</td><td>${fmtNum(r.cached_pairs)}</td>
          <td>${fmtNum(r.below_threshold)}</td><td><b>${fmtNum(r.matches_created)}</b></td>
          <td>${r.errors.length ? `<span class="tag bad">${r.errors.length}</span><div class="muted small">${r.errors.slice(0, 3).map(esc).join('<br>')}</div>` : '0'}</td></tr>`).join('')}
        </tbody></table>`
        : empty('No rounds have run yet. Run `npm run round` or set ROUND_INTERVAL_MINUTES.')
    }</div>`;
  }

  async function reports(params) {
    const status = params.get('status') || 'open';
    const d = await api('/reports?status=' + encodeURIComponent(status));
    main.innerHTML = `
      <h1>Reports & blocks</h1>
      <div class="filters">${['open', 'dismissed', 'all'].map((s) => `<a class="btn" href="#/reports?status=${s}" style="text-decoration:none;${s === status ? 'font-weight:600' : ''}">${s}</a>`).join('')}</div>
      <div class="tablewrap" style="margin-bottom:20px">${
        d.reports.length
          ? `<table><thead><tr><th>When</th><th>Reporter</th><th>Reported</th><th>Reason</th><th>Status</th><th></th></tr></thead><tbody>
          ${d.reports.map((r) => `<tr><td class="small">${esc(fmtDate(r.created_at))}</td>
            <td><a href="#/users/${esc(r.reporter_id)}">${esc(r.reporter_name || r.reporter_id)}</a></td>
            <td><a href="#/users/${esc(r.target_id)}">${esc(r.target_name || r.target_id)}</a><div class="muted small">rep ${Number(r.target_reputation).toFixed(2)}${r.target_suspended ? ' · suspended' : ''}</div></td>
            <td>${esc(r.reason)}</td><td>${statusTag(r.status)}${r.resolution ? `<div class="muted small">${esc(r.resolution)}</div>` : ''}</td>
            <td>${r.status === 'open' ? `<button class="btn" data-dismiss="${esc(r.id)}">Dismiss…</button> <a class="btn" style="text-decoration:none" href="#/users/${esc(r.target_id)}">Review user</a>` : ''}</td></tr>`).join('')}
          </tbody></table>`
          : empty(`No ${status === 'all' ? '' : status + ' '}reports`)
      }</div>
      <h2>Blocks</h2><div class="tablewrap">${
        d.blocks.length
          ? `<table><thead><tr><th>When</th><th>Blocked by</th><th>Blocked</th></tr></thead><tbody>
          ${d.blocks.map((b) => `<tr><td class="small">${esc(fmtDate(b.created_at))}</td><td><a href="#/users/${esc(b.blocker_id)}">${esc(b.blocker_name || b.blocker_id)}</a></td><td><a href="#/users/${esc(b.blocked_id)}">${esc(b.blocked_name || b.blocked_id)}</a></td></tr>`).join('')}
          </tbody></table>`
          : empty('No blocks')
      }</div>`;
    main.querySelectorAll('[data-dismiss]').forEach((b) =>
      b.addEventListener('click', async () => {
        const note = prompt('Why dismiss this report?');
        if (!note) return;
        try {
          await post(`/reports/${encodeURIComponent(b.dataset.dismiss)}/dismiss`, { note });
          route();
        } catch (e) {
          alert(e.message);
        }
      }),
    );
  }

  async function llm(params) {
    const qs = new URLSearchParams([...params.entries()].filter(([, v]) => v));
    if (!qs.has('limit')) qs.set('limit', '300');
    const d = await api('/llm?' + qs);
    main.innerHTML = `<h1>LLM log <span class="muted small">${fmtNum(d.calls.length)} calls shown · prompts are not stored</span></h1>
      ${filterBar([
        { name: 'status', label: 'any status', options: ['', 'ok', 'error'] },
        { name: 'kind', label: 'any kind', options: ['', 'shortlist', 'score'] },
        { name: 'model', label: 'model', width: 170 },
        { name: 'from', label: 'from', type: 'date' },
        { name: 'to', label: 'to', type: 'date' },
      ], params, '#/llm', 'llm')}<div class="tablewrap">${
      d.calls.length
        ? `<table><thead><tr><th>When</th><th>Kind</th><th>Model</th><th>Status</th><th>Latency</th><th>Tokens in / out / total</th><th>Cost</th><th>Error</th></tr></thead><tbody>
        ${d.calls.map((c) => `<tr><td class="small">${esc(fmtDate(c.created_at))}</td><td>${esc(c.kind)}</td><td>${esc(c.model)}</td>
          <td>${c.status === 'ok' ? '<span class="tag good">ok</span>' : '<span class="tag bad">error</span>'}</td><td>${fmtNum(c.latency_ms)} ms</td>
          <td>${c.total_tokens == null ? '<span class="muted">not reported</span>' : `${fmtNum(c.prompt_tokens)} / ${fmtNum(c.completion_tokens)} / ${fmtNum(c.total_tokens)}`}</td>
          <td>${esc(fmtUsd(c.cost_usd))}</td><td class="small">${esc(c.error || '')}</td></tr>`).join('')}
        </tbody></table>`
        : empty('No LLM calls match')
    }</div>`;
    bindFilter('#/llm');
  }

  async function audit(params) {
    const qs = new URLSearchParams([...params.entries()].filter(([, v]) => v));
    const d = await api('/audit?' + qs);
    main.innerHTML = `<h1>Audit log</h1>
      ${filterBar([
        { name: 'action', label: 'any action', options: ['', 'suspend_user', 'unsuspend_user', 'set_reputation', 'dismiss_report', 'revoke_tokens', 'revoke_token', 'export'] },
        { name: 'target', label: 'target id', width: 170 },
        { name: 'from', label: 'from', type: 'date' },
        { name: 'to', label: 'to', type: 'date' },
      ], params, '#/audit', 'audit')}<div class="tablewrap">${
      d.entries.length
        ? `<table><thead><tr><th>When</th><th>Action</th><th>Target</th><th>Details</th></tr></thead><tbody>
        ${d.entries.map((e) => `<tr><td class="small">${esc(fmtDate(e.created_at))}</td><td><span class="tag">${esc(e.action)}</span></td>
          <td>${e.target_type === 'user' ? `<a href="#/users/${esc(e.target_id)}">${esc(e.target_id)}</a>` : esc(e.target_type + ' ' + e.target_id)}</td>
          <td class="small"><code>${esc(JSON.stringify(e.details))}</code></td></tr>`).join('')}
        </tbody></table>`
        : empty('No admin actions match')
    }</div>`;
    bindFilter('#/audit');
  }

  async function flags() {
    const d = await api('/flags');
    main.innerHTML = `<h1>Profile soft flags <span class="muted small">${fmtNum(d.flagged.length)}</span></h1>
      <p class="muted">Hints from the automatic text check (links, phone numbers in public fields). View only; explicit instructions to an AI are rejected when saving and never get here.</p>
      <div class="tablewrap">${
        d.flagged.length
          ? `<table><thead><tr><th>Person</th><th>Ver.</th><th>Status</th><th>Flags</th><th>Created</th></tr></thead><tbody>${d.flagged.map((f) => `<tr><td><a href="#/users/${esc(f.user_id)}">${esc(f.name || f.email || f.user_id)}</a></td><td>v${esc(f.version)}</td><td>${statusTag(f.status)}</td><td>${flagList(f.flags)}</td><td class="small">${esc(fmtDate(f.created_at))}</td></tr>`).join('')}</tbody></table>`
          : empty('No flagged profiles')
      }</div>`;
  }

  // ---------- router ----------

  async function route() {
    const hash = location.hash.replace(/^#\/?/, '');
    const [pathPart, query] = hash.split('?');
    const parts = pathPart.split('/').filter(Boolean);
    const params = new URLSearchParams(query || '');
    document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.r === (parts[0] || '')));
    try {
      if (!parts.length) await dashboard();
      else if (parts[0] === 'users' && parts[1]) await userDetail(decodeURIComponent(parts[1]));
      else if (parts[0] === 'users') await users(params);
      else if (parts[0] === 'matches') await matches(params);
      else if (parts[0] === 'rounds') await rounds(params);
      else if (parts[0] === 'reports') await reports(params);
      else if (parts[0] === 'llm') await llm(params);
      else if (parts[0] === 'audit') await audit(params);
      else if (parts[0] === 'flags') await flags();
      else if (window.AdminOps && window.AdminOps.pages[parts[0]]) await window.AdminOps.pages[parts[0]](params);
      else main.innerHTML = empty('Not found');
    } catch (e) {
      if (e.message !== 'unauthorized') main.innerHTML = `<p class="err">Failed to load: ${esc(e.message)}</p>`;
    }
  }
  main.addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-href]');
    if (tr && !e.target.closest('a,button')) location.hash = tr.dataset.href;
  });
  window.AdminKit = { main, api, post, esc, fmtDate, fmtNum, fmtUsd, pct, statusTag, tokenState, empty, filterBar, bindFilter, route };
  window.addEventListener('hashchange', route);
  route();
})();
