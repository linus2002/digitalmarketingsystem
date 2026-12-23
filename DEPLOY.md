# Deploying on Coolify

The app runs as one container: the API on port **4000**, which also serves the built React app. It needs a
PostgreSQL database next to it. There are two ways to set this up in a Coolify project; pick one.

## Option A: Docker Compose (app and database together)

1. In your Coolify project: **+ New → Public/Private Repository**, pick this repo and the `main` branch.
2. Build pack: **Docker Compose**, compose file `/docker-compose.yml`.
3. On the **app** service, set the domain (for example `https://marketing.getmeds.ph`). Coolify passes it to the app
   as `CLIENT_ORIGIN` and `PUBLIC_BASE_URL`, and creates the database user and password itself.
4. Fill in the environment variables below, then **Deploy**.

## Option B: Dockerfile plus a separate PostgreSQL resource

1. In the project: **+ New → Database → PostgreSQL** (version 17). Copy its **internal** connection URL.
2. **+ New → Public/Private Repository**, this repo, `main` branch, build pack **Dockerfile**.
3. Ports exposed: `4000`. Set the domain.
4. **Persistent storage**: add a volume for `/app/server/uploads` (uploaded images and videos) and, optionally,
   `/app/logs`. Without it, uploads are lost on every redeploy.
5. Set `DATABASE_URL` to the internal URL from step 1, `CLIENT_ORIGIN` and `PUBLIC_BASE_URL` to the domain from
   step 3, plus the variables below, then **Deploy**.

## Environment variables

Generate the secrets once on your computer with `npm run gen:keys` and paste them into Coolify.

| Variable | Needed | What to put |
|---|---|---|
| `JWT_SECRET` | yes | From `gen:keys`. |
| `DATA_ENCRYPTION_KEY` | yes | From `gen:keys`. **If you move an existing database over, use the same key it was made with**, or saved contact details can't be read. Back it up somewhere safe. |
| `DATABASE_URL` | Option B | The PostgreSQL internal URL. (Option A sets it.) |
| `CLIENT_ORIGIN`, `PUBLIC_BASE_URL` | Option B | The app's `https://` address. (Option A sets them.) |
| `PUBLIC_FORM_ORIGINS` | yes | Your website's address(es), comma-separated, for the public inquiry form. |
| `PRIVACY_POLICY_URL` | yes | Your real privacy policy (the app refuses to start with the placeholder). |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | first deploy | Creates the first admin on an empty database (password 12+ characters). Remove the password after the first sign-in. |
| `ANTHROPIC_API_KEY` | for AI | Or `AI_PROVIDER=ollama` with `OLLAMA_URL`. |
| `META_APP_SECRET`, `META_VERIFY_TOKEN` | for Facebook | From the Meta app. The Page ID and token can also be set in Settings. |
| `PUBLISH_DRY_RUN`, `MESSENGER_DRY_RUN` | | Both default to `true` (test mode). Set to `false` only when you're ready to post and reply for real. |

The image already sets `NODE_ENV=production`, `COOKIE_SECURE=true` and `TRUST_PROXY=true`, which the app requires behind
Coolify's HTTPS proxy. Every other variable in `.env.example` can be added the same way.

## What happens on each start

1. New database migrations are applied (it waits up to a minute for PostgreSQL).
2. On an empty database only: the first admin and the default settings are created.
3. The API starts. If it crashes it's restarted and the admins get an alert.

Coolify's health check uses `/api/health`, which also checks the database.

## After the first deploy

- **Meta webhook**: set the callback URL to `https://<your domain>/api/webhooks/meta` with your `META_VERIFY_TOKEN`.
- **Sign-in callbacks** for YouTube, TikTok and LinkedIn: `https://<your domain>/api/oauth/<platform>/callback`.
- **Stopping cleanly**: in Option B, raise the container's stop timeout (for example 5 minutes) so a video that is
  being uploaded can finish before a redeploy. Option A already sets this.

## Not included in the image

- **The Caption Bot's video listening** (speech to text) is off: it needs an ffmpeg build with the `whisper` filter and
  the model files, which this image doesn't include. The app reports it as "Listening to videos is turned off".
- **Local AI (Ollama)** isn't in the image. Run it as its own service and point `OLLAMA_URL` at it, or use Claude.
