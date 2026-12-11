# Blockaburra-API

The backend API for **Blockaburra**, an open-source, Aussie-flavoured fork of
[PenguinMod](https://penguinmod.com) (itself a Scratch mod). It runs as a
single dependency-free [Cloudflare Worker](https://workers.cloudflare.com)
backed by a [Cloudflare D1](https://developers.cloudflare.com/d1/) database,
so it fits comfortably in Cloudflare's free tier.

Live deployment: https://blockaburra-api.blockaburra.workers.dev
Home page: https://blockaburra.pages.dev

## What it does

- Accounts: register, log in/out, sessions (PBKDF2-SHA256 password hashing via
  WebCrypto, hashed session tokens stored in D1, HttpOnly cookie or Bearer
  token)
- Projects: list, search, create, read, update and delete project metadata
- Comments, likes and favourites
- A home-page-compatible `/api/v1/...` surface so the Blockaburra home page
  (forked from PenguinMod-Home) can talk to this API instead of PenguinMod's
  servers

Project files (pmp-protobuf data, costume/sound assets, thumbnails) are
stored in a private Backblaze B2 bucket via its S3-compatible API (SigV4
signing in the Worker); this Worker proxies all reads/writes after checking
D1 metadata, so the bucket never needs to be public. Until the B2 secrets
below are set, upload endpoints return `503 StorageNotConfigured`.

## Endpoints

### Core API

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/health` | Health check |
| POST | `/api/auth/register` | Create an account |
| POST | `/api/auth/login` | Log in |
| POST | `/api/auth/logout` | Log out |
| GET | `/api/auth/me` | Current user |
| GET | `/api/projects` | List public projects |
| POST | `/api/projects` | Create a project (auth) |
| GET | `/api/projects/:id` | Get a project |
| PATCH | `/api/projects/:id` | Update own project (auth) |
| DELETE | `/api/projects/:id` | Delete own project (auth) |
| GET | `/api/projects/:id/comments` | List comments |
| POST | `/api/projects/:id/comments` | Add a comment (auth) |
| POST | `/api/projects/:id/like` | Toggle like (auth) |
| POST | `/api/projects/:id/favourite` | Toggle favourite (auth) |
| POST | `/api/uploads/presign` | Not used; uploads go through `/api/v1/projects/uploadProject` |

### Home-page compatible API (`/api/v1`)

- `GET /api/v1/projects/frontpage` — latest/featured/voted project lists
- `GET /api/v1/projects/getprojects`, `searchprojects`,
  `getprojectsbyauthor`, `searchusers`, `getremixes`, `getproject`
- `GET /api/v1/projects/canuploadprojects`, `canviewprojects`
- `POST /api/v1/projects/uploadProject` (multipart: title/instructions/notes/
  remix/private + `jsonFile` protobuf + `assets[]` + `thumbnail`, auth, 5 MB cap)
- `POST /api/v1/projects/updateProject`, `hardDeleteProject` (owner/admin)
- `GET /api/v1/projects/getproject?requestType=metadata|thumbnail|protobuf`
- `GET /api/v1/projects/getprojectwrapper`, `getmyprojects`, `asset/<id>_<name>`,
  `backupassetget?asset_name=<id>_<name>`
- `GET /api/v1/misc/getStats`
- `POST /api/v1/users/createAccount`, `passwordlogin`, `logout`
- `GET /api/v1/users/userfromcode`, `extrainfostatus`, `userexists`,
  `profile`, `getusername`, `getpfp`, `getMyFeed`, `getmessages`

CORS is restricted to the origins in the `ALLOWED_ORIGIN` var.

## Setup

You need a free Cloudflare account and [Wrangler](https://developers.cloudflare.com/workers/wrangler/).

1. Create the D1 database:

   ```sh
   wrangler d1 create blockaburra
   ```

2. Put the returned `database_id` into `wrangler.toml` (the one committed
   here points at Blockaburra's own database; use yours for your fork).

3. Apply the schema:

   ```sh
   wrangler d1 execute blockaburra --file=schema.sql --remote
   ```

   This creates the `users`, `sessions`, `projects`, `comments`, `likes`
   and `favourites` tables.

4. Set `ALLOWED_ORIGIN` in `wrangler.toml` to your frontend's exact origin
   (comma-separated for several).

5. Deploy:

   ```sh
   wrangler deploy
   ```

6. Check it: open `https://<your-worker>.workers.dev/api/health`.

Backblaze B2 project storage: create a **private** bucket, then an
application key restricted to that bucket with read/write access. Add all
five values as Worker secrets (Cloudflare dashboard → Workers →
blockaburra-api → Settings → Variables and Secrets → Add → Secret), never
in git or chat:

- `B2_KEY_ID` and `B2_APPLICATION_KEY` — from the restricted app key
- `B2_BUCKET` — bucket name
- `B2_ENDPOINT` — the bucket's S3 endpoint, e.g.
  `https://s3.us-west-004.backblazeb2.com`
- `B2_REGION` — matching region, e.g. `us-west-004`

## Attribution and licences

Blockaburra is an open-source fork of PenguinMod. This API is original code
written for Blockaburra to replace PenguinMod's Node/MongoDB/MinIO backend
with a Workers + D1 implementation; see [LICENSE-NOTES.md](LICENSE-NOTES.md)
for how the upstream components' licences apply across the Blockaburra
repositories.

Blockaburra is not affiliated with or endorsed by PenguinMod, Scratch,
TurboWarp, the Scratch Team, or the Scratch Foundation. Scratch is a product
of the Scratch Foundation (https://scratch.mit.edu).

## Part 3 notes (2026-12-11)

- Scratch sign-in removed: `method=scratch` and `scratchcallback` return
  `410 Gone`. Existing accounts keep working with password/GitHub/Google.
- Rate limiting is Worker/D1 based (hashed IP keys, no raw IPs stored):
  sign-up 10/hour/IP, login 30/15min/IP, upload 30/hour/user,
  comments 30/10min/user, reports 20/hour/user, studios 10/hour/user.
  Turnstile still guards sign-up/login. Upload cap stays 5 MB.
- Error monitoring: unhandled errors are logged as structured JSON to
  Cloudflare Workers Logs and the last 200 are kept in D1 `error_log`,
  visible to admins at `GET /api/v1/admin/errors` and in the admin panel.
  Live tail: Cloudflare dashboard → Workers → blockaburra-api → Logs.
- Private projects: only owner/admin can read metadata, file, assets,
  thumbnail or comments; public listing/search/frontpage/remixes/studios
  exclude them. The editor loads a private project with a short-lived
  (2 hour), project-scoped access token from
  `POST /api/v1/projects/accesstoken` passed as `?bauth=`.
- Comments: `GET/POST /api/v1/projects/comments`,
  `POST /api/v1/projects/deletecomment` (own or admin).
- Studios: `GET /api/v1/studios/list|search|get`,
  `POST /api/v1/studios/create|join|leave|addproject|removeproject|delete`.
- Account deletion: `POST /api/v1/users/deleteownaccount`
  (password-confirmed; admin accounts cannot delete themselves there).
  Deletes projects/files in B2, avatar, comments, sessions and OAuth links.
- Moderation: report project/user/comment/studio, admin queue in the
  panel, feature/unfeature, soft/hard reject + restore, ban (enforced at
  login and on authenticated requests), hard delete project/account.

### Backups

- D1 metadata export (admin only, no password hashes/sessions):
  `GET /api/v1/admin/export` downloads `blockaburra-d1-export.json`.
  For a full D1 backup use Cloudflare dashboard → D1 → blockaburra →
  Time Travel / export, or `wrangler d1 export blockaburra --remote`.
- B2: project files live in the private bucket under `projects/<id>/`
  and avatars under `avatars/`. In the Backblaze console, set a lifecycle
  rule to keep prior versions for e.g. 30 days so accidental deletes are
  recoverable, and do not make the bucket public — the Worker proxies
  every read after checking D1. A scheduled D1→B2 export was not added:
  it would need a cron trigger plus the same B2 secrets in a second
  schedule; the admin export above covers manual backups for now.

## Permissions & control panel (batch 2, 2026-12-11)

Granular, server-side permissions. Roles give defaults — **admin**: every
permission; **mod**: view/edit/ban users, badges, feature/delete projects,
delete comments, announcements & news, communities, view/act on reports,
error log and audit log; **user**: none. Per-user grant/revoke overrides are
stored in `user_permissions` and applied on top of the role defaults on every
request. The owner account (`users.id = 1`) always has every permission and
cannot be demoted, banned, deleted or stripped of permissions from the panel;
nobody can change their own role/permissions, ban/delete themselves, remove
the last admin, or remove the last `manage_permissions` holder. Non-admins
can never act on admin accounts, grant admin, or grant sensitive permissions
(`manage_permissions`, `change_roles`, `delete_users`, `site_settings`,
`export_data`, `reset_passwords`), and nobody can grant a permission they do
not hold themselves.

Permission ids: `view_users`, `edit_users`, `ban_users`, `delete_users`,
`reset_passwords`, `change_roles`, `manage_permissions`, `manage_badges`,
`feature_projects`, `delete_projects`, `delete_comments`, `manage_content`,
`manage_communities`, `view_reports`, `act_reports`, `view_error_log`,
`view_audit_log`, `site_settings`, `export_data`.

Panel endpoints (all permission-checked; 401 signed out, 403
`PermissionRequired` without the permission):

- `GET /api/v1/admin/me/permissions` — my effective permissions + catalogue
- `GET /api/v1/admin/users?search=&role=&banned=&page=` / `users/get?target=`
- `POST /api/v1/admin/users/update` — username/bio/email/avatar reset
- `POST /api/v1/admin/users/reset-password` — temporary password (returned
  once), sessions revoked, change forced on next login
  (`must_change_password`; other endpoints return `PasswordChangeRequired`)
- `GET|POST /api/v1/admin/users/permissions` — per-user overrides
  (`true` grant, `false` revoke, `null` back to role default)
- `GET /api/v1/admin/projects`, `POST .../projects/delete`
- `GET /api/v1/admin/comments`, `POST .../comments/delete`
- `GET /api/v1/admin/communities`, `POST .../communities/delete`,
  `GET .../communities/messages`, `POST .../communities/messages/delete`
- `GET /api/v1/admin/reports?resolved=&type=&page=`
- `GET|POST /api/v1/admin/settings` — uploading/viewing/account-creation
  toggles (enforced server-side; `site_settings` holders bypass uploading)
- `GET /api/v1/admin/audit` — admin action audit log (last 1000 actions)

Legacy panel endpoints (ban, badges, assign position, reports, content,
project feature/reject, profanity, toggles, error log, export) now check the
matching specific permission instead of a blanket admin/mod flag.
