# SafeFamily

SafeFamily is a personal family dashboard and parental control backend that
combines URL monitoring, rule automation, and planning tools with a lightweight
notesync API. It started as a safer-browsing tool and grew into a daily planner
and notes system.

This repo is opinionated and assumes integrations like AdGuard Home and a router
gateway. It is usable as a reference implementation even if you replace those
integrations.

## Highlights
- URL log ingestion and analysis to surface suspicious domains.
- Admin UI to review suspicious entries and manage block lists and filter rules.
- Rule toggles for AdGuard and router traffic control with cooldown safeguards.
- Scheduler with APScheduler plus Postgres advisory locks for safe multi-process jobs.
- Notesync API with LWW conflict handling, tags, and media attachments.
- Todo planner with time slots and a completion heatmap.
- Notifications via email, Discord webhooks, and local Hammerspoon alerts.
- Auto Git export/import for block list rules.
- Read-only code browser (`/code/`, admin only) that renders a folder of `.md`
  and `.py` files for code reading.

## Architecture
- Nginx -> Gunicorn -> Flask -> PostgreSQL
- Integrations: AdGuard Home API, router gateway, SMTP, Discord, Hammerspoon, Git

## Tech stack
- Python 3.11, Flask, Flask-SQLAlchemy, Flask-JWT-Extended
- APScheduler, pandas, psycopg2
- Jinja2 templates, hand-maintained plain CSS, pytest

## Project layout
- `src/safe_family/app.py` app factory and blueprint registration
- `src/safe_family/api/` notesync and auth exchange endpoints
- `src/safe_family/notesync/` sync service and schemas
- `src/safe_family/urls/` log receiver, analyzer, blocking, suspicious review
- `src/safe_family/todo/` planning UI and task management
- `src/safe_family/rules/` scheduler and rule automation
- `src/safe_family/notifications/` email, Discord, and desktop alerts
- `src/safe_family/auto_git/` rule export/import and auto-commit
- `scripts/` helper scripts, `schema.sql` (full DDL), `db_export.py` (backup/export)
- `deploy/` gunicorn, nginx, systemd configs
- `docs/` API, architecture, and implementation notes

## Quickstart (local dev)
1) Create a virtualenv and install dependencies:
```bash
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
pip install -e .
```

2) Configure environment variables (see Configuration).

3) Prepare the database. `scripts/schema.sql` creates every table in one shot
(both the SQLAlchemy ones and the raw-SQL ones), so it is the shortest path:
```bash
psql -d safefamily < scripts/schema.sql
python scripts/migrate.py
```
`migrate.py` is required, not optional: it adds what is newer than the
`schema.sql` snapshot (for example `users.is_approved`, which every login reads,
and the `lotto_photos` table). It is safe to re-run, so run it after every
update too.

Regenerate `schema.sql` from a live database with `python scripts/db_export.py schema`.

If you would rather build it piecemeal:
- SQLAlchemy models expect tables for users and notes.
- Notesync tables are provided in `scripts/notesync_schema.sql`.
- Other features use raw SQL tables (logs, suspicious, block_list, schedule_rules,
  todo_list). See `docs/implementation.md` for the table list.

4) Run the app:
```bash
python run.py
```
or
```bash
flask --app src.safe_family.app run
```

## Dockerization

SafeFamily can be run as a multi-container application using Docker Compose.

### 1. Build and Run
Ensure you have a `.env` file configured (see [Configuration](#configuration)). Then run:
```bash
docker-compose up -d --build
```
This will start:
- **db**: PostgreSQL 15 (data persisted in `db_data` volume).
- **app**: Flask backend running on Gunicorn.
- **proxy**: Nginx acting as a reverse proxy (handles SSL/HTTP).

### 2. Database Initialization
On the first run — and only then, when the `db_data` volume is still empty — the
`db` service imports everything in `deploy/init_db/`. `dump.sql` there is a
schema-only copy of `scripts/schema.sql`, refreshed automatically by
`python scripts/db_export.py schema`, so it creates all 23 tables and carries no
rows and no credentials.

That directory is gitignored, so `dump.sql` is per-host and a fresh clone starts
without one. Seed it from the tracked schema before the first `docker compose up`,
or the database comes up empty — nothing in the app creates tables at runtime:
```bash
mkdir -p deploy/init_db && cp scripts/schema.sql deploy/init_db/dump.sql
```
From then on `python scripts/db_export.py schema` keeps it in step by itself.

After docker up, run `docker exec safefamily_app python scripts/migrate.py`. With
a schema-only `dump.sql` this is still required: migrate is a no-op for the DDL,
but it seeds the `audit_item` rows used by the `/todo` audit matrix.

A fresh instance has no users. Create the first one at `POST /auth/register`.
See [Database Export and Import](#6-database-export-and-import) to restore real
data instead.

### 3. Key Mounts and Overrides
- **Logs**: Backend logs are mirrored to the local `./logs` directory.
- **SSH Keys**: `SSH_KEY_DIR` (default `~/.ssh`) is mounted read-only to `/home/app/.ssh` in the `app` container to support Git operations. Prefer a folder that holds only a deploy key for the rules repository; see [Running as a non-root user](#running-as-a-non-root-user).
- **AdGuard Rules**: The directory specified by `HOST_ADGUARD_RULE_PATH` in your `.env` is mounted to allow rule manipulation.

#### Running as a non-root user
The `app` container runs as the unprivileged user `app`, not root. Files it
touches on the host must belong to the same uid/gid:

```bash
# .env — only needed when `id -u` / `id -g` are not 1000
APP_UID=1000
APP_GID=1000
# A folder with just the rules repo's deploy key, instead of all of ~/.ssh
SSH_KEY_DIR=/home/you/.ssh-safefamily
```

- `./logs` and the `HOST_ADGUARD_RULE_PATH` repo must be writable by that user
  (`sudo chown -R $(id -u):$(id -g) logs` if an older root-run container
  created them).
- Rebuild after changing the uid: `docker-compose up -d --build app`.
- To use a dedicated deploy key: `ssh-keygen -t ed25519 -f ~/.ssh-safefamily/id_ed25519`,
  add the `.pub` as a **deploy key with write access** on the rules repository
  only, and copy your `known_hosts` into the same folder. A leaked deploy key
  can push to that one repository and nothing else.
- Commands that need root inside the container: `docker exec -u root safefamily_app ...`.

### 4. Useful Commands
- **Start / Stop (daily use)**: `docker compose start` / `docker compose stop`
- **View Logs**: `docker-compose logs -f app`
- **Restart App**: `docker-compose restart app`
- **Rebuild and Restart**: `docker-compose up -d --build app`
- **Run Migrations/CLI**:
  ```bash
  docker-compose exec app python -m safe_family.cli.analyze --range last_5min
  ```
- **Prune Cache** (safe — never touches volumes):
  ```bash
  docker builder prune -af    # build cache; regrows on every rebuild
  docker image prune -f       # dangling/untagged layers only
  sudo journalctl --vacuum-size=500M
  sudo systemctl restart systemd-journald
  ```
  Do **not** use `docker image prune -a` here: the `app` image is built locally
  and old builds are unrecoverable once pruned. To stop the journal regrowing,
  set `SystemMaxUse=500M` in `/etc/systemd/journald.conf`.

### 5. Database Persistence

The `db` service maps `db_data:/var/lib/postgresql/data`. This is a **named
volume**, not a bind mount, so the two halves mean different things:

- `/var/lib/postgresql/data` — PGDATA *inside the container*.
- `db_data` — a Docker-managed volume (declared under top-level `volumes:`),
  which Compose namespaces as `safefamily_db_data`.

Resolve the real host directory with:
```bash
docker volume inspect safefamily_db_data --format '{{.Mountpoint}}'
```

On this host Docker is installed via **snap**, so the data root is
`/var/snap/docker/common/var-lib-docker/...` rather than the usual
`/var/lib/docker/...`. Don't assume the path — always inspect it. Note that
`/var/lib/postgresql/14/main` (a native apt Postgres install) is unrelated to
this stack.

**Safe** — data survives all of these: `docker compose stop`/`start`,
`docker compose down` then `up`, container recreation, image rebuilds, and the
prune commands listed above.

**Destroys the database** — never run these against this stack:
```bash
docker compose down -v              # -v removes named volumes
docker volume rm safefamily_db_data
docker system prune --volumes
```

Because a named volume is less discoverable than a bind mount, take logical
backups rather than relying on the volume alone — see
[Database Export and Import](#6-database-export-and-import) below. If you would
rather have the data at a visible host path, switch line 13 of
`docker-compose.yml` to a bind mount and migrate the existing contents.

### 6. Database Export and Import

Three artifacts, with different audiences:

| File | Contains | Shareable |
|---|---|---|
| `scripts/schema.sql` | DDL only — 23 tables, indexes, constraints, sequences. No rows. | Yes, it is tracked in git |
| `deploy/init_db/dump.sql` | The same DDL, for Docker first-boot. Gitignored, per-host. | Yes, same content |
| `backup/data-<date>.sql` | Rows, minus the bulky tables; credentials scrubbed | Yes, with the caveat below |
| a plain `pg_dump` | Everything, including live password hashes and emails | **No** |

#### Export

```bash
python scripts/db_export.py            # both files
python scripts/db_export.py schema     # scripts/schema.sql (+ deploy/init_db/dump.sql)
python scripts/db_export.py data       # backup/data-<date>.sql only
```

The `schema` export also mirrors itself into `deploy/init_db/dump.sql` whenever
that directory exists, so Docker's first-boot init cannot drift from the live
schema. It refuses to overwrite a `dump.sql` that has rows in it — a full
dump is somebody's backup and carries live password hashes — and says so instead
of clobbering it; move that file aside if you want it replaced. A schema-only
file is replaced whoever wrote it, since it is reproducible.

Run it from the host, not inside the app container. It shells into `safefamily_db`
and reads `$POSTGRES_USER` / `$POSTGRES_DB` there, so no `source .env` is needed
and the DB password never leaves the container.

What the `data` export does:

- **Empties** `logs`, `logs_daily`, `suspicious`, `media`, `token_blocklist`,
  `auth_codes` — roughly 400 MB down to ~180 KB. It uses `--exclude-table-data`,
  not `--exclude-table`, so the tables are still *created*; that matters because
  the raw-SQL tables have no ORM to recreate them on the far side.
- **Scrubs** `users.password_hash` to `!`, and `users.email` to
  `z***a1b2c3@example.invalid`. The blur is deterministic (stable diffs between
  runs) and distinct per input, which it has to be — `users.email` is UNIQUE, so
  a flat mask would collide and break the restore.
- **Keeps the users rows.** `todo_list`, `long_term_goals`, `long_term_goals_his`
  and `user_rule_assignment` all have FKs onto `users.id`, and `pg_dump` adds
  constraints *after* loading data, so dropping users entirely makes the restore
  die at `ADD CONSTRAINT`. Scrubbing in place avoids that.
- **Verifies before it hands you the file.** It reads the live hashes and emails
  back out of Postgres and searches the finished dump for them. On any hit it
  deletes the dump and exits non-zero. It also refuses to write if a scrubbed
  column has been renamed, or if the users `COPY` block never appeared.

Add more columns to scrub by editing `SCRUB` in the script — e.g. `notes.content`
and `todo_list` task text are still plaintext, which is fine for your own backup
but not if the file leaves the machine.

For a full unsanitized dump (local disaster recovery only, never for sharing):
```bash
docker exec safefamily_db sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' \
  | gzip > backup/full-$(date +%F).sql.gz
```

#### Import

Into a scratch database, to test a backup without touching the live one:
```bash
docker exec safefamily_db sh -c 'psql -U "$POSTGRES_USER" -d postgres -c "CREATE DATABASE restore_test;"'
docker exec -i safefamily_db sh -c 'psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d restore_test' < scripts/schema.sql
docker exec -i safefamily_db sh -c 'psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d restore_test' < backup/data-2026-09-15.sql
docker exec safefamily_db sh -c 'psql -U "$POSTGRES_USER" -d postgres -c "DROP DATABASE restore_test;"'
```
Schema first, then data — the data dump is `--data-only` and has no `CREATE TABLE`.
`ON_ERROR_STOP=1` makes psql abort on the first error instead of leaving a
half-restored database behind.

To replace the live database, stop the app first so nothing holds a connection:
```bash
docker compose stop app
docker exec safefamily_db sh -c 'psql -U "$POSTGRES_USER" -d postgres \
  -c "DROP DATABASE \"$POSTGRES_DB\";" -c "CREATE DATABASE \"$POSTGRES_DB\";"'
docker exec -i safefamily_db sh -c 'psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < scripts/schema.sql
docker exec -i safefamily_db sh -c 'psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < backup/data-2026-09-15.sql
docker compose start app
docker exec safefamily_app python scripts/migrate.py
```

Restoring a full gzipped dump instead (it already contains its own DDL, so no
`schema.sql` step):
```bash
gunzip -c backup/full-2026-09-16.sql.gz \
  | docker exec -i safefamily_db sh -c 'psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

#### Gotchas

- **Restore inside the container, not with the host's psql.** These dumps come
  from pg_dump 15.16 and open with `\restrict`, which the host's psql 14.24 does
  not recognise (`invalid command \restrict`). `scripts/schema.sql` is written
  with those lines stripped, so it loads under either client; `backup/data-*.sql`
  keeps them on purpose, since they are what stops psql meta-commands smuggled in
  through dumped row data.
- **After a sanitized restore nobody can log in** — every `password_hash` is `!`.
  Set one:
  ```bash
  docker exec safefamily_app python -c "
  from src.safe_family.app import create_app
  from src.safe_family.core.models import User
  app = create_app()
  with app.app_context():
      user = User.get_user_by_username('zz1')
      user.set_password('choose-a-new-one')
      user.save()
  "
  ```
- The emptied tables restore as empty tables, not missing ones. `/suspicious` and
  the analyzer pages will simply have no history until new AdGuard logs arrive.
- `backup/` is gitignored, as is `deploy/init_db/`.

### 7. Monitoring and Encrypted Backups
Prometheus, Grafana and Alertmanager (disk space, database size and health,
per-container CPU/memory, nginx load, website/TLS checks, email alerts) and the
age-encrypted weekly database backup are described in
[docs/monitoring.md](docs/monitoring.md); set it up with
[docs/operations-checklist.md](docs/operations-checklist.md), starting with
`sudo scripts/monitoring/preflight.sh --deep`. Quick start:
```bash
# .env: GRAFANA_ADMIN_PASSWORD=... and
# COMPOSE_FILE=docker-compose.yml:deploy/monitoring/docker-compose.monitoring.yml
docker compose up -d                      # Grafana on https://<site>/grafana/ (LAN only)
sudo systemctl start safefamily-backup    # after the one-time setup in the doc
```

### 8. Code Browser
Browse a folder of code explanations at `https://<site>/code/`. Admins only: the
**Code** link appears in the top bar for admins; everyone else is sent to login.

```bash
# .env: pick the host folder to show (mounted read-only at /srv/code)
HOST_CODE_BROWSER_PATH=/home/zzuse/code/armpi_ultra

docker-compose up -d --build app   # first time: picks up the new code
docker compose up -d app           # later: after changing the folder in .env
```

- Folders list their subfolders plus `.md` and `.py` files, and show the
  folder's `README.md` below the list.
- `.md` files are rendered like blog posts (sanitized, relative links and
  images work); `.py` files get syntax colours and clickable line numbers, so
  `.../demo.py#L-42` links straight to line 42.
- Files are read fresh on every request (no cache, no restart after edits).
  Hidden names (`.git`, `.env`), `__pycache__`, paths outside the folder, and
  files over 2 MB are not served.
- Running without Docker: set `CODE_BROWSER_ROOT=/path/to/folder` instead.

### 9. Host Maintenance Notes
- Snap auto-refreshes Docker several times a day (`snap refresh --time`). A
  refresh restarts the daemon and briefly stops containers; `restart: always`
  brings them back, but the timing is not under your control. Use
  `snap refresh --hold` or a maintenance window if that matters.
- Postgres publishes `5432` on all interfaces (`0.0.0.0`), not just localhost —
  intentional for remote pgAdmin, but it should be firewalled.

## Tests
Run the full suite with coverage enforcement:
```bash
pytest -q
```

Run a targeted test without coverage (useful for quick iterations):
```bash
pytest -q tests/test_misc_routes.py::test_notes_media_public_note_for_other_user --no-cov
```

Run with coverage but disable the fail-under gate:
```bash
pytest -q tests/test_misc_routes.py::test_notes_media_public_note_for_other_user --cov-fail-under=0
```

### CSS
`src/safe_family/static/css/styles.css` is hand-maintained plain CSS — edit it directly, no build step needed.

### Login page background
On desktop the login page shows a live three.js lake (`static/js/login_lake.js`; three.js r185 is vendored unmodified in `static/vendor/three/`). `static/img/login_lake.webp` is a still of the same scene. It shows while the lake loads, and stays when the visitor prefers reduced motion or the machine has no usable GPU. Phones load neither. After 10 seconds without mouse or keyboard input the login card fades out to show the view, and any input brings it back (`IDLE_MS` in `templates/auth/login.html`). After changing how the scene looks, replace the still with a new 1600×900 screenshot of the canvas.

## Configuration
SafeFamily reads environment variables (dotenv supported).

Minimum for local development:
- `FLASK_SQLALCHEMY_DATABASE_URI`
- `FLASK_APP_SECRET_KEY`
- `FLASK_JWT_SECRET_KEY`
- `DB_PARAMS` (JSON string used by psycopg2, required by log, todo, and rules features)

Example `DB_PARAMS`:
```
{"dbname":"safefamily","user":"safefamily","password":"secret","host":"localhost","port":5432}
```

Accounts:
- Sign-up is open, but a new account is **unapproved**: it gets its own todo
  list, notes and draft blog posts, and nothing else. Approve family members
  under **MGMT → Accounts**. Only approved accounts (and the admin) can use the
  rule buttons that change the network filter, trigger email/Discord
  notifications, or publish public blog posts.
- `ALLOW_REGISTRATION`: set to `False` to refuse new accounts entirely (register
  form, `POST /auth/register`, and first-time Google/GitHub sign-in). Default
  `True`.
- Google/GitHub sign-in only uses an email the provider has verified, and only
  matches an existing account by email if that account was itself created by
  Google/GitHub sign-in. An account made with the register form is reached with
  its password only.
- Usernames are unique. A Google/GitHub display name that is already taken gets
  a suffix (`Alex-2`).

Notesync:
- `NOTESYNC_API_KEY`
- `NOTESYNC_AUTH_CODE_TTL_SECONDS`
- `NOTESYNC_MAX_REQUEST_BYTES`
- `NOTESYNC_CALLBACK_URL`

Integrations (optional, feature-specific):
- AdGuard Home: `ADGUARD_HOSTPORT`, `ADGUARD_USERNAME`, `ADGUARD_PASSWORD`,
  `ADGUARD_RULE_PATH`
- Router: `ROUTER_IP`
- Email: `MAIL_ACCOUNT`, `MAIL_PASSWORD`, `MAIL_PERSON_LIST`
- Discord: `DISCORD_WEBHOOK_URL`
- Hammerspoon: `HAMMERSPOON_ALERT_URL`
- OAuth: `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_ID`,
  `GOOGLE_CLIENT_SECRET`, `GOOGLE_CLIENT_PROJECT_ID`, `GOOGLE_CALLBACK_ROUTE`
- Code browser: `HOST_CODE_BROWSER_PATH` (Docker: host folder to mount) or
  `CODE_BROWSER_ROOT` (folder path read by the app; default `/srv/code`)

## API
- Notesync endpoints live under `/api` and require `X-API-Key` + JWT.
- See `docs/api.md` for request/response examples.

## CLI and jobs
- `python -m safe_family.cli.analyze --range last_5min` runs log analysis.
- Scheduled rules are managed in the UI and executed by APScheduler
  (see `src/safe_family/rules/scheduler.py`).

## Deployment
- See `INSTALL.md` for full setup steps.
- Nginx/Gunicorn/systemd configs live in `deploy/`.
- Architecture overview: `docs/architecture.md`.

## License
MIT. See `LICENSE`.
