# Songvista

Songvista transfers a playlist from Spotify to Apple Music. Users sign in to both services, paste a Spotify playlist link, review Apple Music matches, and create a new destination playlist. It copies playlist metadata and song IDs, never audio.

The interface is a responsive installable PWA. Spotify login uses PKCE, sessions and recovery snapshots are encrypted on the device, and the Node server keeps the Apple signing key private.

## For people using Songvista

1. Tap **Connect Spotify** and sign in on Spotify.
2. Tap **Connect Apple Music** and authorize with Apple Music.
3. Paste a link to a Spotify playlist you own or collaborate on.
4. Review the suggested Apple Music matches, then confirm the new playlist.

Provider passwords, client secrets, and Apple signing keys are never entered into Songvista by end users. The playlist URL is the only link the user pastes. Spotify’s OAuth return code is handled automatically and removed from the address bar.

Each service card has a one-tap **Log out** button. Spotify logout removes the encrypted Spotify session and local Spotify snapshots. Apple Music logout calls MusicKit’s `unauthorize` method and clears the in-memory Music User Token.

## One-time setup for the app operator

Each hosted or self-hosted Songvista instance needs its own registered provider app configuration. The operator sets it once in the server environment; end users do not enter it. Never put the Apple `.p8` key in browser code, a playlist URL, or a public repository.

Requirements:

- Node.js 20.6 or newer.
- A Spotify Developer app. Current Spotify development mode requires Premium for the app owner and allows up to five approved users; the operator must add those users to the app. A larger public audience requires Spotify extended quota approval. See the [Spotify migration guide](https://developer.spotify.com/documentation/web-api/tutorials/february-2026-migration-guide).
- An Apple Developer Program account with a MusicKit Media ID and Media Services private key.
- Apple Music authorization for users creating library playlists.

For a local single-operator setup:

1. Copy `.env.example` to `.env`.
2. Create a Spotify app in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) and add this exact callback:

   `http://127.0.0.1:4173/auth/spotify/callback`

   Set its Client ID as `SPOTIFY_CLIENT_ID`. PKCE is used; no Spotify client secret is required.
3. In Apple Developer, create a Media ID with MusicKit enabled and a Media Services key. Put the Team ID and key ID in `.env`. Base64-encode the `.p8` key into `APPLE_MUSIC_PRIVATE_KEY_BASE64`:

   - macOS/Linux: `base64 < AuthKey_XXXXXXXXXX.p8 | tr -d '\n'`
   - PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("AuthKey_XXXXXXXXXX.p8"))`
4. Keep `APP_ORIGIN` and `SPOTIFY_REDIRECT_URI` set to the example values for local use.

The Spotify Client ID is a public OAuth identifier. The Apple `.p8` private key remains server-only. The server signs an origin-bound, one-hour Apple developer token.

## Run locally

- **macOS:** double-click `start-macos.command`.
- **Windows:** double-click `start-windows.bat`.
- **Linux:** run `./start-linux.sh` (use `chmod +x start-linux.sh` if needed).

Or run `npm start` and open <http://127.0.0.1:4173>. Node.js 20.6+ is required; no npm packages need to be installed.

## Deploy

The project includes a Dockerfile and Render Blueprint. For a hosted instance, deploy on an HTTPS origin and set these server environment values once:

- `APP_ORIGIN`: the exact HTTPS origin, such as `https://songvista.example.com`.
- `SPOTIFY_CLIENT_ID`: the app’s public Client ID.
- `SPOTIFY_REDIRECT_URI`: `https://songvista.example.com/auth/spotify/callback`.
- `APPLE_MUSIC_TEAM_ID`, `APPLE_MUSIC_KEY_ID`, and `APPLE_MUSIC_PRIVATE_KEY_BASE64`.

Add the deployed redirect URI to that Spotify app’s allowlist. Store the Apple key in the host’s secret environment store. `/api/health` reports readiness without returning secrets. HTTPS is required for mobile PWA installation and browser encryption.

## Security and local data

- Spotify account login uses OAuth PKCE. The authorization code and verifier are short-lived; the app clears them after sign-in.
- The Spotify access and refresh tokens are encrypted with AES-GCM before being saved on the device. Songvista stores a non-exportable browser encryption key in IndexedDB. The server never receives Spotify tokens.
- Playlist checkpoints are also AES-GCM encrypted on the device, with up to 20 recent snapshots. Spotify logout removes the encrypted session, snapshots, and local encryption key.
- Browser encryption protects stored data from casual plaintext inspection. A compromised browser profile or malicious script running on the Songvista origin could still access data while the app is open. Use HTTPS for hosted instances and keep the deployment and dependencies under the operator’s control.
- MusicKit handles Apple Music authorization in the browser. The Music User Token is sent directly to Apple Music, never to the Songvista server. The server keeps the Apple signing key private and signs the developer token.
- Playlist/catalog API requests go directly from the browser to Spotify and Apple Music. Song titles and artists are sent to Apple Music catalog search to find matches.
- Spotify item reads are limited to playlists the signed-in user owns or collaborates on. Episodes and local Spotify files are skipped. Matching results should be reviewed before transfer.
- TuneMyMusic is not integrated; it was used only as a product-flow reference.

See the in-app [privacy notice](privacy.html), [Spotify PKCE authorization](https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow), [Spotify’s Developer Policy](https://developer.spotify.com/policy), [Get Playlist Items](https://developer.spotify.com/documentation/web-api/reference/get-playlists-items), and Apple’s [developer token](https://developer.apple.com/documentation/applemusicapi/generating-developer-tokens), [MusicKit authorization](https://developer.apple.com/documentation/applemusicapi/user-authentication-for-musickit), and [playlist creation](https://developer.apple.com/documentation/applemusicapi/create-a-new-library-playlist) docs.

## Download and install

`dist/Songvista-2.1.zip` is the source package with setup guide, Docker/Render files, and desktop launchers. It is not a signed `.dmg`, `.exe`, `.apk`, or App Store `.ipa`. Install the PWA from an HTTPS deployment: Safari on iPhone/iPad uses **Share → Add to Home Screen**; Chrome on Android offers **Install app**; Chrome/Edge on desktop show an install icon when available. Mobile devices use the HTTPS deployment rather than running the local Node server.
