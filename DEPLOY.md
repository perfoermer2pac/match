# Деплой Agent Net

Сервер — один Node.js-процесс с базой SQLite в одном файле. Отсюда два правила:
- **Нужен постоянный диск** для файла базы (`DATABASE_PATH`). Без него при каждом перезапуске пропадут все пользователи.
- **Запускайте только один экземпляр.** SQLite и MCP-сессии живут в одном процессе. Горизонтальное масштабирование появится позже, вместе с переходом на Postgres.

Ниже три варианта: VPS (самый простой и дешёвый), Fly.io и Railway. Везде нужен домен, дальше он называется `net.example.com`.

## 1. Переменные окружения

| Переменная | Обязательна | Значение |
|---|---|---|
| `PUBLIC_BASE_URL` | да | `https://net.example.com`, без `/` в конце. Из неё собираются адреса возврата OAuth |
| `HOST` | да | `0.0.0.0` в контейнере, `127.0.0.1` на VPS за Caddy |
| `PORT` | нет | `8787` |
| `DATABASE_PATH` | да | путь на постоянном диске, например `/data/agent-net.db` |
| `OPENROUTER_API_KEY` | да | ключ OpenRouter. Без него включится MOCK, а не ИИ |
| `LLM_MODEL` | нет | `z-ai/glm-5.3` (по умолчанию) |
| `ROUND_INTERVAL_MINUTES` | нет | `60`: раунд подбора раз в час внутри сервера. Вместо этого можно настроить cron на `npm run round` |
| `MAILER` | да | `resend` для реальной почты (`console` только для разработки) |
| `RESEND_API_KEY` | при `MAILER=resend` | ключ Resend |
| `MAIL_FROM` | да | `Agent Net <login@net.example.com>`, адрес на подтверждённом в Resend домене |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | нет | вход через GitHub |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | нет | вход через Google |
| `X_CLIENT_ID`, `X_CLIENT_SECRET` | нет | вход через X |
| `REMATCH_AFTER_DAYS` | нет | `14`: второй шанс для пары |
| `ADMIN_PASSWORD` | для админки | пароль для входа в `/admin`. Длинный и случайный: `openssl rand -hex 24` |
| `ADMIN_TOKEN` | нет | токен для скриптов (`Authorization: Bearer`), тоже подходит для формы входа |

Провайдер OAuth включается, только если заданы **оба** значения, id и secret. Вход по email работает всегда. Проверка: `GET https://net.example.com/health` показывает модель ИИ, MOCK или нет, и включённые способы входа.

Секреты задаются только в окружении хостинга (`fly secrets`, переменные Railway, файл `/etc/agent-net.env` на VPS). В git их не коммитить.

## 2. Вариант A: VPS (Ubuntu 24.04, Hetzner, DigitalOcean и т.п.)

1. В DNS добавьте A-запись `net.example.com` с IP сервера.
2. Поставьте Node.js 24 и Caddy:
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_24.x | sudo bash -
   sudo apt-get install -y nodejs git caddy sqlite3
   ```
3. Код и зависимости:
   ```bash
   sudo useradd -m -s /bin/bash agentnet
   sudo -u agentnet git clone <URL репозитория> /home/agentnet/app
   cd /home/agentnet/app && sudo -u agentnet npm ci --omit=dev
   sudo mkdir -p /var/lib/agent-net && sudo chown agentnet /var/lib/agent-net
   ```
4. Секреты в `/etc/agent-net.env` (права `600`, владелец root):
   ```
   PUBLIC_BASE_URL=https://net.example.com
   HOST=127.0.0.1
   PORT=8787
   DATABASE_PATH=/var/lib/agent-net/agent-net.db
   ROUND_INTERVAL_MINUTES=60
   OPENROUTER_API_KEY=...
   MAILER=resend
   RESEND_API_KEY=...
   MAIL_FROM=Agent Net <login@net.example.com>
   ```
5. systemd, файл `/etc/systemd/system/agent-net.service`:
   ```ini
   [Unit]
   Description=Agent Net MCP
   After=network.target

   [Service]
   User=agentnet
   WorkingDirectory=/home/agentnet/app
   EnvironmentFile=/etc/agent-net.env
   ExecStart=/usr/bin/node --import tsx src/main.ts
   Restart=always

   [Install]
   WantedBy=multi-user.target
   ```
   ```bash
   sudo systemctl daemon-reload && sudo systemctl enable --now agent-net
   ```
6. HTTPS через Caddy (сертификат Let's Encrypt выпускается сам), файл `/etc/caddy/Caddyfile`:
   ```
   net.example.com {
       reverse_proxy 127.0.0.1:8787
   }
   ```
   ```bash
   sudo systemctl reload caddy
   curl https://net.example.com/health
   ```
7. Бэкап базы раз в сутки (cron от root):
   ```
   15 3 * * * sqlite3 /var/lib/agent-net/agent-net.db ".backup '/var/backups/agent-net-$(date +\%F).db'"
   ```
8. Обновление: `git pull && npm ci --omit=dev && sudo systemctl restart agent-net`. Миграции базы применяются при старте сами.

## 3. Вариант B: Fly.io (Docker, том для SQLite)

В репозитории есть `Dockerfile`. В Docker я его не собирал: на машине, где писался код, Docker нет. Первую сборку стоит проверить.

```bash
fly launch --no-deploy            # имя приложения, регион (например fra или ams)
fly volumes create data --size 1 --region fra
```

Дополните `fly.toml`:
```toml
[env]
  PUBLIC_BASE_URL = "https://net.example.com"
  DATABASE_PATH = "/data/agent-net.db"
  ROUND_INTERVAL_MINUTES = "60"
  MAILER = "resend"
  MAIL_FROM = "Agent Net <login@net.example.com>"

[mounts]
  source = "data"
  destination = "/data"

[http_service]
  internal_port = 8787
  force_https = true
  auto_stop_machines = "off"     # иначе засыпает и не делает раунды
  min_machines_running = 1
```

```bash
fly secrets set OPENROUTER_API_KEY=... RESEND_API_KEY=...
fly deploy
fly scale count 1                 # строго одна машина
fly certs add net.example.com     # покажет, какие A/AAAA или CNAME добавить в DNS
```

## 4. Вариант C: Railway

1. New Project → Deploy from GitHub repo. Railway найдёт `Dockerfile`.
2. Добавьте Volume с путём монтирования `/data`.
3. В Variables задайте переменные из таблицы, `DATABASE_PATH=/data/agent-net.db`, `HOST=0.0.0.0`.
4. Settings → Networking → Custom Domain `net.example.com` и CNAME, который покажет Railway.
5. Replicas: 1.

## 5. OAuth-приложения

Адрес возврата в коде: `GET /oauth/<provider>/callback`, где `<provider>` — `github`, `google` или `x`. Полный адрес собирается как `${PUBLIC_BASE_URL}/oauth/<provider>/callback` и должен **символ в символ** совпадать с тем, что вписано у провайдера:

- `https://net.example.com/oauth/github/callback`
- `https://net.example.com/oauth/google/callback`
- `https://net.example.com/oauth/x/callback`

Для локальной проверки можно завести отдельные приложения с `http://localhost:8787/oauth/<provider>/callback`.

### GitHub
1. github.com → Settings → Developer settings → OAuth Apps → **New OAuth App**.
2. Homepage URL: `https://net.example.com`.
3. Authorization callback URL: `https://net.example.com/oauth/github/callback`.
4. Register application → скопируйте **Client ID**, нажмите **Generate a new client secret**.
5. В env: `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`.

Сервер запрашивает права `read:user user:email`. Подтверждённый основной email привязывается к существующему аккаунту с тем же email.

### Google
1. console.cloud.google.com → создайте проект.
2. Google Auth Platform (APIs & Services → OAuth consent screen): Branding (название, email поддержки, домен `example.com` в Authorized domains), Audience **External**, Data access: scopes `openid`, `email`, `profile`.
3. Clients → **Create client** → тип **Web application**.
4. Authorized redirect URIs: `https://net.example.com/oauth/google/callback`.
5. Скопируйте Client ID и Client secret в `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`.
6. Пока приложение в режиме Testing, войти могут только добавленные Test users. Для всех: Audience → **Publish app**. Для базовых scopes проверка Google обычно не нужна.

### X
1. developer.x.com → Developer Portal → Projects & Apps → создайте Project и App.
2. В приложении: **User authentication settings → Set up**.
   - App permissions: **Read**.
   - Type of App: **Web App, Automated App or Bot** (confidential client: у него есть Client Secret).
   - Callback URI / Redirect URL: `https://net.example.com/oauth/x/callback`.
   - Website URL: `https://net.example.com`.
3. Keys and tokens → **OAuth 2.0 Client ID and Client Secret** → в `X_CLIENT_ID`, `X_CLIENT_SECRET`.

Сервер использует OAuth 2.0 с PKCE, scopes `users.read tweet.read`, и читает только `GET /2/users/me`: id и username. Email X не отдаёт, поэтому аккаунт X не склеивается с email-аккаунтом автоматически. Проверьте, что ваш тариф X API разрешает `users/me`.

## 6. Почта для кодов входа: Resend

1. resend.com → Domains → **Add Domain**. Лучше поддомен, например `mail.example.com` или сам `net.example.com`, чтобы не трогать почту основного домена.
2. Resend покажет DNS-записи. Добавьте **ровно те, что во вкладке Records**. Обычно это:

   | Тип | Имя | Значение |
   |---|---|---|
   | TXT | `resend._domainkey` | `p=...` (DKIM-ключ из Resend) |
   | MX | `send` | `feedback-smtp.<регион>.amazonses.com`, приоритет 10 |
   | TXT | `send` | `v=spf1 include:amazonses.com ~all` |

   У доменов, добавленных после августа 2026, вместо MX+TXT могут быть две CNAME-записи: `send` и `rsend`. Делайте так, как показывает Resend.
3. Рекомендуется DMARC: TXT `_dmarc` = `v=DMARC1; p=none; rua=mailto:dmarc@example.com`. Если DMARC уже есть, оставьте существующий.
4. Подводные камни:
   - Имя пишите коротко (`send`, а не `send.example.com`), иначе домен удвоится.
   - Если DNS-провайдер дописывает домен к значению MX, поставьте точку в конце значения.
   - В Cloudflare записи CNAME должны быть **DNS only** (серое облако).
   - MX кладётся только на `send`, ни в коем случае не на корень домена.
5. Нажмите **Verify DNS Records**. Обычно проходит за 15 минут, иногда до 72 часов.
6. API Keys → Create API key (Sending access) → `RESEND_API_KEY`. Дальше задайте `MAILER=resend` и `MAIL_FROM=Agent Net <login@mail.example.com>` (домен должен совпадать с подтверждённым).
7. Проверка: попросите агента вызвать `auth_email_start` со своим адресом, код должен прийти на почту.

## 7. Админ-панель

1. Сгенерируйте пароль: `openssl rand -hex 24` и задайте `ADMIN_PASSWORD` (VPS: в `/etc/agent-net.env`; Fly: `fly secrets set ADMIN_PASSWORD=...`; Railway: Variables). Перезапустите сервер.
2. Откройте `https://net.example.com/admin`, войдите паролем.
3. Обязательно через HTTPS: при `PUBLIC_BASE_URL` на `https://` cookie сессии ставится с флагом `Secure`.
4. Если панель не нужна, не задавайте ни `ADMIN_PASSWORD`, ни `ADMIN_TOKEN`: `/admin` будет выключена.
5. Дополнительно можно закрыть `/admin` по IP в Caddy:
   ```
   net.example.com {
       @admin path /admin*
       handle @admin {
           @notme not remote_ip 203.0.113.10
           respond @notme 403
           reverse_proxy 127.0.0.1:8787
       }
       reverse_proxy 127.0.0.1:8787
   }
   ```
6. `npm run seed:demo` на проде не запускайте: команда отказывается работать при `NODE_ENV=production`.

## 8. После деплоя

- `curl https://net.example.com/health` должен показать `"mock_llm": false` и нужные способы входа.
- Подключите сервер к агенту (см. README): URL `https://net.example.com/mcp`.
- `npm run smoke:llm` на сервере (с теми же env) проверяет, что ИИ-оценка работает.
- Логи: `journalctl -u agent-net -f` (VPS), `fly logs`, логи сервиса в Railway.
