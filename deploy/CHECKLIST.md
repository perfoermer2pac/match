# Чек-лист деплоя MCP на Aeza (mcp.0xlarp.com)

Подробности и команды: `DEPLOY.md`, раздел 0. Отмечайте пункты по порядку. Сайт `0xlarp.com` и лист ожидания не меняются ни на одном шаге.

## До начала (нужно от Глеба)
- [ ] Ок Глеба на деплой и на переключение боевого MCP на домен
- [ ] DNS: A `mcp.0xlarp.com` → `82.148.249.43`, проверка: `dig +short mcp.0xlarp.com`
- [ ] SSH по ключу на сервер (`LARP_SSH_TARGET`), пароли в скриптах не используются
- [ ] `OPENROUTER_API_KEY` (без него MOCK, не настоящий ИИ)
- [ ] Resend: домен подтверждён, `RESEND_API_KEY`, `MAIL_FROM` (без этого коды входа только в журнале)
- [ ] OAuth GitHub / Google / X с адресом возврата `https://mcp.0xlarp.com/oauth/<provider>/callback` (по желанию)

## На вашей машине
- [ ] `npm ci && npm run ci` зелёный (типы, lint, тесты)
- [ ] `deploy/test/sandbox-test.sh` зелёный (31 проверка скриптов деплоя)
- [ ] CI: скопировать `deploy/ci/github-actions-ci.yml` в `.github/workflows/ci.yml` (токену автоматизации не хватает права `workflow`, поэтому файл лежит здесь)
- [ ] Изменения закоммичены: релиз собирается из коммита, а не из рабочей папки

## Сервер
- [ ] `deploy.sh preflight`: порт 8787 свободен, пути не пересекаются с листом ожидания, `nginx -t` проходит
- [ ] `deploy.sh bootstrap`; `nano /etc/0xlarp-mcp/env` (секреты только там)
- [ ] `deploy.sh release <коммит>`: бэкап, переключение, `/health` вернул номер релиза
- [ ] `deploy.sh nginx http`, затем `certbot certonly --webroot -w /var/www/mcp-acme -d mcp.0xlarp.com`, затем `deploy.sh nginx tls`
- [ ] `deploy.sh status`: здоровье, MCP-рукопожатие, список инструментов, `--expect-real-ai` если ключ задан
- [ ] `deploy.sh guard`: лист ожидания и `0xlarp.com` без изменений
- [ ] `https://0xlarp.com` открывается, форма листа ожидания работает (проверить руками)

## После
- [ ] Вход в `/admin`, страница «Состояние»: нет красных предупреждений (MOCK, почта, пароль)
- [ ] `systemctl list-timers 0xlarp-mcp-backup.timer` показывает ближайший бэкап; один бэкап проверен `restore-db.sh` на копии
- [ ] Подключить агента к `https://mcp.0xlarp.com/mcp`, пройти онбординг
- [ ] Записать id релиза и путь к последнему бэкапу в заметки

## Если что-то пошло не так
- Релиз не поднялся: откат делается сам. Проверьте `journalctl -u 0xlarp-mcp -n 80 --no-pager`
- Откат вручную: `deploy.sh rollback`. База: `restore-db.sh` из `/var/backups/0xlarp-mcp`
- nginx: скрипт сам вернёт конфиг; копии в `/root/backups/nginx-before-*.tgz`
- Отключить MCP полностью: `deploy.sh nginx disable` и `systemctl disable --now 0xlarp-mcp`
