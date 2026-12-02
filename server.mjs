import { createServer } from 'node:http';
import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
let cachedDeveloperToken = null;

await loadLocalEnvironment();
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || (process.env.NODE_ENV === 'production' || process.env.PORT ? '0.0.0.0' : '127.0.0.1');

const assets = new Map([
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ['/icon-192.png', ['icon-192.png', 'image/png']],
  ['/icon-512.png', ['icon-512.png', 'image/png']],
  ['/apple-touch-icon.png', ['apple-touch-icon.png', 'image/png']],
  ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']],
  ['/README.md', ['README.md', 'text/markdown; charset=utf-8']],
  ['/privacy.html', ['privacy.html', 'text/html; charset=utf-8']],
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
  } catch { /* Environment variables can be supplied by the host instead. */ }
}

function configuredOrigin(request) {
  const configured = process.env.APP_ORIGIN?.trim();
  if (configured) {
    try { return new URL(configured).origin; }
    catch { return ''; }
  }
  try {
    const proto = String(request.headers['x-forwarded-proto'] || (request.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
    const forwardedHost = String(request.headers['x-forwarded-host'] || request.headers.host || '').split(',')[0].trim();
    return new URL(`${proto}://${forwardedHost}`).origin;
  } catch { return ''; }
}

function spotifyRedirectUri(request) {
  const configured = process.env.SPOTIFY_REDIRECT_URI?.trim();
  if (configured) return configured;
  const origin = configuredOrigin(request);
  return origin ? `${origin}/auth/spotify/callback` : '';
}

function appleSettings() {
  return Boolean(
    process.env.APPLE_MUSIC_TEAM_ID?.trim()
    && process.env.APPLE_MUSIC_KEY_ID?.trim()
    && (process.env.APPLE_MUSIC_PRIVATE_KEY_BASE64?.trim() || process.env.APPLE_MUSIC_PRIVATE_KEY_PATH?.trim() || process.env.APPLE_MUSIC_PRIVATE_KEY?.trim())
  );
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
    "default-src 'self'",
    "script-src 'self' https://js-cdn.music.apple.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https://is1-ssl.mzstatic.com https://is2-ssl.mzstatic.com https://is3-ssl.mzstatic.com https://is4-ssl.mzstatic.com",
    "connect-src 'self' https://accounts.spotify.com https://api.spotify.com https://api.music.apple.com https://*.apple.com https://*.mzstatic.com",
    "font-src 'self' data:",
    "frame-src https://*.apple.com",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self' https://accounts.spotify.com",
  ].join('; '));
}

function base64Url(value) {
  return Buffer.from(value).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function applePrivateKey() {
  const encoded = process.env.APPLE_MUSIC_PRIVATE_KEY_BASE64?.trim();
  if (encoded) return Buffer.from(encoded, 'base64').toString('utf8');
  const filePath = process.env.APPLE_MUSIC_PRIVATE_KEY_PATH?.trim();
  if (filePath) return readFile(resolve(root, filePath), 'utf8');
  const inline = process.env.APPLE_MUSIC_PRIVATE_KEY?.trim();
  return inline ? inline.replace(/\\n/g, '\n') : '';
}

async function issueAppleDeveloperToken(origin) {
  const teamId = process.env.APPLE_MUSIC_TEAM_ID?.trim();
  const keyId = process.env.APPLE_MUSIC_KEY_ID?.trim();
  const privateKey = await applePrivateKey();
  if (!teamId || !keyId || !privateKey) throw new Error('Apple Music signing credentials are incomplete.');

  const now = Math.floor(Date.now() / 1000);
  if (cachedDeveloperToken && cachedDeveloperToken.origin === origin && cachedDeveloperToken.expiresAt > now + 300) return cachedDeveloperToken;
  const header = base64Url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({ iss: teamId, iat: now, exp: now + 3600, origin: [origin] }));
  const signingInput = `${header}.${payload}`;
  const signature = createSign('SHA256').update(signingInput).end().sign({ key: privateKey, dsaEncoding: 'ieee-p1363' });
  const token = `${signingInput}.${base64Url(signature)}`;
  cachedDeveloperToken = { token, origin, expiresAt: now + 3600 };
  return cachedDeveloperToken;
}

async function serveAsset(request, response, pathname) {
  const asset = assets.get(pathname);
  if (!asset) return false;
  try {
    const contents = await readFile(resolve(root, asset[0]));
    response.writeHead(200, {
      'Content-Type': asset[1],
      'Cache-Control': pathname === '/sw.js' ? 'no-cache' : 'public, max-age=0, must-revalidate',
      ...(pathname === '/sw.js' ? { 'Service-Worker-Allowed': '/' } : {}),
    });
    if (request.method === 'HEAD') response.end(); else response.end(contents);
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
  }
  return true;
}

const server = createServer(async (request, response) => {
  setSecurityHeaders(response, request);
  const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json(response, 405, { error: 'Method not allowed.' }, { Allow: 'GET, HEAD' });
  }

  if (pathname === '/api/health') {
    return json(response, 200, { ok: true, spotifyConfigured: Boolean(process.env.SPOTIFY_CLIENT_ID?.trim()), appleConfigured: appleSettings() });
  }

  if (pathname === '/api/config') {
    const origin = configuredOrigin(request);
    return json(response, 200, {
      spotifyConfigured: Boolean(process.env.SPOTIFY_CLIENT_ID?.trim()),
      spotifyClientId: process.env.SPOTIFY_CLIENT_ID?.trim() || '',
      spotifyRedirectUri: spotifyRedirectUri(request),
      appleConfigured: appleSettings() && Boolean(origin),
      publicOrigin: origin,
    });
  }

  if (pathname === '/api/apple/developer-token') {
    const origin = configuredOrigin(request);
    if (!appleSettings() || !origin) return json(response, 503, { error: 'Apple Music signing credentials and APP_ORIGIN are required. See the setup guide.' });
    const requestOrigin = request.headers.origin;
    if (requestOrigin && requestOrigin !== origin) return json(response, 403, { error: 'This Songvista origin is not authorized to request an Apple Music token.' });
    try {
      const token = await issueAppleDeveloperToken(origin);
      return json(response, 200, { token: token.token, expiresAt: token.expiresAt });
    } catch (error) {
      console.error('Apple Music token signing failed:', error.message);
      return json(response, 500, { error: 'Apple Music developer token could not be signed. Check the key configuration.' });
    }
  }

  if (pathname === '/' || pathname === '/auth/spotify/callback') return serveAsset(request, response, '/index.html');
  if (await serveAsset(request, response, pathname)) return;

  response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end('Not found');
});

server.listen(port, host, () => {
  console.log(`Songvista listening on http://${host}:${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
