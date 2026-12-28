# Deploying on Coolify

The app runs as one container: the API on port **4000**, which also serves the built React app. It needs a
PostgreSQL database next to it. There are two ways to set this up in a Coolify project; pick one.

**For production, Option B is recommended**: a separate PostgreSQL resource can use Coolify's scheduled backups.
Option A keeps the database inside the compose stack, where you have to set up backups yourself (see
[Backups](#backups)).

## Option A: Docker Compose (app and database together)

1. In your Coolify project: **+ New → Public/Private Repository**, pick this repo and the `main` branch.
2. Build pack: **Docker Compose**, compose file `/docker-compose.yml`.
3. On the **app** service, set the domain (for example `https://marketing.getmeds.ph`). Coolify passes it to the app
   as `CLIENT_ORIGIN` and `PUBLIC_BASE_URL`, and creates the database user and password itself (letters and digits
   only, so they're safe inside the connection URL).
4. Fill in the environment variables below, then **Deploy**. The deploy stops with a message if a required one is
   missing.

The uploads, logs and database live in named volumes (`uploads`, `logs`, `pgdata`) that survive redeploys. The
container's stop timeout is already 5 minutes (`stop_grace_period`).

## Option B: Dockerfile plus a separate PostgreSQL resource

1. In the project: **+ New → Database → PostgreSQL** (version 17). Copy its **internal** connection URL. Turn on
   **scheduled backups** for it (Coolify can keep them locally or send them to S3-compatible storage).
2. **+ New → Public/Private Repository**, this repo, `main` branch, build pack **Dockerfile**.
3. Ports exposed: `4000`. Set the domain.
4. **Persistent storage**: add a volume for `/app/server/uploads` (uploaded images and videos) and, optionally,
   `/app/logs`. Without it, uploads are lost on every redeploy. A host folder works too: the container makes it
   writable for its `node` user at start.
5. Set `DATABASE_URL` to the internal URL from step 1, `CLIENT_ORIGIN` and `PUBLIC_BASE_URL` to the domain from
   step 3 (`https://…`), plus the variables below, then **Deploy**. If you write the database password into the URL
   yourself, percent-encode characters such as `@`, `:`, `/` and `#`.
6. **Stop timeout**: Docker's default is 10 seconds, which can cut off a video upload during a redeploy. Look in the
   application's settings in Coolify for a stop timeout / stop grace period (depending on your Coolify version it
   may be under **Advanced**, or set as a custom Docker option such as `--stop-timeout 300`) and set it to 300
   seconds. This depends on your Coolify version, so check it there. Without it, a post that is being sent during a
   redeploy is cut off and marked failed for you to check (it's never sent twice).

## Environment variables

Generate the secrets once on your computer with `npm run gen:keys` and paste them into Coolify. The build needs
none of these: when adding a secret, leave **"Available at build time"** (build variable) **unticked**, so it isn't
baked into the image build.

| Variable | Needed | What to put |
|---|---|---|
| `JWT_SECRET` | yes | From `gen:keys`. |
| `DATA_ENCRYPTION_KEY` | yes | From `gen:keys`. **If you move an existing database over, use the same key it was made with**, or saved contact details can't be read. Back it up somewhere safe. |
| `DATABASE_URL` | Option B | The PostgreSQL internal URL. (Option A sets it.) |
| `CLIENT_ORIGIN`, `PUBLIC_BASE_URL` | Option B | The app's `https://` address. (Option A sets them.) |
| `PUBLIC_FORM_ORIGINS` | yes | Your website's address(es), comma-separated, for the public inquiry form. |
| `PRIVACY_POLICY_URL` | yes | Your real privacy policy's `https://` address (the app refuses to start with the placeholder). |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | first deploy | Creates the first admin on an empty database (password 12+ characters). Without them the container stops with a message instead of starting an app nobody can sign in to. Remove the password after the first sign-in. |
| `ANTHROPIC_API_KEY` | for AI | Or `AI_PROVIDER=ollama` with `OLLAMA_URL`. |
| `META_APP_SECRET`, `META_VERIFY_TOKEN` | for Facebook | From the Meta app. The Page ID and token can also be set in Settings. |
| `PUBLISH_DRY_RUN`, `MESSENGER_DRY_RUN` | | Both default to `true` (test mode). Set to `false` only when you're ready to post and reply for real. |
| `TRUST_PROXY` | | Leave unset (the image sets `true`: one proxy, Coolify's). If Cloudflare's proxy (orange cloud) is in front of Coolify, set `2`; then check that the sign-in rate limits and logs show visitors' addresses, not Cloudflare's. |
| `SHUTDOWN_WAIT_SECONDS` | | How long a redeploy waits for a post being sent to finish (default 240). Keep it at least 45 seconds below the stop timeout (5 minutes). |
| `DATA_ENCRYPTION_KEY_OLD` | | Only while changing the encryption key; see [Changing the encryption key](#changing-the-encryption-key). |

Other optional settings from `.env.example` can be added the same way: `DATA_HMAC_KEY`, `SESSION_HOURS`,
`BUSINESS_NAME`, `ADMIN_NAME`, `CLAUDE_MODEL`, `AI_TIMEOUT_MS`, `AI_FOR_INQUIRIES`, `AI_MAX_CONCURRENT`, `OLLAMA_*`,
`META_*`, `TIKTOK_CONVERT_VIDEO`, `SCHEDULER_ENABLED`, `SCHEDULER_INTERVAL_SECONDS`, `ANALYTICS_SYNC_HOURS`,
`TRENDS_AUTO_REFRESH_MINUTES`, `WEEKLY_DIGEST`, `MORNING_BRIEF`, `NEWSAPI_KEY`, `NCBI_API_KEY`, `LOG_DEBUG`,
and the email settings below.
An empty value means "use the default". (Option A passes exactly these through `docker-compose.yml`; a variable
that isn't listed there doesn't reach the app.)

**Email (optional).** The weekly digest can be emailed as a PDF to managers every Monday. Email stays off until
`SMTP_HOST` and `MAIL_FROM` are set; then an administrator switches it on and chooses who gets it under
**Settings → Email reports**, where **Send me a test** checks the setup.

| Variable | Example | What it does |
|---|---|---|
| `SMTP_HOST` | `smtp.gmail.com` | Your email provider's SMTP server. Empty = no email. |
| `SMTP_PORT` | `587` | 587 (STARTTLS, the default) or 465. |
| `SMTP_SECURE` | `true` | Only for port 465. |
| `SMTP_USER`, `SMTP_PASS` | | The sending account. For Gmail or Google Workspace, an app password, not the normal one. Keep `SMTP_PASS` a secret in Coolify. |
| `MAIL_FROM` | `GetMeds Marketing <marketing@yourdomain.ph>` | The sender people see. Use an address the SMTP account may send as, or the email may land in spam. |
| `EMAIL_DRY_RUN` | `true` | Builds the emails but doesn't send them (for trying it out). |

**Don't set these in Coolify**: the image sets them, and the app relies on the image's values.

| Variable | Set by the image to | Why |
|---|---|---|
| `NODE_ENV` | `production` | Production checks and serving the React app. |
| `HOST`, `PORT` | `0.0.0.0`, `4000` | Coolify's proxy and the health check reach port 4000. |
| `COOKIE_SECURE` | `true` | The session cookie only travels over HTTPS. |
| `LOG_DIR` | `/app/logs` | Where the persistent log volume is mounted. |
| `FFMPEG_PATH` | (ffmpeg on the PATH) | The image's ffmpeg. |
| `WHISPER_ENABLED`, `WHISPER_*` | `false` | The image's ffmpeg can't listen to videos (see below). |

## What happens on each start

1. The settings are checked; a missing or unsafe one stops the container with a message saying which.
2. New database migrations are applied. While PostgreSQL can't be reached yet it tries again for about a minute;
   any other database error (a wrong password, a failing migration) stops at once with its message.
3. On an empty database only: the first admin and the default settings are created (or the container stops if
   `ADMIN_EMAIL` / `ADMIN_PASSWORD` are missing).
4. The API starts as the unprivileged `node` user. If it crashes it's restarted and the admins get an alert.

Coolify's health check uses `/api/health`, which also checks the database.

## After the first deploy

- **Meta webhook**: set the callback URL to `https://<your domain>/api/webhooks/meta` with your `META_VERIFY_TOKEN`.
- **Sign-in callbacks** for YouTube, TikTok and LinkedIn: `https://<your domain>/api/oauth/<platform>/callback`.

## Backups

Back up **both** the database and the uploaded files (`/app/server/uploads`); posts point at the uploaded images and
videos. Keep `DATA_ENCRYPTION_KEY` (and `DATA_HMAC_KEY`, if set) somewhere safe too: a database backup is useless
without it.

- **Option B**: use the PostgreSQL resource's scheduled backups in Coolify.
- **Option A**: Coolify's scheduled database backups are for PostgreSQL resources, not for a database inside a
  compose stack, so make a dump yourself. On the server (for example from a daily cron job), with the db
  container's name from `docker ps`:

  ```sh
  docker exec <db-container> sh -c 'pg_dump -U "$POSTGRES_USER" -d getmeds -Fc' > getmeds-$(date +%F).dump
  ```

  and copy the file off the server. Restore into an empty database with
  `docker exec -i <db-container> sh -c 'pg_restore -U "$POSTGRES_USER" -d getmeds' < getmeds-<date>.dump`.
- **Uploads**: copy the `uploads` volume (Option A) or the storage you added for `/app/server/uploads` (Option B)
  off the server regularly, for example with a host cron job and `rsync`, or Coolify's volume backup if your version
  has one.

## Recovering

- **"The database is empty, so the first admin must be created"**: set `ADMIN_EMAIL` and `ADMIN_PASSWORD`
  (12+ characters) in the Environment Variables and redeploy. To create the admin by hand instead, open Coolify's
  terminal on the app container and run:

  ```sh
  cd /app/server && ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a long password' node dist/db/seed.js
  ```

  (The seed only creates an admin while there are no users.)

## Changing the encryption key

1. Take a database backup.
2. Make a new key with `npm run gen:keys` on your computer.
3. In Coolify: set `DATA_ENCRYPTION_KEY` to the new key and `DATA_ENCRYPTION_KEY_OLD` to the old one. If
   `DATA_HMAC_KEY` is empty, set it to the **old** key and keep it that way. Redeploy.
4. In Coolify's terminal on the app container, re-encrypt everything with the new key (safe to run again):

   ```sh
   cd /app/server && node dist/db/rotateKey.js
   ```

5. When it reports nothing left on an old key, remove `DATA_ENCRYPTION_KEY_OLD` and redeploy.

## Not included in the image

- **The Caption Bot's video listening** (speech to text) is off: it needs an ffmpeg build with the `whisper` filter and
  the model files, which this image doesn't include. The app reports it as "Listening to videos is turned off".
- **Local AI (Ollama)** isn't in the image. Run it as its own service and point `OLLAMA_URL` at it, or use Claude.
