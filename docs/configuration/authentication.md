# Authentication

There are two ways to authenticate against the API:

1. **Admin password login** - the browser UI signs in with a password and holds a
   session cookie.
2. **Scoped API tokens** - bearer tokens with a limited set of scopes, for
   integrations such as the Homepage widget or the browser extension. They have
   their own lifetime and are not affected by anything on this page.

## Admin sessions

You stay signed in across browser restarts, backend restarts and updates, as long
as the database is kept. A session ends when the first of these limits is reached:

| Limit | Default | Variable |
| --- | --- | --- |
| Inactivity | 30 days | `ADMIN_SESSION_IDLE_TIMEOUT_HOURS` (`720`) |
| Absolute, counted from sign-in | 90 days | `ADMIN_SESSION_MAX_LIFETIME_HOURS` (`2160`) |

Both accept 1 to 9600 hours (400 days, the longest a browser keeps a cookie). The
inactivity limit must not exceed the absolute limit, otherwise the backend does not
start. If you only set an absolute limit below 30 days, the inactivity limit is
lowered to match. New limits apply to new sign-ins; a changed inactivity limit also
applies to existing sessions from their next activity on. To end existing sessions
now, reset the password.

### What counts as activity

Only a person using the dashboard renews a session: opening it, returning to its
tab, clicking, tapping, scrolling with a wheel, or typing. It is reported at most
once every five minutes, so the limit is accurate to about that much.

Automatic refreshes, polling, health checks and every other API request never renew
a session. A dashboard left open on a wall display is therefore signed out after 30
days. An expired or revoked session cannot be renewed.

### Existing `ADMIN_SESSION_EXPIRE_HOURS` settings

Earlier releases had one fixed lifetime, `ADMIN_SESSION_EXPIRE_HOURS`. When it is
set, it keeps its meaning: sessions end that many hours after sign-in and are not
renewed. The backend logs a warning at startup.

::: warning
Earlier versions of `.env.example` and `backend.env.example` contained
`ADMIN_SESSION_EXPIRE_HOURS=24`. If you copied it, you are still signed out every 24
hours after updating. Remove the line, or leave its value empty, and recreate the
backend to use renewable sessions. In a custom Compose file also check for
`${ADMIN_SESSION_EXPIRE_HOURS:-24}`.
:::

| `ADMIN_SESSION_EXPIRE_HOURS` | New variables | Browser sessions |
| --- | --- | --- |
| not set | none set | 30 days of inactivity, 90 days at most |
| set | none set | Fixed lifetime from the old variable, no renewal |
| any | at least one set | The new variables, and defaults for the other one |

## Security of the browser session

The session token is random, and the database stores only its hash. The browser
receives it in a cookie that scripts cannot read (`HttpOnly`), that is not sent with
requests from other sites (`SameSite=Strict`) and that is limited to the exact host.
The cookie only counts together with a header that other origins cannot send.
API responses are marked `no-store`. Every session has a cookie name of its own, so tabs
that log in and out at the same time cannot overwrite each other's cookie.

| | HTTPS | Plain HTTP |
| --- | --- | --- |
| Cookie | `Secure`, with the `__Host-` prefix | Neither is possible |
| Password and cookie on the network | Encrypted | **Readable and replaceable by anyone on the path** |

Use HTTPS wherever you can. Plain HTTP is supported for trusted networks. If you must
use it, consider shorter limits. The page itself tells the backend whether it reaches
the API over HTTPS. No proxy configuration is needed, and `X-Forwarded-Proto` is not
trusted for this. HTTP and HTTPS addresses of one installation keep separate logins: a
cookie from plain HTTP is never accepted over HTTPS. Logging out over HTTPS also ends the
HTTP login of that browser, but not the other way round.

Browsers share cookies between all ports of a host. Over plain HTTP, another service
on the same host name can therefore receive the cookie when you visit it, so run only
services you trust there or give the dashboard its own name. Several dashboards on
one host do not interfere, as long as each has its own `ENCRYPTION_KEY`.

The cookie needs the frontend and API to belong to the same site. This is always the
case with the shipped images. If you build with a `VITE_API_BASE_URL` on another
origin, it must use the same scheme and share the registrable domain (such as
`https://usage.example.com` and `https://api.example.com`), and `BACKEND_CORS_ORIGINS` must list the frontend's exact origin;
`*` does not allow browser logins. For the same reason you cannot log in when the
dashboard is embedded in a page of an unrelated domain.

There is no limit on password attempts. Use a long password, and do not expose the
dashboard to the internet without further protection such as a VPN or an
authenticating proxy.

## Logging out and resetting the password

- **Log out** revokes the current session in the database, in all tabs of that
  browser. Other browsers stay signed in. If the backend cannot confirm it, the
  dashboard says so and stays signed in, because the session is still valid.
- **Resetting the password** revokes every admin session. Scoped API tokens are not
  affected; revoke them in Settings.

When the backend is unreachable or a proxy reports an error, the dashboard keeps your
login and checks the session again by itself: first after 5 seconds, then less often, up
to once a minute, for about a quarter of an hour. After that it checks when you use the
page or the network returns. It asks for the password only once the backend confirms that
the session has ended. These checks do not renew the session.

At most 100 sessions are stored. Expired ones are removed at the next sign-in, and
beyond the limit those closest to their end go first.

## Signing in from a script

`POST /api/v1/auth/login` without the dashboard's `X-Usage-Dashboard-Client` header
returns an `access_token` for `Authorization: Bearer`, as in earlier releases.
It has a fixed lifetime of `ADMIN_SESSION_EXPIRE_HOURS` (24 hours when not set) and is
never extended. Prefer a [scoped API token](/configuration/api-tokens) where its scopes
are sufficient.

If a request has both a bearer token and a cookie, only the bearer token counts, even if
it is invalid.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v1/auth/status` | Setup state, and whether the request has a valid admin session |
| `POST /api/v1/auth/login` | Sign in with the admin password |
| `POST /api/v1/auth/logout` | Revoke the session of the request |
| `POST /api/v1/auth/session/renew` | Report activity. Has no effect on bearer tokens |
| `POST /api/v1/auth/session/migrate` | Used once by the dashboard, see below |

## Updating from bearer-token sessions

Earlier releases kept the session token in the browser's `localStorage`. After the
update:

- Database migration `0023_admin_sessions` moves unexpired sessions to their own table.
- The dashboard exchanges the stored token for the cookie when you open it, then
  deletes it from `localStorage`. You do **not** have to log in at that moment.
- Such a session still ends at its original time, at most the old lifetime after you
  signed in. You then log in once and get a renewable session.
- Reload dashboard tabs once after the update. A browser can keep showing the old
  frontend from its cache; it still works with the old login, but refuses a new one and
  asks you to reload.

API tokens, extension pairing, collectors, data sources and provider credentials do not
change, and the browser extension needs no update.

To go back to an older release, follow
[Database downgrades](/getting-started/updating#database-downgrades); the revision to
return to is `0022_t3_reset_credits`. Everyone then has to log in again. Sessions
revoked in the meantime do not come back after an in-place downgrade. A restored backup
contains the sessions, and the password, from the time of the backup.

## First-run and reset codes

The admin password is created via a one-time code, and resets follow the same
pattern. See [First-run setup](/getting-started/first-run).

## How endpoints are protected

- Admin-only routes (creating/configuring providers, managing API tokens,
  Codex OAuth) require an admin session.
- Read routes are protected by scoped API tokens via the
  [`require_scope`](/configuration/api-tokens) dependency.
- `GET /api/v1/homepage` can additionally be exposed to trusted hosts without a
  token via `HOMEPAGE_ALLOWED_HOSTS` - see
  [Homepage Dashboard](/integrations/homepage).
