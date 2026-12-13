# Crane native clients and self-hosting

The [Tauri desktop app](../desktop/tauri/README.md) runs Crane Core on your computer. The [Android client](../android/) connects to that Core. No Crane account, hosted relay or VPS is required for local use.

Phone access is off on a fresh install. For local pairing, enable phone access on the desktop and use a trusted network. Access from outside that network requires a route you configure, such as a VPN or your own HTTPS endpoint.

## Product boundaries

- **Crane Core owns execution.** Roles, workspaces, memory, account pools, approval policies, sessions, tools, video pipelines, and provider credentials stay on the computer/VPS running Crane. A remote phone is a native companion controller.
- **Native clients are first-class.**
  - **Windows / macOS / Linux Desktop (`desktop/tauri/` & `desktop/launcher.cs`)**: the Tauri v2 shell (system WebView) runs Crane Core as a bundled Node sidecar and manages lifecycle, tray and phone access; installers are Windows NSIS, macOS DMG and Linux deb/AppImage, built and launched for real on all three platforms in CI (`.github/workflows/tauri.yml`). The portable C# `dist/Crane/Crane.exe` launcher remains for Windows. Unsupported features are listed in `desktop/tauri/README.md`.
  - **Native Android (`android/`, API 29+ / Android 10+)**: a native Kotlin + Jetpack Compose UI (`android/app/`) over a pure-Kotlin connection layer (`android/core/`: HTTP + SSE, pairing, multi-address failover, paginated timeline sync). The app's own screens do **not** use a WebView: the conversation is a virtualized Compose list fed by Core's REST and SSE APIs. A WebView is used only to show a web Bot's own pages, in separate per-proxy processes; a Bot with a dedicated proxy stays blocked on the phone. Device tokens and server origins are stored in an Android Keystore AES-GCM container (same prefs, key alias and format as the earlier Java client, read in place on upgrade), with `crane://pair?...&cert256=` certificate leaf pinning and bidirectional Mode/Todo/Plan/Approval/Video Studio controls.
- **No mandatory Crane cloud.** Core can advertise a LAN address or a user-configured HTTPS origin (`--api-only --public-url`).
- **One Core, several clients.** The same Core/API serves desktop and multiple independently paired phones with real-time `/api/events` SSE notifications.

## Current implementation facts

- `src/server.ts` already provides REST APIs, resumable session events over SSE, remote approvals, device pairing, and per-device revocation. Pairing codes expire after two minutes and are single-use; a successful pairing retires other outstanding codes. Server-side device files contain token hashes, not plaintext tokens.
- `crane serve` currently serves the bundled browser UI. It defaults to loopback. The existing `--lan` path deliberately opens a plain-HTTP service unless `--tls` is added and warns about that risk.
- `desktop/tauri/` is the desktop shell: it starts Crane Core as a sidecar, uses the one-time loopback bootstrap, displays the existing UI in its own window, and asks before enabling private-Wi-Fi access. The Electron shell that used to live in `desktop/electron/` was removed in 2026-12.
- `android/` contains the native Android client (API 29+), written in Kotlin with Jetpack Compose; it replaced an earlier hand-built Java View UI, which was native as well — neither version rendered the app inside a WebView. It has a `crane://pair` deep link, server list, QR/code pairing, the unified conversation list, chat with a reconnectable SSE stream and paginated history, queue/steer, fork, compaction, approvals, checkpoints, image attachments, per-conversation execution settings, the account pool (API channels, CLI accounts, unified quotas), settings, devices, rooms, first-run guide, and a code workspace (changes, diff, stage, commit, terminal, pull requests). Device tokens and server origins are encrypted together using an AES-GCM key held in Android Keystore. For a self-signed Core certificate, the pairing link can include its SHA-256 fingerprint.
- The browser client still stores its desktop-local token in `localStorage`; that is separate from the Android client and its Keystore-backed encrypted store.
- The Magpie integration has been removed entirely: Crane no longer calls the external `magpie` executable, and the one-time provider/usage import, `magpie://` links and Magpie gateway detection are gone. Leftover Magpie channels in an existing `providers.json` load as retired and can be deleted.

## Reference research and what transfers to Crane

These are product/source references, not code copied into Crane.

| Project | Verified source finding | Useful lesson | Not the Crane decision |
|---|---|---|---|
| [T3 Code](https://github.com/pingdotgg/t3code) and its [remote-access guide](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md) | Its official guide describes explicit device pairing, LAN/private-network routes, optional Tailscale HTTPS, public URLs, and an optional T3 Connect path. A host must remain running/reachable. | Model a machine as one Core with explicit saved routes; pairing should authorize a device, not create a Crane identity. Prefer private networking or the user's HTTPS endpoint. | Do not require a T3 account, T3 Connect, or another vendor's relay. The guide's hosted route is an optional comparison, not a Crane dependency.
| [Alma](https://alma.now/) | The official product page describes installable desktop and Android/iPhone clients, local-first work, direct same-Wi-Fi access, and an end-to-end encrypted relay option. Its public release repository says it is an archive; this is not evidence that Alma's full app source is available for reuse. | A phone can be a real native companion, not just a shrunken browser; direct and relayed transport can be separate choices. | Do not assume its relay can be reused or that source is available. Crane's relay-free path must work first.
| [Open Bot](https://github.com/tiagovilasboas/openbot) | Its README describes server-held keys and bot-specific conversations/delegation; the repository explicitly describes its mobile-first web/PWA direction. It documents three serial, one-hop delegations. | Keep API keys on the execution host; make role identity, histories, and delegation visible and bounded. | Its PWA is specifically **not** Crane's target client. Crane's existing delegated-role engine already uses stronger independent sessions and shared tree budgets.
| [Magpie](https://github.com/yetone/magpie) | A third-party local gateway with account/login/routing features. Crane used to invoke its CLI and later offered a one-time import; both are removed. | This is a record of legacy behavior only. The desired feature must be implemented in Crane itself. |
| [Claude Science](https://claude.com/product/claude-science) | Anthropic's product page offers installable Mac, Windows, and Linux applications and emphasizes research workflows and traceable/reproducible artifacts. It does not document a public client/server protocol for Crane to adopt. | For future research-oriented roles, store outputs with their inputs, executable steps, environment, and review trail rather than treating a final chat answer as the artifact. | It is a workflow/product reference, not the remote-client transport or a source library.
| OpenManus / “OpenManusBot” | Searches did not identify one canonical project whose official name is exactly “OpenManusBot.” The public OpenManus projects are adjacent but not interchangeable with the [Open Bot](https://github.com/tiagovilasboas/openbot) repository above. | Keep project identity separate from similar names when evaluating implementations. | No implementation claim about “OpenManusBot” is made on name alone; source-level evaluation needs the exact repository identity.

## Recommended implementation architecture

1. **Core process**: keep the existing Node/TypeScript engine and API as the authority for tools, permissions, approvals, session state, and provider calls. The Tauri installer ships its own Node runtime (sidecar) for the local desktop Core; VPS/Linux keeps the explicit self-hostable CLI/service path.
2. **Desktop install**: the Tauri shell starts Core on loopback by default. Enabling phone access adds `--lan`, which uses plain HTTP unless you also enable **手机连接加密 (HTTPS)** in the tray. With both switches on, Core serves phones over TLS using its self-signed certificate and opens a separate HTTP listener on `127.0.0.1` for the desktop window. See the [desktop settings](../desktop/tauri/README.md).
3. **Android install**: the [Kotlin client](../android/app/build.gradle.kts) requires Android 10 or later. The app uses Android Keystore to protect saved credentials.
4. **Transport choices, no Crane relay**:
   - same Wi-Fi: check the LAN address and the one-time code in the pairing link. For a self-signed TLS connection, also verify the certificate fingerprint;
   - away from home: user-configured VPN hostname/address (Tailscale/WireGuard) or a user-owned public HTTPS endpoint;
   - VPS: deploy Crane Core on the user's VPS and pair to that origin. A phone may save both the home machine and VPS as separate named servers.
   No auto port-forwarding, public unauthenticated listener, vendor relay, or email login by default.
5. **Pairing and transport security**: HTTPS is mandatory for public/VPS use. Use one-time pair codes, device-specific random bearer tokens, rotation/revocation, per-address throttling, secure token storage on clients, and origin-bound server entries. Trust forwarded client IP only from an explicitly configured loopback proxy which overwrites `X-Forwarded-For`; never accept arbitrary forwarded headers from network clients. Keep approval prompts on the client, and make permission boundaries server-side.
6. **Crane-native subscription auth; no Magpie dependency**: keep API-key/local-model routing native. Add a Crane-owned provider adapter interface for official authorization flows, token refresh/revocation, model/API capabilities and (where officially exposed) quota. Reuse the existing ChatGPT SIWC implementation as the first adapter. Add another provider only after its public docs and terms support the exact flow; do not scrape private CLI state, impersonate client IDs, or expose undocumented endpoints. Tokens stay in Crane's secret store and adapters run inside Crane Core. The former `src/subscriptions.ts` Magpie CLI bridge has been removed; test each adapter with fake OAuth/API servers. No user should need to install, download, or configure Magpie.

## First VPS setup

This optional setup keeps the API on loopback. A reverse proxy on the same VPS terminates HTTPS. `--public-url` tells Core which address to include in pairing links; it does not configure DNS, the firewall or certificates.

Example Caddy site (replace the domain):

```caddyfile
crane.example.com {
    reverse_proxy 127.0.0.1:7788 {
        # Overwrite, do not pass through a client-supplied X-Forwarded-For value.
        header_up X-Forwarded-For {remote_host}
    }
}
```

Caddy must be on the same host and obtain a valid HTTPS certificate for the domain. Restrict the firewall to the proxy's public ports (normally 80/443); do not expose port 7788. Then start Crane from its installed/package directory:

```sh
node bin/crane.js serve --api-only --public-url https://crane.example.com
```

`/`, `/index.html`, and other static UI routes return 404 in this mode; authenticated `/api/*` routes remain available. Pairing codes remain short-lived and single-use. For scripts, `--json` prints the server URL, one-time code, expiry, and a `crane://pair?...` URI. The [Android manifest](../android/app/src/main/AndroidManifest.xml) registers this URI. Opening it brings up the pairing form. Do not put the pairing URI or code in public logs/screenshots.

The loopback-only bind plus an HTTPS reverse proxy is the recommended VPS deployment. An explicit `--host` bind to a non-loopback address is rejected unless `--tls` is requested; the older `--lan` mode remains a deliberate exception and can still expose plain HTTP with a warning. Crane's self-signed `--tls` is primarily for trusted local networks, not the recommended public-domain TLS setup.

## Delivery & verification status

- The [Tauri smoke test](../desktop/tauri/e2e/smoke.mjs) checks that the desktop window uses loopback, the phone port serves the expected TLS certificate, and that port rejects plain HTTP.
- [Android CI](../.github/workflows/android.yml) builds the APK and runs UI and upgrade tests on an API 34 emulator. The performance driver has timed out during pairing, so its long-session results are incomplete.
- These checks do not establish end-to-end pairing on a physical phone or access from an external network.
