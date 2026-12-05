# The native app (spec §11.1, R4)

`src-tauri` is ZimmoOS as one program: Tauri 2 round the Rust Core.

- **The Core is inside the app.** `src-tauri/src/main.rs` opens the same `zimmo_core::Core` that
  `zimmod` runs and serves it on this machine only (127.0.0.1, port 4611 or `ZIMMO_PORT`; any free
  port when that one is taken). The install tree is the app's own resources (`shell/` and `system/`
  are bundled), or `ZIMMO_INSTALL`.
- **The shell is the same shell**, in the app's window: a web view on the Core's address. Nothing in
  it is built twice.
- **A window of the system's own.** In the app, View > "Move Window to a Window of Its Own" takes a
  ZimmoOS window out of the desktop: the app opens a system window whose web view is the shell
  asked for that one window (`/?window=<id>`, `src/shell/src/desktop/Solo.tsx`). The desktop lets
  go of the window meanwhile and takes it back when that window closes
  (`src/shell/src/native.ts`). The window's page is a sandboxed frame as everywhere.
- **What a page may ask of the app**: two commands, `window_out` and `window_in`, from the shell's
  own page only (`src-tauri/capabilities/default.json`: the Core's address on this machine). A
  window's page is a frame inside the shell's and has no such door.

## Run and build

    cargo build -p zimmo-app                      # target/debug/ZimmoOS
    ZIMMO_INSTALL=$PWD target/debug/ZimmoOS --demo   # an account ready (Ana, zimmo) on a new desktop, files in the temp folder
    cargo install tauri-cli && cargo tauri build   # ZimmoOS.app, with shell/ and system/ inside

## What was checked, and how

- The program starts, its Core answers on its port, a system window named ZimmoOS is there, and the
  web view holds connections to the Core (started by hand, 3 December 2026).
- The shell's part (one window alone, the desktop letting go and taking back, the menu's command
  reaching the app) in Chrome with the app's door stood in: `src/shell/check/native.mjs`, 12 checks.
- The web view itself (WKWebView on a Mac) against what the shell relies on: `trials/webview`, 30 of 30.

## Not built yet

The system's keychain for the Core's secrets, Touch ID and passkeys at login, native apps' windows
and screen capture, mounts, the system's own glass for the menu bar and dock (spec §11.1's last
rows). The app has not been looked at on Windows or Linux.
