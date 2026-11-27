# Telegram Tasks

Telegram открывает тот же Gate-owned Tasks UI, что и локальный `/tasks`. Отдельного ingress и второго backend нет.

## Секреты

```dotenv
ITERA_TELEGRAM_BOT_TOKEN=<BotFather token>
ITERA_TELEGRAM_ADMIN_USER_IDS=<numeric user id[,numeric user id]>
ITERA_TELEGRAM_AUTH_MAX_AGE_SECONDS=86400
ITERA_CLOUDFLARE_TUNNEL_TOKEN=<remotely managed tunnel token>
ITERA_GATE_PUBLIC_URL=https://<public-hostname>
```

Cloudflare Published application route направляется прямо в Gate:

```text
http://itera:17373
```

Gate сам проверяет Telegram initData, master auth и `preview.public`; HTTP и WebSocket preview проходят тем же маршрутом Gate → известный runner → приложение.

## Публичная поверхность

Cloudflare публикует **весь** origin Gate, поэтому Gate сам решает, что наружу
видно. Allowlist один и живёт в `server/src/public-surface.js`:

| Наружу | Чем защищено |
| --- | --- |
| `GET /telegram/tasks` + `/tasks.js`, `/tasks.css`, `/tasks-ui.js`, `/boundary-transport.js`, `/extension-sidepanel.css` | статика без состояния |
| `GET·POST /api/telegram/*` | Telegram initData + `telegram_project_access` |
| `/preview/<workspace>/*` | `preview.public` у воркспейса |
| `GET /api/health` | только liveness: `ok`, `name`, `version`, `time` |

Всё остальное — операторский UI (`/tasks`, `/prompt-map`, `/architecture`), его
API (`/api/operator/*`, `/api/prompt-*`, `/api/boundary/architecture`), пейринг и
`/api/v2/*` — отвечает `403 PUBLIC_SURFACE_FORBIDDEN`, если запрос не пришёл на
loopback-origin Gate и не несёт master-токен. Новый маршрут закрыт по умолчанию:
чтобы отдать его наружу, его надо явно внести в allowlist.

«Локальность» определяется не адресом сокета (host→container и трафик туннеля
приходят с одного docker-бриджа), а тем, как запрос адресован: `Host` —
loopback, и нет прокси-хедеров (`cf-ray`, `x-forwarded-*`, …). Публичный хост
берётся из `ITERA_GATE_PUBLIC_URL`; дополнительные имена — через
`ITERA_GATE_PUBLIC_HOSTNAMES` (список через запятую).

```sh
docker compose --profile public up -d --build itera itera-cloudflare-tunnel
```

Mini App URL: `https://<public-hostname>/telegram/tasks`.
