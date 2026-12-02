# Crane native clients and self-hosting

**Updated · 2026-11-18 · status: native Electron/portable Windows apps built and smoke-tested; native Android client source & Gradle wrapper in `android/`; multi-address LAN/Tailscale/HTTPS QR pairing live**

Crane is delivered as a local-first native desktop & mobile application ecosystem rather than a webapp. It requires zero Crane-hosted cloud accounts, relays, email registrations, or vendor VPS. A phone pairs directly with Crane Core running on the user's computer over home Wi-Fi, Tailscale/WireGuard CGNAT (`100.64.0.0/10`), or the user's own HTTPS domain/VPS.

## Product boundaries

- **Crane Core owns execution.** Roles, workspaces, memory, account pools, approval policies, sessions, tools, video pipelines, and provider credentials stay on the computer/VPS running Crane. A remote phone is a native companion controller.
- **Native clients are first-class.**
  - **Windows / macOS / Linux Desktop (`desktop/electron/` & `desktop/launcher.cs`)**: Electron desktop shell embeds Crane Core directly, manages lifecycle/tray/menu/permissions cleanly (zero startup LAN popups), supports Windows NSIS (`Crane-Desktop-0.10.1-win-x64.exe` + `win-unpacked/Crane.exe`) plus cross-platform macOS (`dmg`/`zip`) and Linux (`AppImage`/`deb`) targets alongside the portable C# `dist/Crane/Crane.exe` launcher.
  - **Native Android (`android/`, API 29+ / Android 10+)**: Native Java UI supporting unlocked-device compatibility (`AndroidManifest.xml`, `MainActivity.java`), Android Keystore AES-GCM encrypted server/token storage, multi-address QR/`crane://pair?...&cert256=` certificate leaf pinning, WebView+SSE live sync, bidirectional Mode/Todo/Plan/Approval/Video Studio controls, and Gradle wrapper (`android/gradlew`).
- **No mandatory Crane cloud.** Pair over Wi-Fi LAN, Tailscale/WireGuard (`100.64.0.0/10`), or a user-owned HTTPS reverse proxy (`--api-only --public-url`). No external relay or account is required.
- **One Core, several clients.** The same Core/API serves desktop and multiple independently paired phones with real-time `/api/events` SSE notifications.

## Current implementation facts

- `src/server.ts` already provides REST APIs, resumable session events over SSE, remote approvals, device pairing, and per-device revocation. Pairing codes expire after two minutes and are single-use; a successful pairing retires other outstanding codes. Server-side device files contain token hashes, not plaintext tokens.
- `crane serve` currently serves the bundled browser UI. It defaults to loopback. The existing `--lan` path deliberately opens a plain-HTTP service unless `--tls` is added and warns about that risk.
- `desktop/electron/` now contains a cross-platform Electron shell source: it starts Crane Core in an Electron utility process, uses the one-time loopback bootstrap, displays the existing UI in an isolated window, and asks before enabling private-Wi-Fi access. Electron Builder targets Windows NSIS, macOS DMG, and Linux AppImage/deb. The older C# Edge launcher remains as a prototype. **No installer has been successfully built or tested yet.**
- `android/` now contains a native Java Android application source (API 29+) with a `crane://pair` deep link, server list, QR/code pairing, role/session navigation, chat, reconnectable SSE event display, turn cancellation, and one-time approval controls. Device tokens and server origins are encrypted together using an AES-GCM key held in Android Keystore. The app accepts unencrypted HTTP only for numeric private/loopback/link-local IPs; HTTPS uses Android's normal system certificate validation. **No APK has been built or device-tested yet.**
- The browser client still stores its desktop-local token in `localStorage`; that is separate from the Android client and its Keystore-backed encrypted store.
- Crane no longer calls the external `magpie` executable: the old `src/subscriptions.ts` CLI bridge and the timed Magpie usage sync are removed. Magpie is supported only as a one-time direct import (providers via `POST /api/pool/import-magpie`, usage via `POST /api/usage/import-magpie` or `crane usage import-magpie --file`).

## Reference research and what transfers to Crane

These are product/source references, not code copied into Crane.

| Project | Verified source finding | Useful lesson | Not the Crane decision |
|---|---|---|---|
| [T3 Code](https://github.com/pingdotgg/t3code) and its [remote-access guide](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md) | Its official guide describes explicit device pairing, LAN/private-network routes, optional Tailscale HTTPS, public URLs, and an optional T3 Connect path. A host must remain running/reachable. | Model a machine as one Core with explicit saved routes; pairing should authorize a device, not create a Crane identity. Prefer private networking or the user's HTTPS endpoint. | Do not require a T3 account, T3 Connect, or another vendor's relay. The guide's hosted route is an optional comparison, not a Crane dependency.
| [Alma](https://alma.now/) | The official product page describes installable desktop and Android/iPhone clients, local-first work, direct same-Wi-Fi access, and an end-to-end encrypted relay option. Its public release repository says it is an archive; this is not evidence that Alma's full app source is available for reuse. | A phone can be a real native companion, not just a shrunken browser; direct and relayed transport can be separate choices. | Do not assume its relay can be reused or that source is available. Crane's relay-free path must work first.
| [Open Bot](https://github.com/tiagovilasboas/openbot) | Its README describes server-held keys and bot-specific conversations/delegation; the repository explicitly describes its mobile-first web/PWA direction. It documents three serial, one-hop delegations. | Keep API keys on the execution host; make role identity, histories, and delegation visible and bounded. | Its PWA is specifically **not** Crane's target client. Crane's existing delegated-role engine already uses stronger independent sessions and shared tree budgets.
| [Magpie](https://github.com/yetone/magpie) | A third-party local gateway with account/login/routing features. Crane used to invoke its CLI from a legacy subscription path; that bridge is removed and Crane reads Magpie data only through a one-time direct import. | This is a record of legacy behavior only. The desired feature must be implemented in Crane behind provider-specific auth/API adapters, with credentials owned by Crane and authorization limited to each provider's documented public flow. | **Do not make users install Magpie, do not bundle it as a sidecar, and do not vendor its repo as the product implementation.** Avoid imitating undocumented provider auth, private CLI protocols, client IDs or token formats. Keep legacy compatibility visibly separated until Crane-native replacements are tested.
| [Claude Science](https://claude.com/product/claude-science) | Anthropic's product page offers installable Mac, Windows, and Linux applications and emphasizes research workflows and traceable/reproducible artifacts. It does not document a public client/server protocol for Crane to adopt. | For future research-oriented roles, store outputs with their inputs, executable steps, environment, and review trail rather than treating a final chat answer as the artifact. | It is a workflow/product reference, not the remote-client transport or a source library.
| OpenManus / “OpenManusBot” | Searches did not identify one canonical project whose official name is exactly “OpenManusBot.” The public OpenManus projects are adjacent but not interchangeable with the [Open Bot](https://github.com/tiagovilasboas/openbot) repository above. | Keep project identity separate from similar names when evaluating implementations. | No implementation claim about “OpenManusBot” is made on name alone; source-level evaluation needs the exact repository identity.

## Recommended implementation architecture

1. **Core process**: keep the existing Node/TypeScript engine and API as the authority for tools, permissions, approvals, session state, and provider calls. Electron packages its own Node runtime for the local desktop Core; VPS/Linux keeps the explicit self-hostable CLI/service path.
2. **Desktop install**: the current implementation direction is Electron with the existing UI inside a sandboxed app window. `desktop/electron/main.mjs` manages Core startup/shutdown, logs, bootstrap, and one-time pairing. Local-only is the safe default; enabling phone access explicitly binds to the private network and displays the HTTP token-exposure warning. Windows NSIS, macOS DMG, Linux AppImage/deb targets are configured. Actual installer builds, lifecycle testing, signing, and update design are still release gates; the C# + Edge launcher remains a legacy Windows prototype.
3. **Android install**: `android/` has a native Java UI (min SDK 29) consuming the REST and reconnectable SSE APIs for pairing, saved servers, roles, sessions, chat, turn cancel, and approvals. Credentials use Android Keystore-backed AES-GCM storage. The current implementation has not been built or device-tested; background execution, accessible visual QA, and remote revocation UX still need validation (revocation is available in the Core's device settings).
4. **Transport choices, no Crane relay**:
   - same Wi-Fi: discover or enter the host's LAN address and pair with a QR containing the server URL plus a short-lived code only;
   - away from home: user-configured VPN hostname/address (Tailscale/WireGuard) or a user-owned public HTTPS endpoint;
   - VPS: deploy Crane Core on the user's VPS and pair to that origin. A phone may save both the home machine and VPS as separate named servers.
   No auto port-forwarding, public unauthenticated listener, vendor relay, or email login by default.
5. **Pairing and transport security**: HTTPS is mandatory for public/VPS use. Use one-time pair codes, device-specific random bearer tokens, rotation/revocation, per-address throttling, secure token storage on clients, and origin-bound server entries. Trust forwarded client IP only from an explicitly configured loopback proxy which overwrites `X-Forwarded-For`; never accept arbitrary forwarded headers from network clients. Keep approval prompts on the client, and make permission boundaries server-side.
6. **Crane-native subscription auth; no Magpie dependency**: keep API-key/local-model routing native. Add a Crane-owned provider adapter interface for official authorization flows, token refresh/revocation, model/API capabilities and (where officially exposed) quota. Reuse the existing ChatGPT SIWC implementation as the first adapter. Add another provider only after its public docs and terms support the exact flow; do not scrape private CLI state, impersonate client IDs, or expose undocumented endpoints. Tokens stay in Crane's secret store and adapters run inside Crane Core. The former `src/subscriptions.ts` Magpie CLI bridge has been removed; test each adapter with fake OAuth/API servers. No user should need to install, download, or configure Magpie.

## First VPS setup (the groundwork delivered here)

This is a safe API-only server mode for a future native client, not evidence that the Android app already exists. It keeps Crane bound to loopback and lets a reverse proxy on the same VPS provide trusted HTTPS. The `--public-url` option is configuration/printed pairing metadata; it does **not** configure DNS, a firewall, or TLS certificates.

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

`/`, `/index.html`, and other static UI routes return 404 in this mode; authenticated `/api/*` routes remain available. Pairing codes remain short-lived and single-use. For scripts, `--json` prints the server URL, one-time code, expiry, and a `crane://pair?...` URI. The native client still needs to be implemented and register/handle that URI before QR pairing is an end-to-end app flow. Do not put the pairing URI or code in public logs/screenshots.

The loopback-only bind plus an HTTPS reverse proxy is the recommended VPS deployment. An explicit `--host` bind to a non-loopback address is rejected unless `--tls` is requested; the older `--lan` mode remains a deliberate exception and can still expose plain HTTP with a warning. Crane's self-signed `--tls` is primarily for trusted local networks, not the recommended public-domain TLS setup.

## Delivery & verification status

**Implemented and verified on Windows host:**
- Full Node runtime/security/API suite passes with zero failures (`npm test`).
- Multi-address pairing & LAN TLS transport: `--desktop --lan --tls` binds private interfaces with self-signed TLS + SHA-256 leaf fingerprint (`&cert256=`), exposing Wi-Fi + Tailscale/WireGuard `lanAddresses()` and QR payloads (`src/deploy.ts`, `src/server.ts`, `web/settings.js`).
- Desktop packaging: Portable C# package (`node desktop/build.mjs` -> `dist/Crane/Crane.exe`) and Windows Electron app + NSIS installer (`desktop/electron/dist/Crane-Desktop-0.10.1-win-x64.exe`, `win-unpacked/Crane.exe`) built and verified with `CRANE_DESKTOP_SMOKE_TEST=1`.
- Android native project (`android/`): Complete native Java source, Keystore AES-GCM credential encryption, multi-address failover & SHA-256 cert pinning, plus Gradle wrapper (`android/gradlew`, `android/gradlew.bat`). Local APK assembly awaits an installed Android SDK/JDK when cross-compiling locally, and cross-platform macOS/Linux Electron binaries run in GitHub Actions release/build workflows.
