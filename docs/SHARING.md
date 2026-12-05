# Sharing: how it is built

Spec §8 says what sharing is. This says how the rewrite does it, where each part lives, and what
is left.

## The parts

| Part | Where | What it does |
|---|---|---|
| The web Core | `zimmod --relay` (or `ZIMMO_RELAY=1`), the small relay in ZimmoOS; or `zimmo-cloud`, Zimmo Cloud (spec §11.7); `crates/zimmo-core/src/relay.rs` | Either program with the relay's doors on (`/relay/…`). It has a service account nobody logs in to. It keeps accounts, shares, roles, notes and who is there, and one document for each open share. |
| A person's own Core | `shares.rs`, tools in `tools/share.rs` | Keeps the list of shares, one WebSocket line to the web Core, and the role guard on every change to a shared file. |
| Guests in a browser | `guest.rs`; shell `core/guest.ts`, `desktop/Guest.tsx` | A share's link (`/s/<code>`) opens the shell on the web Core for that one file. |
| Private shares | `sealed.rs` (cryptography), `blind.rs` (web Core), `private.rs` (a person's Core) | The web Core passes sealed updates on and cannot read them. |
| The shell | `src/shell/src/share/` | The share sheet (File menu, Share…), who is there on a window, whose change it was. |

## An open share

1. `share_create { path, relay?, with?, role? }` sends the file's whole document to the web Core,
   which makes it a file of its own (`~/Shares/<id>/<name>`) and answers with invitations (a code
   each, used once) and, when asked, a link (used by anyone who has it).
2. `share_create { accept: code }` on another Core puts that account in the share and makes the
   file in `~/Shared with me/<owner>/`.
3. Each Core keeps one line (`/relay/live`). A change made here is applied here first, then what
   the web Core lacks is sent as one update. The web Core checks the sender's role and the app's
   schema, merges, and passes the update to the other lines. Off line, work goes on; back on
   line, the difference is sent. Merging is the document's (Loro), the same on every Core.
4. Roles are viewer, commenter, editor and owner, per person, and per agent of a person (an owner
   can lower or mute one agent). The role is checked on the member's own Core and again on the
   web Core. An agent's ask to share waits for the person's press, and an agent never makes a link.
5. Notes are kept beside the file on the web Core and never change it.
6. Who is there: a Core says so when the person's focused window is a shared file's, and stops
   when it is not. A browser guest is there while its page listens.

## A file that is bytes

A picture or a PDF is not all in its document: the document names its bytes (`blob`), which are
kept apart (store.rs). So the bytes travel beside the document, through the door `/relay/blob`:

- Before a share is made, and before a change that names new bytes is pushed, the sender hands
  the web Core the bytes (`POST /relay/blob?blob=<hash>`, checked against their name; asked first
  whether it has them).
- What the web Core sends a member (the document on taking up an invitation, on opening the
  line, and every change it passes on) says which bytes the file names now; the member's Core
  fetches them when it does not have them (`GET /relay/blob?share=&blob=`, members only, and only
  the bytes the share's file names now) and then takes the document in.
- A guest by link needs nothing of this: the web Core has the file whole and serves it.
- A private share of such a file is refused in words: its bytes would have to be sealed too.

## A guest in a browser

The page is the shell itself, with another line behind it (`guestTransport`). The guest gives a
name (an account on the web Core, kept in that browser), the link puts the account in the share,
and `POST /relay/guest/open` gives one window on the shared file and a session secret. The
session's doors (`/relay/guest/mirror | state | call | events`) reach that window and that file
only: `window_change` (an editor's), the file's history, the share's notes and list. Every other
tool answers `no_capability`. The role is read at every call. The window closes about 30 seconds
after the page is gone. A guest's window has its network switched off: the web Core's proxy
fetches nothing for someone who only has a link.

## A private share (M9)

`share_create { path, private: true }`. The web Core then holds no document, only a log of sealed
updates.

- **Keys come in epochs.** An epoch has a content key (XChaCha20-Poly1305, held by everyone in the
  share) and a writers' key pair (Ed25519: everyone has the public half, editors and the owner
  the private half). An update is encrypted with the content key and signed with the writers'
  key. So who may write is decided by a key, and a web Core that lets a viewer push cannot make
  the others take it.
- **Keys reach a member in an envelope** sealed to that member's own key (X25519, HKDF-SHA256,
  XChaCha20-Poly1305) and signed by the owner. The web Core carries envelopes and cannot open or
  make them: a member checks the owner's signature against the key that came with the invitation.
- **An invitation carries a secret the web Core never sees** (`CODE.<secret and owner's key>`).
  Whoever takes it up sends a proof (HMAC-SHA256 over their account and keys). The owner's Core
  checks the proof before it seals them any key. Someone the web Core lists who was never
  invited is shown to the owner as "not invited by you" and is handed nothing.
- **The owner's Core must be on line to let someone in.** Until then the invited Core waits, with
  no file and not even its name.
- **Taking someone out, or making an editor a reader, starts a new epoch**: new keys in envelopes
  to those who stay, then a whole copy sealed with them, which replaces the log.
- **Merging and the schema's checks are done on each member's Core.** An update that does not
  open, or does not fit the app's schema, is left out.
- **The log is kept short**: after 200 updates the Core that pushed sends a whole sealed copy.

What the web Core still sees of a private share: who is in it and in what role, who pushes and
when, how large each update is. It does not see the file's name, app, content or notes
(`suite/test/private.test.mjs` searches its disk for them).

A private share has no link and no browser guests: a browser would need the keys and the merging
in the page.

## Checked by

- `suite/test/share.test.mjs` (13 tests, a shared PDF among them) and `suite/test/private.test.mjs`
  (8 tests): a web Core and three people's Cores, through their doors.
- `src/shell/check/share.mjs` (69 checks): the same in Chrome, with the share sheet, a guest, a
  private share, and a PDF read by a guest in Preview.
- `cargo test -p zimmo-core sealed` (5 tests): what opens for whom.

## Left for later

- Shared folders (a share is one file).
- A private share of a picture or a PDF (its bytes would have to be sealed), and older versions'
  bytes: a member has the bytes the file names now, not those of versions before it joined.
- An app fetched from GitHub by commit when a shared file's app is not installed (§8.3); today
  the web Core and each member must have the app.
- Rebinding a shared file to a new commit, migrations as barriers (§8.3).
- Cursors and "Ana is typing" (§8.4); presence is who is in the file.
- The `reject` rule refereed by the web Core for private shares (each Core applies it by itself).
- Keys in the system keychain (they are in the Core's own database).
- Request signing between Cores and the web Core (today a bearer token over TLS).
- The web Core keeps a private share's log in memory as well as on disk.
