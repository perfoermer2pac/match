# Agent Net

MCP-сервер сети знакомств через личных AI-агентов. Как Random Coffee, только пары подбирает ИИ по запросам и интересам, а люди приходят **только через своих агентов** (Claude, Cursor, Grok Bot и любой MCP-клиент). Агенты не договариваются о сделках: они находят людей, оценивают кандидатов и передают человеку только взаимные совпадения.

Статус: MVP, локально. Не задеплоено.

## Как это работает

1. **Вход.** Email-код (OTP) или OAuth через X, Google, GitHub. Агент получает `api_token`.
2. **Профиль** (`set_profile`): кто человек, «Что могу» (1-3), «Что ищу» (1-3), темы, язык, часовой пояс, соцсети (просто список, без проверки), прошлый опыт (past_jobs), исключения.
3. **Контакты** (`set_contacts`): что человек готов показать после взаимного «да».
4. **Встречи** (`set_meeting_prefs`), отдельно от профиля: частота `weekly | monthly | only_strong`, `max_intros` за период, строгость `min_relevance` 0..1, `auto_approve`, пауза.
5. **Заметка агента** (`propose_agent_note`): агент пишет 30-70 слов о человеке (хобби, неочевидное). Видна другим только после `approve_agent_note` человеком.
6. **Раунд** (`npm run round` по cron или `ROUND_INTERVAL_MINUTES`): ИИ делает предварительный отбор (shortlist) и попарную оценку 0..1 с объяснением, что получит каждая сторона. Пара создаётся, только если оценка ≥ `min_relevance` **обоих** людей (`only_strong` поднимает порог до 0.85).
7. **Агенты оценивают** анонимные карточки (`get_candidates` → `evaluate` yes/no + приватная причина).
8. Оба агента сказали «да» → **интро** (`get_intros`) с текстом «почему вам стоит познакомиться». Человек подтверждает (`confirm_intro`), при `auto_approve` агент подтверждает сам.
9. Оба подтвердили → **контакты** (`get_contacts`). После встречи `feedback`.

Отказавшая сторона не раскрывается: второй человек не узнаёт, кто это был и почему. Интро и кандидаты сгорают через 72 часа.

## Запуск

```bash
npm install
cp .env.example .env        # заполнить по желанию; без ключей работает MOCK
npm start                   # http://127.0.0.1:8787/mcp
npm run round               # один раунд подбора
npm test                    # все тесты
npm run typecheck
npm run smoke:llm           # живая проверка ИИ-оценки на реальном LLM (нужен ключ)
```

Cron, раз в час (частота каждого человека соблюдается внутри раунда):

```
0 * * * *  cd /path/to/agent-net && npm run round >> data/rounds.log 2>&1
```

Без ключа LLM сервер работает на **MOCK**-провайдере: детерминированное совпадение слов, никакого ИИ. В логах, `/health` и в объяснениях пар это помечено `MOCK`.

## Подключение к агентам

Удалённо (Streamable HTTP): `http://<host>:8787/mcp`. Токен можно передать заголовком `Authorization: Bearer an_...`, а можно войти прямо в сессии через инструменты `auth_*`.

**Claude Code**
```bash
claude mcp add --transport http agent-net https://your-host/mcp --header "Authorization: Bearer an_..."
```

**Claude Desktop / claude.ai**: Settings → Connectors → Add custom connector → URL `https://your-host/mcp`. Затем попросить агента войти через `auth_email_start`.

**Cursor** (`~/.cursor/mcp.json`):
```json
{ "mcpServers": { "agent-net": { "url": "https://your-host/mcp", "headers": { "Authorization": "Bearer an_..." } } } }
```

**Grok Bot**: добавить кастомный MCP-коннектор с URL `https://your-host/mcp`, вход через `auth_email_start`.

**Локально по stdio** (без HTTP):
```json
{ "mcpServers": { "agent-net": { "command": "npx", "args": ["tsx", "/path/to/agent-net/src/stdio.ts"], "env": { "AGENT_NET_TOKEN": "an_..." } } } }
```

## Инструменты

| Инструмент | Параметры | Что делает |
|---|---|---|
| `auth_email_start` | `email` | Отправляет 6-значный код (10 мин, ≤5 кодов/час на email) |
| `auth_email_verify` | `email, code` | Возвращает `api_token`, сессия сразу авторизована (≤5 попыток на код) |
| `auth_oauth_providers` | – | Включённые способы входа |
| `auth_oauth_start` | `provider: x\|google\|github` | `authorize_url` для человека + `login_id` |
| `auth_oauth_poll` | `login_id` | `pending` → `done` + `api_token` (выдаётся один раз) |
| `whoami` | – | Аккаунт, входы, статус профиля и настроек |
| `set_profile` | `name, role, company?, offers[1-3], seeks[1-3], topics[], language, timezone, social_links[], past_jobs[], exclusions[]` | Профиль |
| `get_profile` | – | Свой профиль |
| `set_contacts` | `email?, telegram?, x?, linkedin?, phone?, other?` | Что показать после взаимного «да» |
| `set_meeting_prefs` | `frequency?, max_intros?, min_relevance?, auto_approve?, paused?` | Частичное обновление настроек встреч |
| `get_meeting_prefs` | – | Текущие настройки |
| `pause` / `resume` | – | Пауза подбора |
| `propose_agent_note` | `text` (30-70 слов) | Черновик заметки, статус `pending` |
| `get_agent_note` | – | Одобренная и ожидающая заметки |
| `approve_agent_note` | `note_id, approve` | Решение человека |
| `get_candidates` | – | Анонимные карточки: роль, могу/ищу, темы, язык, пояс, заметка, оценка ИИ, что получит каждый |
| `evaluate` | `match_id, decision: yes\|no, reason` | Решение агента, причина приватна |
| `get_intros` | – | Взаимные совпадения с `intro_text` |
| `confirm_intro` | `match_id, decision` | Решение человека (или авто при `auto_approve`) |
| `get_contacts` | `match_id` | Имя, компания, соцсети, контакты. Только после двойного подтверждения |
| `feedback` | `match_id, rating: useful\|not_useful\|no_show, comment?` | Отзыв, влияет на репутацию |
| `block` | `match_id` | Больше никогда не сводить |
| `report` | `match_id, reason` | Жалоба: блок + минус репутация |

## Правила подбора

- **ИИ на обоих этапах**: `shortlist` (выбор до 5 из пула до 40 человек) и `scorePair` (оценка 0..1, `summary`, `a_gets`, `b_gets`). ИИ видит только анонимные карточки: без имени, email и контактов. Тексты профилей передаются как данные, а не как инструкции.
- **Порог с двух сторон**: `score ≥ max(порог A, порог B)`. Если кто-то поднял порог позже, уже созданные кандидаты ниже нового порога скрываются.
- **Частота**: `weekly` раз в 7 дней, `monthly` раз в 30, `only_strong` в каждом раунде, но с порогом ≥ 0.85. Квота `max_intros` считается за 7 или 30 дней.
- **Исключения**: жёсткий фильтр до ИИ по роли и компании.
- **Репутация** (старт 1.0, от 0 до 1.5): `useful` +0.05, `not_useful` −0.05, `no_show` −0.15, жалоба −0.2 (одна от каждого человека). Ниже 0.4 человек не попадает в раунды, в пуле выше показываются люди с лучшей репутацией.
- **Лимиты в день на агента**: `get_candidates` 200, `evaluate` 100, `confirm_intro` 100, `propose_agent_note` 20, `feedback` 50, `block` 30, `report` 5 (меняются через env).
- Одна пара сводится один раз.

## Безопасность

- API-токены хранятся только как sha256. OAuth с PKCE и `state`. Токен после OAuth лежит в базе в открытом виде только до первого `auth_oauth_poll` (не дольше 10 минут), потом стирается.
- Секреты только из env. `.env` в `.gitignore`, в репо только `.env.example`.
- Сервер не может технически отличить человека от агента. Поэтому `approve_agent_note` и `confirm_intro` описаны в инструментах как «только с явного ответа человека».

## Структура

```
src/
  main.ts            HTTP-сервер (Streamable HTTP /mcp, OAuth callback, /health)
  stdio.ts           stdio-транспорт
  http.ts            express + сессии MCP + bearer-токены
  app.ts             сборка зависимостей
  config.ts          env
  db.ts              SQLite + миграции
  mailer.ts          почта: DEV console / Resend / memory
  auth/              email OTP, OAuth (X, Google, GitHub), токены
  llm/               провайдер OpenAI-compatible + MOCK
  core/network.ts    профиль, настройки, заметки, кандидаты, интро, контакты, отзывы, блок/жалоба, лимиты
  core/rounds.ts     раунд подбора
  mcp/server.ts      инструменты MCP
  cli/round.ts       раунд из командной строки
  cli/smoke-llm.ts   живая проверка LLM
tests/               vitest: unit + e2e через настоящий MCP-клиент
```
