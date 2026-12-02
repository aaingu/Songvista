import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
await loadLocalEnvironment();
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || (process.env.NODE_ENV === 'production' || process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const assets = new Map([
  ['/index.html', ['index.html', 'text/html; charset=utf-8']], ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']], ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']], ['/icon-192.png', ['icon-192.png', 'image/png']], ['/icon-512.png', ['icon-512.png', 'image/png']],
  ['/apple-touch-icon.png', ['apple-touch-icon.png', 'image/png']], ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']],
  ['/README.md', ['README.md', 'text/markdown; charset=utf-8']], ['/privacy.html', ['privacy.html', 'text/html; charset=utf-8']],
]);

async function loadLocalEnvironment() {
  try {
    const contents = await readFile(resolve(root, '.env'), 'utf8');
    for (const line of contents.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match || match[1].startsWith('#') || process.env[match[1]] !== undefined) continue;
      let value = match[2];
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      process.env[match[1]] = value.replace(/\\n/g, '\n');
    }
  } catch { /* The host may supply environment variables. */ }
}

function configuredOrigin(request) {
  const configured = process.env.APP_ORIGIN?.trim();
  if (configured) { try { return new URL(configured).origin; } catch { return ''; } }
  try {
    const proto = String(request.headers['x-forwarded-proto'] || (request.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
    const host = String(request.headers['x-forwarded-host'] || request.headers.host || '').split(',')[0].trim();
    return new URL(`${proto}://${host}`).origin;
  } catch { return ''; }
}

function spotifyRedirectUri(request) {
  return process.env.SPOTIFY_REDIRECT_URI?.trim() || `${configuredOrigin(request)}/auth/spotify/callback`;
}
function youtubeRedirectUri(request) {
  return process.env.YOUTUBE_REDIRECT_URI?.trim() || `${configuredOrigin(request)}/auth/youtube/callback`;
}
function youtubeConfigured() {
  return Boolean(process.env.YOUTUBE_CLIENT_ID?.trim() && process.env.YOUTUBE_CLIENT_SECRET?.trim());
}
function json(response, status, body, extraHeaders = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  response.end(JSON.stringify(body));
}
function setSecurityHeaders(response, request) {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  const forwardedProto = String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  if (request.socket.encrypted || forwardedProto === 'https') response.setHeader('Strict-Transport-Security', 'max-age=31536000');
  response.setHeader('Content-Security-Policy', [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:", "connect-src 'self' https://accounts.spotify.com https://api.spotify.com https://accounts.google.com https://oauth2.googleapis.com https://www.googleapis.com",
    "font-src 'self' data:", "frame-src https://accounts.google.com", "worker-src 'self' blob:", "object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'",
    "form-action 'self' https://accounts.spotify.com https://accounts.google.com",
  ].join('; '));
}
async function serveAsset(request, response, pathname) {
  const asset = assets.get(pathname);
  if (!asset) return false;
  try {
    const contents = await readFile(resolve(root, asset[0]));
    response.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': pathname === '/sw.js' ? 'no-cache' : 'public, max-age=0, must-revalidate', ...(pathname === '/sw.js' ? { 'Service-Worker-Allowed': '/' } : {}) });
    if (request.method === 'HEAD') response.end(); else response.end(contents);
  } catch { response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); response.end('Not found'); }
  return true;
}
async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) throw Object.assign(new Error('Request body is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('A valid JSON request body is required.'), { status: 400 }); }
}
function isSameOrigin(request, origin) {
  const requestOrigin = request.headers.origin;
  return Boolean(origin && requestOrigin === origin);
}
async function googleTokenRequest(params) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params),
  });
  const result = await response.json();
  return { ok: response.ok, status: response.status, result };
}

const server = createServer(async (request, response) => {
  setSecurityHeaders(response, request);
  const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  const origin = configuredOrigin(request);

  if (pathname === '/api/health' && request.method === 'GET') {
    return json(response, 200, { ok: true, spotifyConfigured: Boolean(process.env.SPOTIFY_CLIENT_ID?.trim()), youtubeConfigured: youtubeConfigured() });
  }
  if (pathname === '/api/config' && request.method === 'GET') {
    return json(response, 200, {
      spotifyConfigured: Boolean(process.env.SPOTIFY_CLIENT_ID?.trim()), spotifyClientId: process.env.SPOTIFY_CLIENT_ID?.trim() || '',
      spotifyRedirectUri: spotifyRedirectUri(request), youtubeConfigured: youtubeConfigured(), youtubeClientId: process.env.YOUTUBE_CLIENT_ID?.trim() || '',
      youtubeRedirectUri: youtubeRedirectUri(request), publicOrigin: origin,
    });
  }
  if (pathname === '/api/youtube/exchange' || pathname === '/api/youtube/refresh' || pathname === '/api/youtube/revoke') {
    if (request.method !== 'POST') return json(response, 405, { error: 'Method not allowed.' }, { Allow: 'POST' });
    if (!youtubeConfigured() || !origin) return json(response, 503, { error: 'Google OAuth is not configured. See the setup guide.' });
    if (!isSameOrigin(request, origin)) return json(response, 403, { error: 'This Songvista origin is not authorized.' });
    if (!String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return json(response, 415, { error: 'Send application/json.' });
    try {
      const input = await readJson(request);
      if (pathname.endsWith('/revoke')) {
        const token = String(input.refreshToken || input.accessToken || '');
        if (!token || token.length > 8192) return json(response, 400, { error: 'A valid Google token is required.' });
        const revoked = await fetch('https://oauth2.googleapis.com/revoke', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }),
        });
        return json(response, revoked.ok ? 200 : 502, { ok: revoked.ok, error: revoked.ok ? undefined : 'Google could not revoke this session.' });
      }
      let params;
      if (pathname.endsWith('/exchange')) {
        if (!input.code || !input.codeVerifier) return json(response, 400, { error: 'The authorization code or PKCE verifier is missing.' });
        params = { grant_type: 'authorization_code', code: String(input.code), code_verifier: String(input.codeVerifier), client_id: process.env.YOUTUBE_CLIENT_ID.trim(), client_secret: process.env.YOUTUBE_CLIENT_SECRET.trim(), redirect_uri: youtubeRedirectUri(request) };
      } else {
        if (!input.refreshToken) return json(response, 400, { error: 'The refresh token is missing.' });
        params = { grant_type: 'refresh_token', refresh_token: String(input.refreshToken), client_id: process.env.YOUTUBE_CLIENT_ID.trim(), client_secret: process.env.YOUTUBE_CLIENT_SECRET.trim() };
      }
      const token = await googleTokenRequest(params);
      if (!token.ok) return json(response, token.status >= 400 && token.status < 500 ? token.status : 502, { error: token.result.error_description || token.result.error || 'Google could not authorize this request.' });
      return json(response, 200, token.result);
    } catch (error) {
      return json(response, error.status || 502, { error: error.status ? error.message : 'Google authorization service could not be reached.' });
    }
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return json(response, 405, { error: 'Method not allowed.' }, { Allow: 'GET, HEAD, POST' });
  if (pathname === '/' || pathname === '/auth/spotify/callback' || pathname === '/auth/youtube/callback') return serveAsset(request, response, '/index.html');
  if (await serveAsset(request, response, pathname)) return;
  response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end('Not found');
});

server.listen(port, host, () => console.log(`Songvista listening on http://${host}:${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
