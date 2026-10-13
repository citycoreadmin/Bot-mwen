# BOT MWEN Discord Ticket System

BOT MWEN runs the Discord bot and authenticated Express dashboard in one Node.js process. The dashboard lists every server where the signed-in user has **Manage Server** or **Administrator** permission, separates servers where the bot is installed, and provides a server-specific invite link. Each server's ticket panels, roles, settings, tickets, and activity logs are stored under that server's Discord guild ID in `dashboard/data/servers.json`. Private transcripts are stored separately under `dashboard/data/transcripts/`. The data directory is private and excluded from version control.

## Requirements

- Node.js 18 or newer
- A Discord bot invited to each server you want to manage
- A Discord application OAuth2 client configured with the dashboard callback URL

Keep your existing `.env` file and add the missing settings shown in `.env.example`—do not overwrite an existing `.env`. Set `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_REDIRECT_URI`, and a long random `SESSION_SECRET` (generate one with `openssl rand -hex 32`). In the Discord Developer Portal, add the exact value of `DISCORD_REDIRECT_URI` to the OAuth2 redirect URLs. BOT MWEN registers its callback route at the path in `DISCORD_REDIRECT_URI` and uses the complete configured URI for both the authorization redirect and code exchange. OAuth requests only the `identify` and `guilds` scopes. The dashboard checks the user's Discord server permissions before showing servers and before server-specific configuration operations; ticket data and actions additionally require a selected ticket-category staff role or Discord Administrator permission. The bot token and OAuth secret remain server-side.

Set **Allowed Staff Roles** separately on every ticket-panel button in **Ticket panels**. Search the role list and check or uncheck roles individually; selected roles are shown as removable chips, with up to 20 roles per category. No roles are selected automatically. Only the roles selected for that ticket category can view, claim, and respond to its tickets, while Discord Administrators retain access. Leaving the selection empty makes the category Administrator-only. Saving panel changes also updates permissions on existing tickets, and the bot reconciles ticket permissions when it starts.

When loading older configurations that stored one manually selected staff-role list for the whole server, BOT MWEN carries that list into categories that do not yet have their own role selection. Existing per-category selections are preserved and take precedence. This migration does not choose or infer any roles.

Ticket channels use a persistent, server-specific sequence (`ticket-0001`, `ticket-0002`, …). The next number is reserved in `dashboard/data/servers.json` before channel creation to avoid duplicates during concurrent requests and is initialized above existing saved ticket numbers and numbered channels. Ticket numbers are not reused after closure or deletion. The number is included in the welcome message, ticket activity logs, and dashboard. Authorized category staff can claim or reassign, close, reopen, delete, and download transcripts from the dashboard; deleting a ticket saves its transcript privately.

Closing a ticket starts an in-channel feedback request rather than immediately removing the creator's access. The creator selects a satisfaction response and then a 1–5 star rating using buttons; other users cannot submit feedback, and a ticket can receive only one rating. After the rating is submitted, the ticket is closed, the creator's access is removed, a transcript is saved privately, and a report is recorded in the configured ticket log channel. **Ticket settings** lets you choose a feedback timeout from 1 hour to 7 days (default: 24 hours); if the creator does not submit a rating before it expires, the ticket is closed and its transcript is saved without inventing a rating. Pending timeout deadlines are persisted and restored when the bot restarts. Reopening a ticket cancels its pending feedback request.

The bot needs View Channels, Manage Channels, Send Messages, Embed Links, and Read Message History in each server where tickets are used. Use **Invite BOT MWEN** on the server picker to authorize these permissions. Give the bot access to panel, ticket category, and log channels. Only start one BOT MWEN process for this bot token.

If you previously used the single-server `dashboard/data/tickets.json` format, keep `GUILD_ID` in `.env` for the first startup so BOT MWEN can migrate the stored settings into the new per-server `servers.json`. After the migration message appears, `GUILD_ID` is no longer required. Existing `.env` values are never printed by the setup instructions.

## Start

```sh
npm install
npm start
```

Open <http://127.0.0.1:3000>. The default bind address is local-only. For a public HTTPS deployment, set `HOST`, `DASHBOARD_ORIGIN`, and configure the matching HTTPS OAuth callback URL. Set `TRUST_PROXY=true` behind a trusted HTTPS reverse proxy such as Railway. Production startup requires `TRUST_PROXY=true`, a persistent `SESSION_SECRET`, and `REDIS_URL`; Redis-backed sessions are necessary for OAuth state and login sessions to survive restarts and work across replicas. Cookies remain HttpOnly and SameSite=Lax, and OAuth state validation remains enabled.

Run the automated checks with:

```sh
npm test
```

The dashboard does not expose the bot token or provide an unauthenticated endpoint for Discord actions. **Sync servers** refreshes the user's authorized server list. **Manage** opens settings for that server only; **Invite BOT MWEN** installs the bot in other authorized servers. A panel can be saved before publication; **Publish panel** posts it or updates its existing message in the selected channel. Discord API features require valid OAuth credentials, the bot to be online, and the requested bot permissions in the selected server.

## Deploy to Railway

Push this project to a **private** GitHub repository, then create a Railway project from that repository. Railway uses `railway.json` to run `npm start` and check `/api/session`. The server uses Railway's injected `PORT`; its container default bind address is `0.0.0.0`. Do not run a second bot service with the same Discord token.

Set these variables in the Railway service's **Variables** settings; never commit their values:

- `DISCORD_TOKEN` — Discord bot token.
- `DISCORD_CLIENT_ID` — Discord application/client ID.
- `DISCORD_CLIENT_SECRET` — Discord OAuth client secret.
- `DISCORD_REDIRECT_URI` — `https://<your-railway-domain>/auth/callback`; add this exact URL to the Discord Developer Portal OAuth2 redirect URLs.
- `SESSION_SECRET` — long random secret; generate a value locally with `openssl rand -hex 32`.
- `NODE_ENV` — `production`, so the dashboard uses secure cookies. The application refuses to start in production without `SESSION_SECRET`, `TRUST_PROXY=true`, and `REDIS_URL`.
- `HOST` — `0.0.0.0`.
- `DASHBOARD_ORIGIN` — `https://<your-railway-domain>` with no trailing slash.
- `TRUST_PROXY` — required as `true` for Railway's trusted HTTPS proxy so the app recognizes forwarded HTTPS requests and issues Secure cookies.
- `BOT_MWEN_DATA_DIR` — set this to the exact Railway volume mount path (recommended: `/app/dashboard/data`). `DATA_DIR` is also accepted as an alias if `BOT_MWEN_DATA_DIR` is unset.
- `REDIS_URL` — required in production; add a Redis service and set this to its private connection URL so OAuth state and sessions survive restarts and work across replicas.

Add a Railway **Volume** in the app service settings mounted at `/app/dashboard/data` and set `BOT_MWEN_DATA_DIR=/app/dashboard/data` (or set `DATA_DIR` to the exact same mount path). `railway.json` configures the start command and health check; Railway volume mounts are configured separately in the Railway service settings. This directory contains `servers.json` (or the legacy `tickets.json` during migration), per-server ticket counters/configurations, and private transcripts; without a persistent volume, Railway redeploys or restarts can lose that data. Do not put the contents of `dashboard/data` in GitHub. The bot logs which path variable it selected and whether the expected data files are present, then refuses to start if existing persistent data cannot be found rather than silently replacing saved settings with defaults; this check does not create the missing production data directory. Only set `ALLOW_EMPTY_TICKET_DATA=true` when this is confirmed to be a genuinely new install and no existing ticket data needs preservation. If this volume was newly attached to an existing deployment, pause further deployments, ensure the volume is mounted at the configured path, and restore a verified private backup into the volume without replacing any existing files. Confirm that `servers.json` (or `tickets.json` for a legacy migration) and `transcripts/` are present before restarting the app. Do not bypass the startup guard to recover an existing installation. `PORT` is supplied by Railway automatically and should not be set to a fixed value.

After changing the OAuth or session variables, redeploy the Railway service. Set `DISCORD_REDIRECT_URI` to the exact public callback URL (for example, `https://<your-railway-domain>/auth/callback`) and register the identical URL in the Discord Developer Portal. The dashboard logs whether proxy-aware secure cookies and Redis sessions are active, and records OAuth state failure categories without logging OAuth codes, tokens, or cookies.

To connect and publish the repository after creating it on GitHub:

```sh
git remote add origin https://github.com/<your-account>/<your-private-repository>.git
git add .
git commit -m "Prepare BOT MWEN for Railway deployment"
git push -u origin main
```

If your initial branch is not named `main`, use its actual name in the push command. Connect the repository in Railway and enable deployment from the branch you pushed. The bot token, OAuth secret, session secret, and ticket data remain outside the Git repository.
