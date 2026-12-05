# Zimmo Cloud: how it is built

Spec §8.5 says what Zimmo Cloud is. This says how the rewrite does it, where each part lives, how
to run one, and what is left.

A Zimmo Cloud is its own program, `zimmo-cloud` (spec §11.7): `zimmo-core` built with the feature
`cloud` and without `desktop`, so it has no agents, backends, proxy or key store. It is a web Core
with accounts. Nobody logs in to its own desktop: its front door (`/`) leads to its accounts' pages.

## The parts

| Part | Where | What it does |
|---|---|---|
| Accounts | `crates/zimmo-core/src/cloud.rs` | Who has an account, who is signed in, the hashing, the counting of tries, the tokens in mails, who may sign up. |
| The doors | `cloud/doors.rs` | `/cloud/api/…`: for the cloud's own pages (a session cookie) and for a ZimmoOS (its own key). `/cloud/…`: the pages. |
| Mail | `cloud/mail.rs` | A confirmation, a reset, a notice of a new sign-in. Written to a log, or sent through Resend. |
| A home | `cloud/home.rs` | An account's synced files on the cloud: real files with their documents, a numbered list of changes, names, the Trash, bytes, a limit. |
| A ZimmoOS's account | `cloud/link.rs` | First run and login take the account to the cloud; its standing; the password changed on both sides. |
| A ZimmoOS's sync | `cloud/sync.rs` | A round: take what the cloud says changed, send what changed here. Deletions said, not guessed. |
| The pages | `src/cloud` → `cloud/` | Sign in, create an account, forgot and reset, the confirming link, the account page. Plain TypeScript, built by Vite. |
| In the shell | `src/shell/src/login/Setup.tsx`, Settings' Zimmo Cloud section | First run asks the email and says which cloud; Settings shows the account, the folders that sync, and what was left out. |

## Running one

```sh
cargo build -p zimmo-cloud
ZIMMO_ROOT=/var/zimmo-cloud ZIMMO_PORT=4630 \
ZIMMO_CLOUD_URL=https://cloud.example.com \
target/debug/zimmo-cloud
```

| Setting | What | When left out |
|---|---|---|
| `ZIMMO_CLOUD_URL` | the address its pages are reached at, for the links in its mails | the address the request came to |
| `ZIMMO_CLOUD_NAME` | what it calls itself | Zimmo Cloud |
| `ZIMMO_CLOUD_SIGNUP` | `open`, `invite` or `closed` | open |
| `ZIMMO_CLOUD_INVITES` | invitation codes: `CODE` or `CODE:3` (good for three accounts), commas between | none |
| `ZIMMO_CLOUD_ALLOW` | addresses, or whole domains (`@example.com`), that need no invitation | none |
| `ZIMMO_CLOUD_MAIL` | `log`, or `resend:<key>` with `ZIMMO_CLOUD_MAIL_FROM` | log: mails are written to `.zimmo/mail.jsonl` and not sent |
| `ZIMMO_CLOUD_QUOTA_MB` | how much one account may keep | 5000 |

A ZimmoOS is told its cloud with `ZIMMO_CLOUD=https://cloud.example.com`, or in Settings, Zimmo Cloud.

## An account

- `POST /cloud/api/auth/register { email, name?, auth, invite?, install? }`, `auth/login { email,
  auth, install? }`. `auth` is what is sent in place of the password: PBKDF2-HMAC-SHA256 of it,
  salted with `zimmo-cloud:<email>`, 600,000 rounds, as hex (`cloud::derive`; the pages do the same
  with WebCrypto). With `install` (a name) the answer carries an install's key and no session: that
  is how a ZimmoOS registers.
- A browser's session is the cookie `zimmo_cloud` (HttpOnly, SameSite=Lax, Secure over https), kept
  on the cloud as a fingerprint, ended after 30 idle days, made anew at each sign-in.
- `auth/verify`, `auth/verify/resend`, `auth/forgot`, `auth/reset`, `auth/logout`,
  `auth/logout-everywhere`; `me` (GET, PATCH name or handle, DELETE with the password),
  `me/password`, `me/email`, `me/export`; `installs` (GET), `installs/<id>` (PATCH name, DELETE).
- By an install's key (`Authorization: Bearer zci_…`): `install` (GET who it is an install of,
  PATCH its name, DELETE to sign out), `install/password`.

## A home, and a round of sync

The cloud keeps an account's files under its own store, `~/Homes/<account>/…`, and one record
for each: `{ id, user, path, seq, have, deleted, blob, app, mime, codec, size, changed, by }`.
By an install's key:

| Door | What |
|---|---|
| `GET home/changes?since=N[&wait=25]` | every record that changed after number N, in order; `generation` says which copy of its store the cloud is |
| `GET home/doc?id=&have=` | what the install's document of a file lacks (with no `have`, the whole of it), and the bytes it names |
| `POST home/push { id, path, whole, update, blobs, app, mime, codec }` | a new file (its whole document) or what the cloud's document lacks. Answers the record: the path is the one the file got |
| `POST home/move { id, path }`, `home/delete { id }` | a move; a deletion, to the cloud's Trash |
| `GET/POST home/blob?hash=` | a picture's or a PDF's bytes, by their fingerprint |
| `GET home/usage` | files, bytes, and how much the account may keep |

A round on a ZimmoOS (`cloud/sync.rs`, every 1.5 seconds, and at once when the cloud has news,
which one waiting request says):

1. Ask for the changes after the number last read. For each: a deleted file goes to this
   machine's Trash (unless it was changed here since: then it stays, as a new file); any other is
   asked for (`home/doc`) and merged in, or made, and put where the cloud has it. The number is
   written down after each.
2. Look through the folders that sync. A file with no id gets one, written into its binding, and
   is sent whole; a file whose document holds more than the cloud's is sent as that difference; a
   file at another place than the cloud knows is sent as a move; what was deleted through ZimmoOS
   is sent as a deletion. A file known and not found is left out and listed.

## Share by account

A file's record on the cloud carries who it is shared with: `shared: { <account>: { role, seq, as } }`
(`as` is what the owner typed, an email or a handle: it is what the owner is shown again, so a
handle never gives away its email), `invited: { <email>: role }` for addresses with no account
yet, and `unshared: { <account>: seq }` for who it was taken back from.

- **One list.** `home/changes` gives an account its own files (each with `people`) and, in the same
  numbered order, the files shared with it: `theirs: true`, `role`, `owner: { handle, name }`. A
  change to a shared file takes a number in the list of each account it is shared with
  (`home_touched`), so everyone's installs hear of it the way they hear of their own. A file taken
  back, or left, arrives as `{ deleted: true, theirs: true }`.
- **Doors**: `POST home/share { id, who, role }` (the owner; `role: null` takes someone out) and
  `POST home/leave { id }` (someone it was shared with). `home/doc` and `home/blob` answer whoever
  can reach the file; `home/push` takes an editor's change; `home/move` and `home/delete` are the
  owner's alone. Fifty people a file.
- **On a ZimmoOS** (`cloud/sync.rs`) a file of someone else's is a record `{ path (the owner's),
  local (where it is kept here), theirs, role, owner, sent, mtime }`. It is made under "Shared with
  me/<owner's name>/"; each round looks at these records one by one, wherever the file was put
  (`csync_put` follows a move), and sends a change only when the role is editor. It is never
  moved or deleted on the cloud from here: `csync_said` turns a deletion into leaving. A viewer's
  copy is guarded where every change to a file passes (`shares_guard` asks `csync_guard`).
- **The tools**: `share_create { path, people: [{ who, role }] }` (the person only; a file the cloud
  has not got yet is sent first), `share_remove { path, person? }`, and `share_list` answers
  `byAccount`, `withMe`, `account`, `cloud` and `syncs` beside the shares by invitation.
- **An account deleted**: it is taken out of what was shared with it, and what it shared with others
  stays only as the word that it is gone, so their machines put their copies in the Trash.

## Apps in sync

`cloud/apps.rs`, both sides; what a version holds is `packages/leave.rs`.

- **A version** is `{ id, commit, name, folder, own, files: [{ path, hash, size }] }`. `hash` is
  the SHA-256 of a file's bytes, kept on the cloud once under that name (the same store as a
  picture's bytes); `own` says the person made it, not an agent. One record an app an account
  (`cloud_app`), told to the installs in the same numbered list as files (`kind: "app"`).
- **Doors**: `POST home/app` (the list; answered with `missing` fingerprints when bytes are not
  there yet, then sent again), `POST home/app-delete { id }`, and `home/blob` for the bytes, which
  is handed only to the account one of whose versions or files names them. A version is at most
  4,000 files and 500 MB, counts toward the account's room, and a list that climbs out of its
  folder, hides a name, lacks a manifest or names a reserved id is refused.
- **On a ZimmoOS** `kept.apps: { id: { cloud, local } }` holds the version the cloud has and the
  one here when they were last in step. Going up: an app whose version is not `local`. Coming
  down: a version that is not `cloud`, unless this machine has one the cloud never got (that
  one goes up, and stands). A version is staged under `.zimmo/arriving/`, every file checked,
  its manifest's id compared with the one the cloud named, then moved into place.
- **What it may reach** is kept beside the app, not in it (`apps.json`, `arrived: { id: { allowed,
  own } }`), so the bytes of a version are the same on every machine and so is its fingerprint.
  `app_write` on a machine clears it: installed there on purpose, it holds what its author
  holds there.

## Files in a browser

The cloud's pages (`src/cloud`) list the files; a file is shown by ZimmoOS's own shell, served at
`/f/<file>`, on the same doors a guest's page uses (`guest.rs`).

- **Doors, by the browser's sign-in**: `GET /cloud/api/files` (the account's files and those shared
  with it, with what the cloud keeps), `POST /cloud/api/files/open { id }` (a window on the file on
  the cloud's own desk, its network off, and the secret its page speaks with), `GET
  /cloud/api/files/raw?id=` (the file as it is on the cloud's disk: always `attachment`, `nosniff`
  and a sandboxing policy).
- **A page's session** is a guest's with `home: (file, sign-in)` in place of a share. What it may
  do is read at every call from the file's record (`home_place`): owner, editor or viewer. It
  reaches its window and its file and nothing else, and is over when the sign-in it came from is,
  or the file is deleted or no longer shared.
- **A change made there** goes through the same door a guest's does (`window_change`), then
  `home_changed_here` gives the file its next number, so the account's installs, and whoever it is
  shared with, fetch it like a change from a machine. A machine's push changes the document the
  open page shows, and the page hears it.
- **A file's address with nobody signed in** leads to the sign-in page and back (`?next=/f/<file>`,
  taken only when it is a file's address).

## Checked by

- `suite/test/cloud.test.mjs` (13): the accounts, through the cloud's doors.
- `suite/test/account.test.mjs` (7): one account on a person's machines.
- `suite/test/sync.test.mjs` (16): three machines and a cloud.
- `suite/test/shareaccount.test.mjs` (10): three people, four machines and a cloud.
- `suite/test/appsync.test.mjs` (10): apps between two machines, and what the cloud refuses.
- `suite/test/cloudfiles.test.mjs` (6): the files' doors, with a browser of the suite's own.
- `src/cloud/check/files.mjs` (23): the files pages and an open note in Chrome, with a machine.
- `src/cloud/check/cloud.mjs` (40): the cloud's pages in Chrome.
- `src/shell/check/firstrun.mjs` (13), `src/shell/check/sync.mjs` (19, with an app),
  `src/shell/check/shareaccount.mjs` (24), the Zimmo Cloud part of
  `src/apps/settings/check/settings.mjs` (16).

## Left for later

- Mail through a mail server of one's own (SMTP): only the log and Resend.
- A page for whoever runs the cloud: who may sign up is set where it is started.
- Empty folders do not sync: a folder is there when a file in it is.
- An account taken out is its record and its installs; its files are not in that file yet.
- A file put back from the cloud's Trash, from a page; and making, renaming, moving, deleting
  and bringing in files from a browser: the pages list, open and hand out.
- A file of an app of the person's own opened in a browser: the cloud keeps the app's version
  since apps sync, and does not run it.
- Two-factor sign-in.
- A mail to someone a file was shared with: they are told on their ZimmoOS, when it arrives.
- Sharing a folder by account: one file at a time.
- An app's large bytes waiting until it is first opened: a version comes whole.
- Setting up a backend's packages on each machine from a lock file (`needs`), and a switch for
  each app: apps are switched on or off together.
- A published app travelling as a pointer to its repository: it travels as its files.
