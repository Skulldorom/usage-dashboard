# First-run setup

The admin password is created with a one-time setup code printed to the backend
logs. There is no default password.

## Create the admin password

1. Start the installation and open the frontend.
2. The UI asks for a setup code. Get it from the backend logs:

   - Docker Compose: `docker compose logs backend`
   - Native Linux: `sudo journalctl -u usage-dashboard-backend.service`
   - Standalone container: `docker logs backend` (or your platform's backend logs)

   Look for a line like `Admin setup code: <code>`.
3. Enter the code and choose a new password in the UI.

`GET /api/v1/auth/status` generates and logs the code only when no password
exists yet, so the code never leaks before setup is complete.

## Reset the password

Password resets use the same log-based pattern:

1. Open the login page and choose **Reset password**.
2. The backend logs a one-time reset code (`Admin password reset code: <code>`).
3. Enter the code and the new password in the UI.

Both setup and reset codes expire after
`ADMIN_RECOVERY_CODE_EXPIRE_MINUTES` (default `30`).

## Session expiry

You stay signed in while you keep using the dashboard: a session ends after 30 days
without activity, and after 90 days in any case. Resetting the password signs out every
browser. See [Authentication](/configuration/authentication) to change the limits, and
if you are still signed out every 24 hours.
