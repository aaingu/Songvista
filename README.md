# Songvista

Songvista transfers playlists from Spotify to YouTube Music. Sign in with each provider, paste a Spotify playlist link, review YouTube video matches, then create a new playlist. Songvista copies metadata and video IDs; it never copies or streams audio.

The interface is a responsive installable PWA that can also run on your own computer. Spotify uses PKCE. Google OAuth codes are exchanged on the server, while access and refresh tokens and playlist snapshots are encrypted with AES-GCM in the browser’s IndexedDB.

## For people using Songvista

1. Choose **Connect Spotify** and sign in on Spotify.
2. Choose **Connect YouTube Music** and sign in on Google.
3. Paste a link to a Spotify playlist you own or collaborate on.
4. Review the suggested YouTube videos and create the playlist. New playlists are private unless you choose public.

You enter provider credentials only on Spotify or Google. The app asks for a playlist link, not credentials. Each provider card has a **Log out** button; Google logout also asks Google to revoke Songvista’s access.

YouTube Music playlists contain YouTube videos. Search results can be music videos, lyric videos, or other versions, so inspect the choices. The YouTube Data API default quota includes about 100 `search.list` calls per day per Google Cloud project, which usually allows roughly 100 tracks to be searched per day. Playlist insertion also uses quota. A project owner can request additional quota from Google.

## One-time setup for the app operator

Each deployment needs its own provider configuration. Set it once in the server environment; end users do not enter it. Never put the Google OAuth client secret in browser code or a public repository.

Requirements:

- Node.js 20.6 or newer.
- A Spotify Developer app. Spotify development mode has user and account restrictions; review the [Spotify migration guide](https://developer.spotify.com/documentation/web-api/tutorials/february-2026-migration-guide) and current dashboard requirements.
- A Google Cloud project with the **YouTube Data API v3** enabled, OAuth consent screen configured, and an OAuth 2.0 **Web application** client.
- For public deployments, configure the OAuth consent screen and request any verification or quota increases Google requires for your app and audience. Google OAuth apps left in Testing can have refresh tokens that expire after seven days.

### Local setup

1. Copy `.env.example` to `.env`.
2. In the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard), create an app and add this redirect URI:

   `http://127.0.0.1:4173/auth/spotify/callback`

   Set `SPOTIFY_CLIENT_ID`. Spotify uses PKCE, so no Spotify client secret is needed.
3. In [Google Cloud Console](https://console.cloud.google.com/), enable YouTube Data API v3. Create an OAuth client with application type **Web application** and add this Authorized redirect URI:

   `http://127.0.0.1:4173/auth/youtube/callback`

   Put the client ID and secret in `YOUTUBE_CLIENT_ID` and `YOUTUBE_CLIENT_SECRET` in `.env`. Add your Google account as a test user while the consent screen is in Testing.
4. Keep `APP_ORIGIN`, `SPOTIFY_REDIRECT_URI`, and `YOUTUBE_REDIRECT_URI` set to the matching local URLs.
5. Run `npm start` and open <http://127.0.0.1:4173>.

The Spotify client ID is public. Google’s OAuth client secret stays on the server. The backend only exchanges Google authorization codes, refreshes tokens, and handles explicit logout revocation; it does not persist or log provider tokens.

## Run locally

- **macOS:** double-click `start-macos.command`.
- **Windows:** double-click `start-windows.bat`.
- **Linux:** run `./start-linux.sh` (use `chmod +x start-linux.sh` if needed).

Or run `npm start` and open <http://127.0.0.1:4173>. Node.js 20.6+ is required; no npm packages need to be installed.

## Deploy

The project includes a Dockerfile and Render Blueprint. Deploy on HTTPS and set these environment variables in the host’s secret settings:

- `APP_ORIGIN`: the exact HTTPS origin, such as `https://songvista.example.com`.
- `SPOTIFY_CLIENT_ID`: Spotify app’s public Client ID.
- `SPOTIFY_REDIRECT_URI`: `https://songvista.example.com/auth/spotify/callback`.
- `YOUTUBE_CLIENT_ID`: Google OAuth client ID.
- `YOUTUBE_CLIENT_SECRET`: Google OAuth client secret; keep it server-side.
- `YOUTUBE_REDIRECT_URI`: `https://songvista.example.com/auth/youtube/callback`.

Add both deployed callback URLs to their provider app configurations. `/api/health` reports readiness without returning secrets. HTTPS is required for mobile PWA installation and browser encryption. Google must also allow the deployment domain and callback in the OAuth client and consent screen settings.

## Security and local data

- Spotify sign-in uses OAuth PKCE. Google sign-in uses an authorization code, `state`, and PKCE. Google passwords are entered only on Google’s own page.
- The Google authorization code and refresh token pass briefly through the Songvista server for token exchange, refresh, and logout revocation. The server keeps the Google client secret in its environment and does not log or persist tokens.
- Spotify and Google access/refresh tokens are encrypted with AES-GCM before they are saved to IndexedDB. A non-exportable browser key is held in the same browser profile. Spotify tokens go directly from the browser to Spotify; YouTube tokens go directly from the browser to YouTube Data API.
- Up to 20 playlist snapshots are encrypted on the device and are not uploaded. Spotify logout deletes its encrypted session and local snapshots. YouTube Music logout deletes its encrypted token and requests Google revocation.
- Browser encryption protects stored data from casual plaintext inspection. A compromised browser profile or malicious script running on the app origin could still access data while Songvista is open. Use HTTPS and keep the deployment under the operator’s control.
- Song titles and artist names are sent directly from the browser to YouTube search. YouTube search results are videos and may not be the exact recording. Review matches before creating a playlist.
- Spotify playlist reads are limited to playlists you own or collaborate on. Episodes and local files are skipped.
- TuneMyMusic is not integrated; it was used only as a product-flow reference.

See the in-app [privacy notice](privacy.html), [Spotify PKCE authorization](https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow), [Google OAuth web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server), [YouTube search](https://developers.google.com/youtube/v3/docs/search/list), [YouTube playlist creation](https://developers.google.com/youtube/v3/docs/playlists/insert), [playlist item insertion](https://developers.google.com/youtube/v3/docs/playlistItems/insert), and [YouTube quota guide](https://developers.google.com/youtube/v3/determine_quota_cost).

## Download and install

`dist/Songvista-2.2.zip` is the source package with setup guide, Docker/Render files, and desktop launchers. It is not a signed `.dmg`, `.exe`, `.apk`, or App Store `.ipa`. Install the PWA from an HTTPS deployment: Safari on iPhone/iPad uses **Share → Add to Home Screen**; Chrome on Android offers **Install app**; Chrome/Edge on desktop show an install icon when available. Mobile devices use the HTTPS deployment rather than running the local Node server.
