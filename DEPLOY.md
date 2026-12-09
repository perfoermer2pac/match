# Деплой 0xLarp (бывший Agent Net)

Сервер — один Node.js-процесс с базой SQLite в одном файле. Отсюда два правила:
- **Нужен постоянный диск** для файла базы (`DATABASE_PATH`). Без него при каждом перезапуске пропадут все пользователи.
- **Запускайте только один экземпляр.** SQLite и MCP-сессии живут в одном процессе. Горизонтальное масштабирование появится позже, вместе с переходом на Postgres.

Разделы:
0. **Боевой путь: сервер Aeza `82.148.249.43`, домен `mcp.0xlarp.com`** (основной, всё готово в `deploy/`).
1. Переменные окружения. 2. Другой VPS вручную. 3. Fly.io. 4. Railway. 5. OAuth. 6. Почта. 7. Админка. 8. После деплоя.

Короткий чек-лист для человека: `deploy/CHECKLIST.md`.

## 0. Боевой путь: Aeza + nginx + systemd

### 0.1. Что уже стоит на сервере (разведка, только чтение)

Ubuntu 26.04, 4 CPU, 7.9 ГБ RAM, диск 118 ГБ (свободно около 109). Node, Docker, Caddy, sqlite3 **не установлены**; есть nginx 1.28, certbot, git. Порты: 80 и 443 (nginx), 22 (sshd), `127.0.0.1:8721` (лист ожидания). Порт **8787 свободен**. Файрвол ufw выключен.

Сайт `0xlarp.com` и лист ожидания живут так: unit `0xlarp-waitlist` (python3 `/opt/0xlarp/waitlist.py`, база `/var/lib/0xlarp/waitlist.db`, секреты в `/etc/0xlarp-waitlist.env`), nginx проксирует `/api/waitlist` на `127.0.0.1:8721`. **Мы это не трогаем.** Всё наше названо иначе:

| Что | Лист ожидания (не трогаем) | MCP (наше) |
|---|---|---|
| systemd | `0xlarp-waitlist` | `0xlarp-mcp`, `0xlarp-mcp-backup.timer` |
| Пользователь | динамический | `larpmcp` (системный, без shell) |
| Код | `/opt/0xlarp` | `/opt/0xlarp-mcp/releases/<id>`, ссылки `current`, `previous` |
| Node | нет | свой Node 24 в `/opt/0xlarp-mcp/node` (в систему ничего не ставится) |
| База | `/var/lib/0xlarp/waitlist.db` | `/var/lib/0xlarp-mcp/0xlarp-mcp.db` |
| Секреты | `/etc/0xlarp-waitlist.env` | `/etc/0xlarp-mcp/env` (0640 root:larpmcp) |
| Порт | `127.0.0.1:8721` | `127.0.0.1:8787` |
| nginx | `sites-available/0xlarp` | `sites-available/0xlarp-mcp`, `conf.d/0xlarp-mcp-zone.conf` |
| Бэкапы | — | `/var/backups/0xlarp-mcp` (0700), ежедневно 03:20 UTC |

### 0.2. Что нужно от Глеба (без этого дальше не пойти)

1. **Ок на деплой** и на переключение боевого MCP на домен.
2. **DNS:** A-запись `mcp.0xlarp.com` → `82.148.249.43` (TTL 300). Без неё не выпустится сертификат.
3. **SSH-доступ с ключом** к серверу (`root` или пользователь с sudo). Пароль скриптами не используется.
4. `OPENROUTER_API_KEY` (иначе работает MOCK, не настоящий ИИ).
5. Почта: домен в Resend, `RESEND_API_KEY`, `MAIL_FROM` (раздел 6). Пока нет, остаётся `MAILER=console`, коды входа только в журнале.
6. OAuth-приложения GitHub / Google / X с адресом возврата `https://mcp.0xlarp.com/oauth/<provider>/callback` (раздел 5). Необязательно: вход по email работает без них.

### 0.3. Пошагово (с вашего компьютера, из корня репозитория)

Нужны: Linux x64 с Node 24, git, ssh. Сборка именно на linux-x64: `better-sqlite3` приходит готовым бинарником, компилятор на сервере не нужен.

```bash
export LARP_SSH_TARGET=root@82.148.249.43          # при необходимости: export LARP_SSH_OPTS="-i ~/.ssh/aeza"
export LARP_PUBLIC_URL=https://mcp.0xlarp.com

# 1. Только чтение: что на сервере, свободен ли порт, нет ли пересечений с листом ожидания
deploy/bin/deploy.sh preflight

# 2. Подготовка (ничего не запускает, nginx не трогает): пользователь, каталоги, Node 24 с проверкой sha256, unit-файлы, шаблон env
deploy/bin/deploy.sh bootstrap
ssh $LARP_SSH_TARGET 'nano /etc/0xlarp-mcp/env'     # вписать OPENROUTER_API_KEY, MAILER, RESEND_API_KEY, OAuth. ADMIN_PASSWORD уже сгенерирован

# 3. Релиз: сборка из закоммиченной ревизии, загрузка, бэкап БД, переключение, проверка здоровья, автооткат
deploy/bin/deploy.sh release feat/ops               # или нужный коммит/тег

# 4. nginx, этап 1: сайт на порту 80 (проверка домена + редирект). DNS уже должен указывать на сервер
deploy/bin/deploy.sh nginx http

# 5. Сертификат (certbot уже стоит на сервере; webroot, чужие сайты не меняются)
ssh $LARP_SSH_TARGET 'certbot certonly --webroot -w /var/www/mcp-acme -d mcp.0xlarp.com'

# 6. nginx, этап 2: полный HTTPS-сайт
deploy/bin/deploy.sh nginx tls

# 7. Проверка снаружи и доказательство, что сайт и лист ожидания не изменились
deploy/bin/deploy.sh status
deploy/bin/deploy.sh guard
```

Перед каждым изменением скрипты спрашивают подтверждение (`yes`; для автоматизации `LARP_YES=1`). Каждый шаг этапов 2–7 можно повторять.

Что происходит в `release` (всё на сервере, `install-release.sh`):
1. проверка sha256 архива, свободного места, что такого релиза ещё нет;
2. распаковка во временную папку и **проверка загрузки** `better-sqlite3`: при ошибке (не та платформа или версия Node) ничего не меняется;
3. **обязательный бэкап базы** (онлайн-копия через API SQLite, проверка целостности, gzip). Если бэкап не удался, деплой **прерывается до любых изменений**;
4. атомарное переключение `current`, перезапуск `0xlarp-mcp`;
5. проверка `/health`: должен вернуться **номер нового релиза** (45 с);
6. если не здоров: ссылка возвращается на прошлый релиз, сервис перезапускается и снова проверяется. Упавший релиз остаётся в `releases/` для разбора.

Перед и после изменений `guard.sh` сравнивает статус и хеши файлов `0xlarp-waitlist`, конфига `0xlarp.com` и **всех остальных файлов nginx** (другие сайты, например auurom.com, snippets, conf.d), а также HTTP-код каждого сайта; при любом расхождении выходит с ошибкой. Скрипты, кроме того, отказываются работать, если имя сервиса не начинается с `0xlarp-mcp` или пути указывают на `/var/lib/0xlarp`, `/opt/0xlarp`, `/etc/nginx` и системные каталоги. Конфиг nginx перед правкой копируется в `/root/backups/`, при ошибке `nginx -t` или reload возвращаются сами **только наши три файла** (остальной конфиг не перезаписывается). Для ссылок подтверждения `/confirm/…` и OAuth в access-логе токены не пишутся (отдельный `log_format` без query и `access_log off` для `/confirm/`). TLS-шаблон использует `http2 on`: нужен nginx 1.25.1 или новее (`preflight` это проверяет).

### 0.4. Откат и восстановление

```bash
deploy/bin/deploy.sh rollback                 # на предыдущий релиз (перед этим делается бэкап)
deploy/bin/deploy.sh rollback <id-релиза>     # на конкретный; список: ls /opt/0xlarp-mcp/releases
deploy/bin/deploy.sh backup                   # бэкап прямо сейчас
# восстановление базы из бэкапа (на сервере; текущая база сначала сохраняется рядом):
ssh $LARP_SSH_TARGET '/root/larp-deploy/kit/bin/restore-db.sh /var/backups/0xlarp-mcp/<файл>.db.gz'
ssh $LARP_SSH_TARGET 'systemctl status 0xlarp-mcp; journalctl -u 0xlarp-mcp -n 80 --no-pager'
```

Миграции базы в основном добавляют таблицы и столбцы, поэтому прошлый релиз обычно работает на новой схеме.

**Откат через границу v1.** Миграция 3 (v1) пересчитывает оценки и пороги из шкалы 0..1 в 0..100 и создаёт одобренные снимки профилей. Код до v1 на такой базе прочитает оценки неверно. Поэтому откат с v1 на более старый релиз делайте вместе с восстановлением базы `pre-deploy-*` (`restore-db.sh`): профили и пары, созданные уже после v1, при этом теряются. Откат между релизами v1 и новее безопасен без восстановления.

**Бэкапы и удаление данных.** Ежедневные копии базы (`LARP_KEEP_BACKUPS`, по умолчанию 30) содержат то, что человек потом удалил (`delete_account`) и **сырые транскрипты звонков, которые из рабочей базы уже стёрты** (через 30 дней или по запросу). Транскрипты живут в бэкапах до ротации, то есть не дольше `LARP_KEEP_BACKUPS` дней (≤ 30). Копии лежат только на сервере в `/var/backups/0xlarp-mcp` (0700), но срок хранения удалённых данных в них до 30 дней. Скажите об этом в политике конфиденциальности; чтобы сократить срок, уменьшите `LARP_KEEP_BACKUPS`.
Полное отключение MCP без вреда сайту: `deploy/bin/deploy.sh nginx disable`, затем `systemctl disable --now 0xlarp-mcp`.

### 0.5. Что проверено, а что нет

Проверено на тестовой машине (не на сервере): `deploy/test/sandbox-test.sh` (31 проверка) гоняет **настоящие** скрипты: сборка релиза, первая установка, обновление с бэкапом, сломанный релиз с автооткатом, прерывание деплоя при неудачном бэкапе, `rollback.sh`, `restore-db.sh`, рендер nginx-сайта без затрагивания чужого конфига. Шаблоны nginx проверены `nginx -t` (1.26). Чистая установка `npm ci --omit=dev` и запуск сервера проходят.
**Не проверено** (нет root, docker и systemd на тестовой машине): настоящий `systemd` с unit-файлами (`systemd-analyze verify` запустится при первом bootstrap), `Dockerfile` (не собирался), certbot и живой nginx на Aeza, DNS. Именно поэтому первый запуск идёт по шагам с подтверждениями, а `preflight` и `guard` читают без изменений.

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
| `PROFILE_APPROVAL` | нет | `agent` (по умолчанию, одобрение через агента) или `link` (только по одноразовой ссылке `/confirm/<token>`) |
| `TRUST_PROXY` | нет | `loopback` (по умолчанию): доверять `X-Forwarded-For` только от локального nginx. `false`: не доверять никому. Число или список адресов/CIDR для другой схемы. **Сервис должен слушать только `127.0.0.1`** (`HOST=127.0.0.1`, порт наружу закрыт): иначе подделанный заголовок обходит лимиты по IP и защиту входа в админку |
| `API_TOKEN_TTL_DAYS` | нет | `90`: срок жизни токена агента |
| `DEFAULT_MIN_RELEVANCE` | нет | `60`: порог по умолчанию, шкала 0–100 |
| `IP_LIMIT_MCP_PER_MINUTE`, `IP_LIMIT_AUTH_EMAIL_START`, `IP_LIMIT_AUTH_OAUTH_START` | нет | `300` в минуту, `30` и `60` в день с одного IP |
| `CALL_TRANSCRIPT_RETENTION_DAYS`, `CALL_CONSENT_TTL_DAYS` | нет | `30` дней хранения сырого транскрипта, `7` дней на согласие |
| `ADMIN_PASSWORD` | для админки | пароль для входа в `/admin`. Длинный и случайный: `openssl rand -hex 24` |
| `ADMIN_TOKEN` | нет | токен для скриптов (`Authorization: Bearer`), тоже подходит для формы входа |

Провайдер OAuth включается, только если заданы **оба** значения, id и secret. Вход по email работает всегда. Проверка: `GET https://net.example.com/health` показывает модель ИИ, MOCK или нет, и включённые способы входа.

Секреты задаются только в окружении хостинга (`fly secrets`, переменные Railway, файл `/etc/agent-net.env` на VPS). В git их не коммитить.

## 2. Вариант A: другой VPS вручную (Ubuntu 24.04, Hetzner, DigitalOcean и т.п.)

Для Aeza используйте раздел 0: он безопаснее (бэкап, откат, свой Node, без пересечений с листом ожидания). Ниже ручной путь для чистого сервера.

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

Что есть в панели (`/admin`): воронка (предложено → оба агента «да» → люди подтвердили → встреча → польза), показатели из ТЗ 9.3, гистограмма оценок, раунды и ошибки, пользователи и жалобы, журнал ИИ-вызовов и аудит, страница «Состояние» (версия, релиз, база, ИИ/почта, способы входа, предупреждения), токены и сессии **без значений токенов** (только отпечаток, срок действия, статус active/expired/revoked), отзыв токенов, статус одобрения профиля (версия, `human_approved_at`, `approved_via`) и мягкие флаги профилей (страница «Profile flags», только просмотр), по звонкам только счётчики (текст саммари и транскрипта в панель не попадает), выгрузка CSV (пользователи, пары, жалобы, ИИ, аудит, токены, воронка; контакты и приватные причины не выгружаются). Метрики Prometheus: `GET /admin/api/metrics` с `Authorization: Bearer $ADMIN_TOKEN`.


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

- `deploy/bin/deploy.sh status` (или `node scripts/smoke-remote.mjs https://mcp.0xlarp.com --expect-real-ai`) проверяет здоровье, MCP-рукопожатие и список инструментов, ничего не создавая.
- `curl https://net.example.com/health` должен показать `"mock_llm": false` и нужные способы входа.
- Подключите сервер к агенту (см. README): URL `https://net.example.com/mcp`.
- `npm run smoke:llm` на сервере (с теми же env) проверяет, что ИИ-оценка работает.
- Логи: `journalctl -u 0xlarp-mcp -f` (Aeza; `agent-net` в ручном варианте VPS), `fly logs`, логи сервиса в Railway.
