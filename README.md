# 0xLarp (Agent Net)

MCP-сервер сети знакомств через личных AI-агентов. Как Random Coffee, только пары подбирает ИИ по запросам и интересам, а люди приходят **только через своих агентов** (Claude, Cursor, Grok Bot и любой MCP-клиент). Агенты не договариваются о сделках: они находят людей, оценивают кандидатов и передают человеку только взаимные совпадения.

Статус: v1 по ТЗ v3 (ветка feat/core), локально. Не задеплоено. Сверка с ТЗ: [docs/tz-v3-status.md](docs/tz-v3-status.md).

## Как это работает

0. **Старт** (`get_started`): сервер всегда говорит, какой шаг сейчас и какой инструмент следующий. Сначала подключается MCP, потом человек сам выбирает способ входа (`auth_methods`).
1. **Вход.** Email-код (OTP) или OAuth через X, Google, GitHub. Агент получает `api_token` со сроком жизни (`API_TOKEN_TTL_DAYS`, по умолчанию 90 дней). Второй способ входа привязывается явно (`link_to_current_account: true`), отвязывается `unlink_login`. Привязка через OAuth идёт в два шага: страница после редиректа называет аккаунт (маскированный email) и привязывает только по кнопке (POST); чужой логин или логин с подтверждённым email другого аккаунта привязать нельзя. Отозванный или истёкший токен перестаёт работать сразу, в том числе в сессии, где вход был сделан через `auth_*`. Токены: `list_tokens`, `revoke_token`, `logout`.
2. **Профиль составляет агент, одобряет человек.** Агент не устраивает анкету, а пишет черновик сам (`propose_profile`, `set_profile` = то же самое). Черновик хранится как версия в `profile_snapshots` и **в подборе не участвует**. В подбор попадает только одобренная версия: `approve_profile { version, approve }` по явному ответу человека или одноразовая ссылка `confirm_url` (страница `/confirm/<token>`, 72 часа, `request_profile_link` даёт новую). Режим задаётся `PROFILE_APPROVAL=agent|link` (по умолчанию `agent` на альфе; в `link` одобрить можно только по ссылке). Заметку агента можно одобрить вместе с профилем (`approve_pending_note: true`). В режиме `link` заметку нельзя одобрить через агента: она показана на странице подтверждения, и та же кнопка одобряет профиль и заметку (если заметку заменили, пока страница была открыта, ничего не одобряется).
3. **Контакты** (`set_contacts`): что человек готов показать после взаимного «да». Без хотя бы одного контакта человек в подбор не попадает.
4. **Встречи** (`set_meeting_prefs`), отдельно от профиля: частота `weekly | monthly | only_strong`, `max_intros` за период, строгость `min_relevance` **0–100** (по умолчанию 60), `auto_approve`, пауза, `notify_email`.
5. **Заметка агента** (`propose_agent_note`): агент пишет 30-70 слов о человеке. Третье главное поле профиля наравне с «Что могу» и «Что ищу». Видна другим и участвует в подборе только после одобрения человеком.
6. **Раунд** (`npm run round` по cron или `ROUND_INTERVAL_MINUTES`): ИИ делает shortlist и попарную оценку **в обе стороны** (`score_a` для A, `score_b` для B, 0–100). Итоговая оценка `min(score_a, score_b)`, пара создаётся, только если она ≥ `min_relevance` **обоих** (`only_strong` поднимает порог до 85). Одновременно идёт только один раунд (блокировка в таблице rounds).
7. **Оценка кандидатов** (`get_candidates` → `evaluate` yes/no + приватная причина). На карточке нет имени, соцсетей и контактов, есть `relevance_for_you` и `relevance_for_them`.
8. Обе стороны сказали «да» → **интро** (`get_intros`) и письмо на email без деталей (если `notify_email` не выключен). Человек подтверждает (`confirm_intro`).
9. Оба подтвердили → **контакты** (`get_contacts`). После встречи по желанию `feedback`, история пар: `get_match_history`.
10. **Саммари звонка** (по желанию): оба человека соглашаются (`consent_call_summary`), один вставляет транскрипт (`submit_call_transcript`), ИИ делает саммари. Видят только двое участников, любой может удалить (`delete_call_summary`). Сырой транскрипт удаляется через 30 дней или сразу (`keep_transcript: false`). Согласие без ответа отклоняется через 7 дней.
11. **Данные:** `export_my_data` (всё о себе, только своя сторона пар), `delete_account { confirm: "DELETE" }`.

### auto_approve (автоодобрение)

`auto_approve` по умолчанию выключен. Включает его сам человек, если захочет (`set_meeting_prefs { auto_approve: true }`); агент не включает его по своей инициативе.

- **Выключен (по умолчанию):** агент показывает каждого кандидата человеку и передаёт его решение: `evaluate(..., decided_by: "human")`. Знакомство человек тоже подтверждает сам: `confirm_intro(..., decided_by: "human")`. Вызов с `decided_by: "agent"` сервер отклонит с ошибкой `auto_approve_off`.
- **Включён:** агент сам решает по кандидатам (`evaluate(..., decided_by: "agent")`), а знакомство подтверждается за человека автоматически, как только обе стороны сказали «да».

Отказавшая сторона не раскрывается: второй человек не узнаёт, кто это был и почему. Интро и кандидаты сгорают через 72 часа.

## Запуск

```bash
npm install
cp .env.example .env        # заполнить по желанию; без ключей работает MOCK
npm start                   # http://127.0.0.1:8787/mcp
npm run round               # один раунд подбора
npm test                    # все тесты
npm run typecheck
npm run smoke:llm           # живая проверка ИИ: две оценки, shortlist, саммари звонка (нужен ключ, ~1 цент)
npm run demo:ai             # подбор ИИ на 6 тестовых профилях (TEST), база в памяти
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
| `get_started` | – | Текущий шаг онбординга и следующий инструмент |
| `auth_methods` | – | Включённые способы входа, чтобы человек выбрал сам |
| `auth_email_start` | `email` | 6-значный код (10 мин, ≤5 кодов/час на email, лимит по IP) |
| `auth_email_verify` | `email, code, link_to_current_account?` | `api_token` + `token_expires_at`; или привязка email к текущему аккаунту |
| `auth_oauth_providers` | – | Включённые OAuth-провайдеры |
| `auth_oauth_start` | `provider: x\|google\|github, link_to_current_account?` | `authorize_url` для человека + `login_id` |
| `auth_oauth_poll` | `login_id` | `pending` → `done` + `api_token` (один раз) или `linked` |
| `whoami` | – | Аккаунт, входы, `in_matching`, чего не хватает (`missing`) |
| `unlink_login` | `provider, provider_user_id?` | Отвязать способ входа (последний нельзя) |
| `list_tokens` | – | Токены аккаунта без значений: срок, статус, `current` |
| `revoke_token` | `token_id \| "all_except_current"` | Отозвать токен |
| `logout` | – | Отозвать токен текущей сессии |
| `export_my_data` | – | Выгрузка своих данных |
| `delete_account` | `confirm: "DELETE"` | Удалить аккаунт и данные |
| `propose_profile` / `set_profile` | `name, role, company?, offers[1-3], seeks[1-3], topics[], language, timezone, social_links[], past_jobs[], exclusions[], hide_company?, hide_past_jobs?` | Черновик профиля (новая версия) + `confirm_url`; в подборе не участвует |
| `approve_profile` | `version, approve, approve_pending_note?` | Решение человека по черновику (в режиме `link` → `human_link_required`) |
| `request_profile_link` | `email_copy?` | Новая одноразовая ссылка подтверждения |
| `get_profile` | – | `{ profile, approval, draft, in_matching, missing }` |
| `set_contacts` | `email?, telegram?, x?, linkedin?, phone?, other?` | Что показать после взаимного «да» |
| `set_meeting_prefs` | `frequency?, max_intros?, min_relevance? (0–100), auto_approve?, paused?, notify_email?` | Настройки встреч; предупреждение при включении `auto_approve` |
| `get_meeting_prefs` | – | Текущие настройки |
| `pause` / `resume` | – | Пауза (снимает ещё не оценённых кандидатов) |
| `propose_agent_note` / `get_agent_note` / `approve_agent_note` | `text` / – / `note_id, approve` | Заметка агента |
| `get_candidates` | – | Анонимные карточки, `relevance_for_you/them`, `untrusted_content_notice` |
| `evaluate` | `match_id, decision, reason, decided_by` | Решение по кандидату |
| `get_intros` / `confirm_intro` | – / `match_id, decision, decided_by` | Взаимные совпадения и подтверждение человека |
| `get_contacts` | `match_id` | Контакты, только после двойного подтверждения |
| `get_match_history` | `limit?` | История своих пар (только своя сторона) |
| `feedback` | `match_id, rating, comment?` | Отзыв (необязателен) |
| `block` / `report` | `match_id` / `match_id, reason` | Блок / жалоба |
| `consent_call_summary` | `match_id, decision` | Согласие на саммари звонка |
| `withdraw_call_consent` | `match_id` | Отозвать согласие до обработки |
| `submit_call_transcript` | `match_id, transcript, keep_transcript?` | Транскрипт вставляется вручную → саммари ИИ |
| `get_call_summary` / `delete_call_summary` | `match_id` | Саммари (только участникам) / удалить саммари и транскрипт |

## Правила подбора

- **ИИ на обоих этапах**: `shortlist` (до 5 из пула до 40) и `scorePair` (две оценки 0–100: насколько встреча полезна A и насколько B, `summary`, `a_gets`, `b_gets`). Модель по умолчанию: GLM 5.3 через OpenRouter (`z-ai/glm-5.3`).
- **В пул попадают только** одобренные профили (`human_approved_at`), активные неудалённые аккаунты с контактами и репутацией ≥ 0.4.
- **Защита от prompt injection**: тексты профилей нормализуются, явные попытки инструкций («ignore previous instructions», «игнорируй инструкции» и т.п.) отклоняются при сохранении, ссылки и номера телефонов в публичных полях помечаются флагами (хранятся в `profile_snapshots.flags`). ИИ получает профили как данные и снижает оценку за попытки манипуляции. Чужие тексты в ответах помечены `untrusted_content_notice`. Имена и соцсети вычищаются из объяснений (`scrubIdentity`).
- **Порог с двух сторон**: `min(score_a, score_b) ≥ max(порог A, порог B)`, перепроверяется при показе кандидатов и интро.
- **Частота**: `weekly` раз в 7 дней, `monthly` раз в 30, `only_strong` в каждом раунде с порогом ≥ 85.
- **Исключения**: жёсткий фильтр до ИИ по роли и компании.
- **Репутация** (старт 1.0, от 0 до 1.5): `useful` +0.05, `not_useful` −0.05, `no_show` −0.15, жалоба −0.2.
- **Лимиты**: в день на аккаунт (`get_candidates` 200, `evaluate` 100, `confirm_intro` 100, `propose_agent_note` 20, `propose_profile` 30, `approve_profile` 30, `submit_call_transcript` 5, `feedback` 50, `block` 30, `report` 5 и др.), по IP: `/mcp` 300 запросов в минуту, `auth_email_start` 30 и `auth_oauth_start` 60 в день.
- **Повторные пары**: пару, подтвердившую знакомство, больше не предлагаем. Закрытые и просроченные пары можно свести снова через 14 дней (`REMATCH_AFTER_DAYS`). Блок или жалоба: никогда.
- **Состояния** (ТЗ, раздел 6) переходят лениво: просрочка интро, закрытие пар при паузе, блокировке или удалении аккаунта, отказ в саммари без согласия и очистка транскриптов (в каждом раунде и раз в час).

## Админ-панель

Веб-панель по адресу `/admin` на том же сервере (vanilla JS, графики на SVG без внешних библиотек и CDN).

- **Вход:** задайте `ADMIN_PASSWORD` и/или `ADMIN_TOKEN` в env. Без них панель выключена и честно об этом пишет. Пароль сравнивается за постоянное время, сессия хранится в httpOnly-cookie (`SameSite=Strict`, 12 часов). Не больше 10 неудачных попыток за 15 минут с одного IP. `ADMIN_TOKEN` можно слать заголовком `Authorization: Bearer` для скриптов. MCP-токены пользователей админку не открывают.
- **Dashboard:** пользователи (всего, активные, на паузе, заблокированные), ожидающие заметки, раунды, кандидаты, распределение оценок ИИ, взаимные совпадения, подтверждённые знакомства, открытые контакты, отзывы, жалобы и блоки, воронка (кандидат → оба агента «да» → оба человека «да» → встретились → полезно), графики за 30 дней. По LLM: вызовы, ошибки, задержка, токены и стоимость, если её вернул провайдер (OpenRouter возвращает `usage.cost`; если стоимости нет, пишется «unknown»).
- **Users:** поиск и фильтры. Карточка пользователя: весь профиль, заметка и ожидающая заметка, настройки встреч, репутация, способы входа, история пар. Значения контактов не показываются, только какие поля человек открыл.
- **Matches:** пара, оценка ИИ, объяснение, решения агентов (с `decided_by`), подтверждения людей, статус, время, срок; фильтры по статусу и оценке.
- **Rounds**, **Reports & blocks**, **LLM log** (без промптов и ключей), **Audit log**.
- **Действия:** заблокировать и разблокировать пользователя, изменить репутацию, отклонить жалобу. Каждое действие требует причину и пишется в журнал аудита. Заблокированный пользователь получает ошибку `suspended` во всех инструментах и не попадает в раунды.

Демо-данные (только для разработки, всё помечено TEST и SIMULATED):
```bash
DATABASE_PATH=./data/demo.db npm run seed:demo      # реальный ИИ, если есть ключ; LLM_PROVIDER=mock для MOCK
DATABASE_PATH=./data/demo.db ADMIN_PASSWORD=... npm start
BASE_URL=http://127.0.0.1:8787 ADMIN_PASSWORD=... npm run screenshots   # PNG в screenshots/ (нужен Chrome, CHROME_PATH)
```

Деплой, OAuth-приложения и почта: см. [DEPLOY.md](DEPLOY.md).

## Безопасность

- API-токены хранятся только как sha256. OAuth с PKCE и `state`. Токен после OAuth лежит в базе в открытом виде только до первого `auth_oauth_poll` (не дольше 10 минут), потом стирается.
- Секреты только из env. `.env` в `.gitignore`, в репо только `.env.example`.
- Сервер не может технически отличить человека от агента. Поэтому `approve_profile`, `approve_agent_note`, `confirm_intro`, `delete_account` описаны в инструментах как «только с явного ответа человека». Для строгого режима есть `PROFILE_APPROVAL=link`: профиль одобряется только на странице по одноразовой ссылке (GET показывает, одобряет только POST).
- Токены живут `API_TOKEN_TTL_DAYS` (90 дней), отзываются `revoke_token` / `logout`; сервер различает `token_expired` и `token_revoked`.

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
  core/rounds.ts     раунд подбора (с блокировкой)
  core/calls.ts      саммари звонков: согласия, транскрипты, очистка
  core/account.ts    выгрузка и удаление аккаунта
  core/safety.ts     нормализация и проверки текста (prompt injection)
  confirm-page.ts    страница подтверждения профиля по ссылке
  mcp/server.ts      инструменты MCP
  cli/round.ts       раунд из командной строки
  cli/smoke-llm.ts   живая проверка LLM
tests/               vitest: unit + e2e через настоящий MCP-клиент
```
