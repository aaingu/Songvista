(() => {
  'use strict';

  const SNAPSHOT_KEY = 'songvista.transfer-history.v2';
  const TOKEN_KEY = 'songvista.spotify-session.v1';
  const OAUTH_PENDING_KEY = 'songvista.spotify-oauth-pending.v1';
  const VAULT_DB = 'songvista-private-v1';
  const VAULT_RECORDS = 'records';
  const VAULT_KEYS = 'keys';
  const VAULT_KEY_ID = 'device-aes-gcm-256';
  const SPOTIFY_SESSION_RECORD = 'spotify-session';
  const YOUTUBE_SESSION_RECORD = 'youtube-session';
  const YOUTUBE_OAUTH_PENDING_KEY = 'songvista.youtube-oauth-pending.v1';
  const SNAPSHOT_RECORD = 'transfer-history';
  const MAX_SNAPSHOTS = 20;
  const SPOTIFY_API = 'https://api.spotify.com/v1';
  const YOUTUBE_API = 'https://www.googleapis.com/youtube/v3';
  const $ = (selector, root = document) => root.querySelector(selector);
  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
  const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const cleanText = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const spotifyCallbackResult = (() => {
    const url = new URL(location.href);
    if (url.pathname !== '/auth/spotify/callback') return null;
    const result = { code: url.searchParams.get('code'), state: url.searchParams.get('state'), error: url.searchParams.get('error') };
    url.search = '';
    history.replaceState(null, '', `${url.pathname}${url.hash}`);
    return result;
  })();

  let toastTimer;
  let deferredInstall;
  let confirmAction = null;

  let transferInProgress = false;
  let vaultKeyPromise = null;
  let snapshotWriteQueue = Promise.resolve();
  const state = {
    config: null,
    spotifyToken: null,
    spotifyUser: null,
    selectedPlaylist: null,
    sourceTracks: [],
    matches: [],
    youtubeAuthorized: false,
    youtubeToken: null,
    spotifyLoginMessage: '',
    snapshots: [],
    snapshotTimer: 0,
  };

  function openVault() {
    return new Promise((resolve, reject) => {
      if (!globalThis.indexedDB) { reject(new Error('Encrypted browser storage is unavailable.')); return; }
      const request = indexedDB.open(VAULT_DB, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(VAULT_RECORDS)) database.createObjectStore(VAULT_RECORDS);
        if (!database.objectStoreNames.contains(VAULT_KEYS)) database.createObjectStore(VAULT_KEYS);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Encrypted browser storage could not open.'));
      request.onblocked = () => reject(new Error('Encrypted browser storage is busy in another tab.'));
    });
  }

  function idbRequest(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Encrypted browser storage request failed.'));
    });
  }

  function idbTransactionDone(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('Encrypted browser storage write failed.'));
      transaction.onabort = () => reject(transaction.error || new Error('Encrypted browser storage write was cancelled.'));
    });
  }

  async function readVaultRecord(storeName, key) {
    const database = await openVault();
    try {
      const transaction = database.transaction(storeName, 'readonly');
      const complete = idbTransactionDone(transaction);
      const value = await idbRequest(transaction.objectStore(storeName).get(key));
      await complete;
      return value;
    } finally { database.close(); }
  }

  async function writeVaultRecord(storeName, key, value) {
    const database = await openVault();
    try {
      const transaction = database.transaction(storeName, 'readwrite');
      const complete = idbTransactionDone(transaction);
      transaction.objectStore(storeName).put(value, key);
      await complete;
    } finally { database.close(); }
  }

  async function deleteVaultRecord(storeName, key) {
    const database = await openVault();
    try {
      const transaction = database.transaction(storeName, 'readwrite');
      const complete = idbTransactionDone(transaction);
      transaction.objectStore(storeName).delete(key);
      await complete;
    } finally { database.close(); }
  }

  async function getVaultKey() {
    if (vaultKeyPromise) return vaultKeyPromise;
    vaultKeyPromise = (async () => {
      if (!globalThis.crypto?.subtle) throw new Error('Secure browser encryption is unavailable. Use HTTPS or a localhost launch.');
      const existing = await readVaultRecord(VAULT_KEYS, VAULT_KEY_ID);
      if (existing) return existing;
      const generated = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const database = await openVault();
      try {
        const transaction = database.transaction(VAULT_KEYS, 'readwrite');
        const complete = idbTransactionDone(transaction);
        transaction.objectStore(VAULT_KEYS).add(generated, VAULT_KEY_ID);
        await complete;
      } catch {
        // Another tab may have created the key first; read its key below.
      } finally { database.close(); }
      const stored = await readVaultRecord(VAULT_KEYS, VAULT_KEY_ID);
      if (!stored) throw new Error('A secure device key could not be saved.');
      return stored;
    })();
    try { return await vaultKeyPromise; }
    catch (error) { vaultKeyPromise = null; throw error; }
  }

  async function encryptPayload(value) {
    const key = await getVaultKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify(value));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));
    return { version: 1, iv: base64Url(iv), data: base64Url(ciphertext) };
  }

  async function decryptPayload(envelope) {
    if (envelope?.version !== 1 || !envelope.iv || !envelope.data) throw new Error('Encrypted local data is invalid.');
    const key = await getVaultKey();
    const iv = fromBase64Url(envelope.iv);
    const ciphertext = fromBase64Url(envelope.data);
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    return JSON.parse(new TextDecoder().decode(plaintext));
  }

  async function readSnapshots() {
    try {
      const legacy = localStorage.getItem(SNAPSHOT_KEY);
      if (legacy) {
        const stored = JSON.parse(legacy);
        const snapshots = Array.isArray(stored) ? stored.slice(0, MAX_SNAPSHOTS) : [];
        state.snapshots = snapshots;
        const saved = await persistSnapshots();
        localStorage.removeItem(SNAPSHOT_KEY);
        if (!saved) showToast('Older unencrypted checkpoints were removed because secure storage is unavailable.');
        return snapshots;
      }
      const encrypted = await readVaultRecord(VAULT_RECORDS, SNAPSHOT_RECORD);
      if (!encrypted) return [];
      const snapshots = await decryptPayload(encrypted);
      return Array.isArray(snapshots) ? snapshots.slice(0, MAX_SNAPSHOTS) : [];
    } catch {
      showToast('Encrypted snapshots could not be opened. You can still make a new transfer.');
      return [];
    }
  }

  function showToast(message, timeout = 3000) {
    const toast = $('#toast');
    toast.textContent = message;
    toast.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('is-visible'), timeout);
  }

  function setConnectionMessage(message, ready = false) {
    const status = $('#connection-status');
    status.classList.toggle('is-ready', ready);
    status.lastElementChild.textContent = message;
  }

  async function saveSession() {
    sessionStorage.removeItem(TOKEN_KEY);
    if (!state.spotifyToken) {
      try { await deleteVaultRecord(VAULT_RECORDS, SPOTIFY_SESSION_RECORD); } catch { /* No saved session to remove. */ }
      return true;
    }
    try {
      const encrypted = await encryptPayload(state.spotifyToken);
      await writeVaultRecord(VAULT_RECORDS, SPOTIFY_SESSION_RECORD, encrypted);
      return true;
    } catch {
      showToast('Spotify is connected for this visit, but secure sign-in storage is unavailable.');
      return false;
    }
  }

  function saveSnapshot(reason = 'Checkpoint') {
    if (!state.sourceTracks.length || !state.selectedPlaylist) return;
    clearTimeout(state.snapshotTimer);
    state.snapshotTimer = setTimeout(() => {
      const snapshot = {
        id: makeId(), name: state.selectedPlaylist.name, playlistId: state.selectedPlaylist.id,
        spotifyUrl: state.selectedPlaylist.external_urls?.spotify || '', createdAt: new Date().toISOString(),
        reason, tracks: state.sourceTracks.map((track) => ({ ...track })), matches: state.matches.map((match) => ({
          spotifyTrack: { ...match.spotifyTrack }, candidates: match.candidates.map((candidate) => ({ ...candidate })),
          chosenYouTubeId: match.chosenYouTubeId || match.chosenAppleId || '', score: match.score || 0, manuallySkipped: Boolean(match.manuallySkipped),
        }))
      };
      const signature = JSON.stringify({ playlistId: snapshot.playlistId, tracks: snapshot.tracks.map((track) => track.id), matches: snapshot.matches.map((match) => (match.chosenYouTubeId || match.chosenAppleId)) });
      if (state.snapshots[0]?.signature === signature) return;
      snapshot.signature = signature;
      state.snapshots.unshift(snapshot);
      state.snapshots = state.snapshots.slice(0, MAX_SNAPSHOTS);
      void persistSnapshots();
      renderHistory();
    }, 450);
  }

  function persistSnapshots() {
    snapshotWriteQueue = snapshotWriteQueue.catch(() => {}).then(persistSnapshotsNow);
    return snapshotWriteQueue;
  }

  async function persistSnapshotsNow() {
    while (JSON.stringify(state.snapshots).length > 5_000_000 && state.snapshots.length > 1) state.snapshots.pop();
    if (JSON.stringify(state.snapshots).length > 5_000_000) {
      showToast('This playlist is too large for a local checkpoint. The transfer can continue.');
      return false;
    }
    try {
      if (!state.snapshots.length) {
        await deleteVaultRecord(VAULT_RECORDS, SNAPSHOT_RECORD);
      } else {
        await writeVaultRecord(VAULT_RECORDS, SNAPSHOT_RECORD, await encryptPayload(state.snapshots));
      }
      localStorage.removeItem(SNAPSHOT_KEY);
      return true;
    } catch {
      showToast('Encrypted local snapshots are unavailable. The transfer can still continue.');
      return false;
    }
  }

  function makeId() {
    return globalThis.crypto?.randomUUID?.() || `sv-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  }

  function base64Url(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function fromBase64Url(value) {
    const base64 = String(value).replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - base64.length % 4) % 4);
    const binary = atob(padded);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  }

  async function createPkcePair() {
    const verifierBytes = crypto.getRandomValues(new Uint8Array(64));
    const verifier = base64Url(verifierBytes);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return { verifier, challenge: base64Url(new Uint8Array(digest)) };
  }

  async function bootstrap() {
    observeReveal();
    bindUi();
    try {
      const response = await fetch('/api/config', { cache: 'no-store' });
      state.config = await response.json();
    } catch {
      state.config = { spotifyConfigured: false, youtubeConfigured: false, spotifyRedirectUri: '' };
    }
    const missingSetup = !state.config.spotifyConfigured || !state.config.youtubeConfigured;
    $('#credentials-note').hidden = !missingSetup;
    if (!state.config.spotifyConfigured && !state.config.youtubeConfigured) setConnectionMessage('Server setup required');
    else if (!state.config.spotifyConfigured) setConnectionMessage('Spotify setup required');
    else if (!state.config.youtubeConfigured) setConnectionMessage('Google setup required');
    updateConnectButtons();
    await handleSpotifyCallback();
    await handleYouTubeCallback();
    await restoreSpotifySession();
    state.snapshots = await readSnapshots();
    await restoreYouTubeSession();
    renderHistory();
    if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }

  function observeReveal() {
    const elements = document.querySelectorAll('.reveal');
    if (!('IntersectionObserver' in window)) { elements.forEach((element) => element.classList.add('is-visible')); return; }
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) { entry.target.classList.add('is-visible'); observer.unobserve(entry.target); }
      });
    }, { threshold: .08 });
    elements.forEach((element, index) => { element.style.transitionDelay = `${Math.min(index * 80, 240)}ms`; observer.observe(element); });
  }

  function updateConnectButtons() {
    const spotifyButton = $('#spotify-connect');
    const youtubeButton = $('#youtube-connect');
    if (state.spotifyToken?.accessToken) {
      spotifyButton.innerHTML = '<span>Log out</span><i>×</i>';
      $('#spotify-card').classList.add('is-connected');
      $('#playlist-picker-wrap').hidden = false;
      $('#spotify-account').textContent = state.spotifyUser?.display_name ? `Signed in as ${state.spotifyUser.display_name}` : 'Spotify account connected';
    } else {
      spotifyButton.innerHTML = '<span>Connect Spotify</span><i>↗</i>';
      $('#spotify-card').classList.remove('is-connected');
      $('#playlist-picker-wrap').hidden = true;
      $('#spotify-account').textContent = state.config?.spotifyConfigured ? 'Sign in, then paste a playlist link' : 'Provider login setup needed';
    }
    if (state.youtubeAuthorized) {
      youtubeButton.innerHTML = '<span>Log out</span><i>×</i>';
      $('#youtube-card').classList.add('is-connected');
      $('#youtube-account').textContent = 'YouTube Music authorized';
    } else {
      youtubeButton.innerHTML = '<span>Connect YouTube Music</span><i>↗</i>';
      $('#youtube-card').classList.remove('is-connected');
      $('#youtube-account').textContent = state.config?.youtubeConfigured ? 'Sign in with Google to create a playlist' : 'Google OAuth setup needed';
    }
    const both = Boolean(state.spotifyToken?.accessToken && state.youtubeAuthorized);
    if (both) setConnectionMessage('Both accounts connected', true);
    else if (!state.spotifyToken?.accessToken && state.spotifyLoginMessage) setConnectionMessage(state.spotifyLoginMessage);
    else if (!state.config?.spotifyConfigured && !state.config?.youtubeConfigured) setConnectionMessage('Server setup required');
    else if (!state.config?.spotifyConfigured) setConnectionMessage('Spotify setup required');
    else if (!state.config?.youtubeConfigured) setConnectionMessage('YouTube Music setup required');
    else if (state.spotifyToken?.accessToken) setConnectionMessage('Connect YouTube Music');
    else if (state.youtubeAuthorized) setConnectionMessage('Connect Spotify');
    else setConnectionMessage('Waiting for connections');
    syncPlaylistLinkButton();
    $('#match-button').disabled = !state.sourceTracks.length || !state.youtubeAuthorized || transferInProgress;
    if (state.matches.length) updateMatchSummary();
    if (state.config && (!state.config.spotifyConfigured || !state.config.youtubeConfigured)) $('#credentials-note').hidden = false;
  }

  async function handleSpotifyCallback() {
    if (!spotifyCallbackResult) return;
    const { code, state: stateParam, error: callbackError } = spotifyCallbackResult;
    if (!code && !callbackError) return;
    const pendingEncrypted = sessionStorage.getItem(OAUTH_PENDING_KEY);
    const legacyState = sessionStorage.getItem('songvista.spotify-oauth-state');
    const legacyVerifier = sessionStorage.getItem('songvista.spotify-pkce-verifier');
    sessionStorage.removeItem(OAUTH_PENDING_KEY);
    sessionStorage.removeItem('songvista.spotify-oauth-state');
    sessionStorage.removeItem('songvista.spotify-pkce-verifier');
    if (callbackError) { state.spotifyLoginMessage = `Spotify sign-in cancelled (${callbackError})`; updateConnectButtons(); showToast(state.spotifyLoginMessage, 15_000); return; }
    let expectedState = legacyState;
    let verifier = legacyVerifier;
    if (pendingEncrypted) {
      try {
        const pending = await decryptPayload(JSON.parse(pendingEncrypted));
        expectedState = pending.oauthState;
        verifier = pending.verifier;
      } catch { /* Fail closed below if the encrypted login state cannot be read. */ }
    }
    if (!code || !stateParam || stateParam !== expectedState || !verifier) {
      state.spotifyLoginMessage = 'Spotify sign-in could not be verified. Retry in the same Safari tab.';
      updateConnectButtons();
      showToast(state.spotifyLoginMessage, 15_000);
      return;
    }
    try {
      const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: state.config.spotifyRedirectUri, client_id: state.config.spotifyClientId, code_verifier: verifier });
      const response = await fetch('https://accounts.spotify.com/api/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error_description || result.error || 'Spotify could not authorize this app.');
      state.spotifyToken = tokenFromResponse(result);
      await saveSession();
      await loadSpotifyIdentityAndPlaylists();
      showToast('Spotify connected. Paste a playlist link to continue.');
    } catch (error) {
      state.spotifyLoginMessage = `Spotify sign-in failed: ${error.message || 'unknown error'}`;
      updateConnectButtons();
      showToast(state.spotifyLoginMessage, 15_000);
    }
  }

  function tokenFromResponse(response, previous = null) {
    return {
      accessToken: response.access_token,
      refreshToken: response.refresh_token || previous?.refreshToken || '',
      expiresAt: Date.now() + Number(response.expires_in || 3600) * 1000,
      scopes: response.scope || previous?.scopes || '',
    };
  }

  async function restoreSpotifySession() {
    try {
      const legacySession = sessionStorage.getItem(TOKEN_KEY);
      sessionStorage.removeItem(TOKEN_KEY);
      const encrypted = await readVaultRecord(VAULT_RECORDS, SPOTIFY_SESSION_RECORD);
      if (encrypted) state.spotifyToken = await decryptPayload(encrypted);
      else {
        const legacy = JSON.parse(legacySession || 'null');
        if (legacy?.accessToken) {
          state.spotifyToken = legacy;
          await saveSession();
        }
      }
      if (!state.spotifyToken) return;
      if (!state.spotifyToken.refreshToken && (!state.spotifyToken.accessToken || state.spotifyToken.expiresAt < Date.now())) {
        state.spotifyToken = null;
        await saveSession();
        return;
      }
      await loadSpotifyIdentityAndPlaylists();
    } catch (error) {
      state.spotifyToken = null;
      sessionStorage.removeItem(TOKEN_KEY);
      try { await deleteVaultRecord(VAULT_RECORDS, SPOTIFY_SESSION_RECORD); } catch { /* Clear on the next sign-in. */ }
      updateConnectButtons();
      showToast(error.message || 'Your saved Spotify sign-in could not be opened. Log in again.');
    }
  }

  async function connectSpotify() {
    if (!state.config?.spotifyConfigured) { showToast('Spotify sign-in is not set up for this app yet. Contact its operator.'); return; }
    state.spotifyLoginMessage = '';
    const button = $('#spotify-connect');
    button.classList.add('is-loading');
    try {
      const { verifier, challenge } = await createPkcePair();
      const oauthState = base64Url(crypto.getRandomValues(new Uint8Array(24)));
      const pending = await encryptPayload({ oauthState, verifier });
      sessionStorage.setItem(OAUTH_PENDING_KEY, JSON.stringify(pending));
      // Keep a tab-scoped fallback for browsers that cannot reopen the IndexedDB CryptoKey after OAuth navigation.
      sessionStorage.setItem('songvista.spotify-oauth-state', oauthState);
      sessionStorage.setItem('songvista.spotify-pkce-verifier', verifier);
      const authorize = new URL('https://accounts.spotify.com/authorize');
      authorize.search = new URLSearchParams({
        client_id: state.config.spotifyClientId,
        response_type: 'code',
        redirect_uri: state.config.spotifyRedirectUri,
        scope: 'user-read-private playlist-read-private playlist-read-collaborative',
        code_challenge_method: 'S256', code_challenge: challenge, state: oauthState,
      }).toString();
      location.assign(authorize.href);
    } catch (error) {
      button.classList.remove('is-loading');
      showToast(error.message || 'Could not start Spotify authorization.');
    }
  }

  async function getSpotifyAccessToken() {
    if (!state.spotifyToken) throw new Error('Connect Spotify to continue.');
    if (state.spotifyToken.expiresAt > Date.now() + 60_000) return state.spotifyToken.accessToken;
    if (!state.spotifyToken.refreshToken) throw new Error('Your Spotify session expired. Connect Spotify again.');
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: state.spotifyToken.refreshToken, client_id: state.config.spotifyClientId });
    const response = await fetch('https://accounts.spotify.com/api/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error_description || 'Spotify session expired. Connect again.');
    state.spotifyToken = tokenFromResponse(result, state.spotifyToken);
    await saveSession();
    return state.spotifyToken.accessToken;
  }

  async function spotifyFetch(path, options = {}, retry = true) {
    const token = await getSpotifyAccessToken();
    const url = path instanceof URL ? path : /^https?:\/\//.test(path) ? new URL(path) : new URL(String(path).replace(/^\/+/, ''), `${SPOTIFY_API}/`);
    if (url.origin !== SPOTIFY_API.replace(/\/v1$/, '')) throw new Error('Spotify returned an unexpected API link.');
    const response = await fetch(url.href, { ...options, headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` } });
    if (response.status === 401 && retry && state.spotifyToken?.refreshToken) {
      state.spotifyToken.expiresAt = 0;
      await getSpotifyAccessToken();
      return spotifyFetch(url, options, false);
    }
    if (response.status === 429 && retry) {
      const waitMs = Math.min(Number(response.headers.get('Retry-After') || 2), 10) * 1000;
      await sleep(waitMs);
      return spotifyFetch(url, options, false);
    }
    if (!response.ok) throw new Error(await responseMessage(response, 'Spotify request failed.'));
    if (response.status === 204) return null;
    return response.json();
  }

  async function loadSpotifyIdentityAndPlaylists() {
    updateConnectButtons();
    $('#spotify-connect').classList.add('is-loading');
    try {
      state.spotifyUser = await spotifyFetch('/me');
      updateConnectButtons();
    } finally { $('#spotify-connect').classList.remove('is-loading'); }
  }

  function playlistItemCount(playlist) {
    return Number(playlist?.items?.total ?? playlist?.tracks?.total ?? playlist?.items?.length ?? playlist?.tracks?.length ?? 0);
  }

  function syncPlaylistLinkButton() {
    const button = $('#load-playlist-link');
    if (button) button.disabled = !state.spotifyToken?.accessToken || !cleanText($('#spotify-playlist-url')?.value);
  }

  function spotifyPlaylistIdFromUrl(value) {
    let url;
    try { url = new URL(value.trim()); }
    catch { throw new Error('Paste a full Spotify playlist link.'); }
    if (url.protocol !== 'https:' || url.hostname !== 'open.spotify.com' || url.username || url.password) {
      throw new Error('Use a playlist link from open.spotify.com.');
    }
    const parts = url.pathname.split('/').filter(Boolean);
    const playlistIndex = parts.lastIndexOf('playlist');
    const id = playlistIndex >= 0 ? parts[playlistIndex + 1] : '';
    if (!id || !/^[A-Za-z0-9]{10,64}$/.test(id)) throw new Error('That Spotify link does not contain a playlist ID.');
    return id;
  }

  async function loadSpotifyPlaylistFromLink(event) {
    event.preventDefault();
    if (!state.spotifyToken?.accessToken) { showToast('Sign in to Spotify before loading a playlist.'); return; }
    const button = $('#load-playlist-link');
    button.disabled = true;
    button.classList.add('is-loading');
    try {
      const id = spotifyPlaylistIdFromUrl($('#spotify-playlist-url').value);
      const playlist = await spotifyFetch(`/playlists/${encodeURIComponent(id)}`);
      if (!playlist?.id || playlist.id !== id) throw new Error('Spotify could not find that playlist.');
      if (playlist.owner?.id !== state.spotifyUser?.id && !playlist.collaborative) {
        throw new Error('Spotify only allows this app to read playlists you own or collaborate on.');
      }
      state.selectedPlaylist = playlist;
      const count = playlistItemCount(playlist);
      $('#spotify-playlist-meta').textContent = `${playlist.name} · ${count.toLocaleString()} ${count === 1 ? 'track' : 'tracks'}`;
      $('#spotify-playlist-meta').hidden = false;
      $('#destination-name').value = playlist.name || '';
      await loadPlaylistTracks();
    } catch (error) {
      showToast(error.message || 'Could not load that Spotify playlist.');
    } finally {
      button.classList.remove('is-loading');
      syncPlaylistLinkButton();
    }
  }

  async function loadPlaylistTracks() {
    if (!state.selectedPlaylist) return;
    const button = $('#load-playlist-link');
    button.classList.add('is-loading');
    button.disabled = true;
    try {
      const playlist = state.selectedPlaylist;
      const tracks = [];
      let offset = 0;
      let next = `${SPOTIFY_API}/playlists/${encodeURIComponent(playlist.id)}/items?limit=50&offset=0`;
      while (next && tracks.length < 10_000) {
        const page = await spotifyFetch(next);
        for (const row of page.items || []) {
          const item = row.item || row.track;
          if (!item || item.type !== 'track' || item.is_local || !item.name) continue;
          tracks.push({
            id: item.id || makeId(), title: item.name, artist: (item.artists || []).map((artist) => artist.name).filter(Boolean).join(', '),
            album: item.album?.name || '', durationMs: Number(item.duration_ms || 0), spotifyUrl: item.external_urls?.spotify || `https://open.spotify.com/track/${encodeURIComponent(item.id || '')}`,
          });
        }
        next = page.next;
        if (next && new URL(next).origin !== 'https://api.spotify.com') throw new Error('Spotify returned an unexpected playlist page.');
        offset += 50;
        if (!page.next && page.total > offset) next = `${SPOTIFY_API}/playlists/${encodeURIComponent(playlist.id)}/items?limit=50&offset=${offset}`;
      }
      if (!tracks.length) throw new Error('No transferable songs found in this playlist. Spotify may block reads for playlists you do not own or collaborate on.');
      state.sourceTracks = tracks;
      state.matches = [];
      $('#transfer-workspace').hidden = false;
      $('#transfer-placeholder').hidden = true;
      $('#success-panel').hidden = true;
      $('#create-playlist-row').hidden = true;
      $('#tracks-wrap').hidden = true;
      $('#tracks-empty').hidden = false;
      $('#tracks-empty').innerHTML = '<span class="empty-wave">∿</span><p>Your track-by-track review will appear here.</p>';
      $('#transfer-playlist-name').textContent = playlist.name;
      $('#source-playlist-link').href = safeSpotifyUrl(playlist.external_urls?.spotify) || `https://open.spotify.com/playlist/${encodeURIComponent(playlist.id)}`;
      $('#source-track-count').textContent = tracks.length.toLocaleString();
      $('#matched-track-count').textContent = '—';
      $('#unmatched-track-count').textContent = '—';
      $('#match-status').textContent = `${tracks.length} Spotify tracks loaded. Find YouTube Music matches to review each one.`;
      $('#destination-name').value = playlist.name;
      $('#match-button-label').textContent = 'Find YouTube matches';
      $('#reset-transfer').hidden = false;
      saveSnapshot('Spotify playlist loaded');
      updateConnectButtons();
      $('#transfer-workspace').scrollIntoView({ behavior: 'smooth', block: 'center' });
      showToast(`${tracks.length} tracks loaded from Spotify`);
    } catch (error) {
      showToast(error.message || 'Could not load that playlist.');
    } finally {
      button.classList.remove('is-loading');
      syncPlaylistLinkButton();
    }
  }

  function safeSpotifyUrl(value) {
    try { const url = new URL(value); return url.protocol === 'https:' && (url.hostname === 'open.spotify.com' || url.hostname.endsWith('.spotify.com')) ? url.href : ''; }
    catch { return ''; }
  }

  function safeYouTubeUrl(value) {
    try { const url = new URL(value); return url.protocol === 'https:' && ['youtube.com', 'www.youtube.com', 'music.youtube.com', 'youtu.be'].includes(url.hostname) ? url.href : ''; }
    catch { return ''; }
  }

  async function handleYouTubeCallback() {
    const url = new URL(location.href);
    if (url.pathname !== '/auth/youtube/callback') return;
    const code = url.searchParams.get('code');
    const callbackError = url.searchParams.get('error');
    const returnedState = url.searchParams.get('state');
    const stored = sessionStorage.getItem(YOUTUBE_OAUTH_PENDING_KEY);
    sessionStorage.removeItem(YOUTUBE_OAUTH_PENDING_KEY);
    url.search = '';
    history.replaceState(null, '', `${url.pathname}${url.hash}`);
    if (callbackError) { showToast('Google sign-in was cancelled.'); return; }
    let pending;
    try { pending = stored ? await decryptPayload(JSON.parse(stored)) : null; } catch { pending = null; }
    if (!code || !pending?.oauthState || returnedState !== pending.oauthState || !pending.verifier) {
      showToast('Google sign-in could not be verified. Please connect again.');
      return;
    }
    try {
      const response = await fetch('/api/youtube/exchange', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, codeVerifier: pending.verifier }), cache: 'no-store',
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Google could not authorize this app.');
      state.youtubeToken = youtubeTokenFromResponse(result);
      state.youtubeAuthorized = true;
      await saveYouTubeSession();
      updateConnectButtons();
      showToast('YouTube Music connected. New playlists are private by default.');
    } catch (error) { showToast(error.message || 'Google sign-in failed.'); }
  }

  function youtubeTokenFromResponse(response, previous = null) {
    return {
      accessToken: response.access_token || previous?.accessToken || '',
      refreshToken: response.refresh_token || previous?.refreshToken || '',
      expiresAt: Date.now() + Number(response.expires_in || 3600) * 1000,
      scopes: response.scope || previous?.scopes || '',
    };
  }

  async function saveYouTubeSession() {
    if (!state.youtubeToken) {
      try { await deleteVaultRecord(VAULT_RECORDS, YOUTUBE_SESSION_RECORD); } catch { /* No session to clear. */ }
      return true;
    }
    try {
      await writeVaultRecord(VAULT_RECORDS, YOUTUBE_SESSION_RECORD, await encryptPayload(state.youtubeToken));
      return true;
    } catch {
      showToast('YouTube Music is connected for this visit, but encrypted sign-in storage is unavailable.');
      return false;
    }
  }

  async function restoreYouTubeSession() {
    try {
      const encrypted = await readVaultRecord(VAULT_RECORDS, YOUTUBE_SESSION_RECORD);
      if (encrypted) state.youtubeToken = await decryptPayload(encrypted);
      if (state.youtubeToken?.refreshToken) {
        state.youtubeAuthorized = true;
        if (state.youtubeToken.expiresAt <= Date.now() + 60_000) await getYouTubeAccessToken();
      } else state.youtubeToken = null;
    } catch { state.youtubeToken = null; }
    updateConnectButtons();
  }

  async function connectYouTubeMusic() {
    if (!state.config?.youtubeConfigured) { showToast('YouTube Music sign-in is not set up for this app yet. Contact its operator.'); return; }
    const button = $('#youtube-connect');
    button.classList.add('is-loading');
    try {
      const { verifier, challenge } = await createPkcePair();
      const oauthState = base64Url(crypto.getRandomValues(new Uint8Array(24)));
      await saveYouTubeSession();
      sessionStorage.setItem(YOUTUBE_OAUTH_PENDING_KEY, JSON.stringify(await encryptPayload({ oauthState, verifier })));
      const authorize = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      authorize.search = new URLSearchParams({
        client_id: state.config.youtubeClientId, redirect_uri: state.config.youtubeRedirectUri,
        response_type: 'code', scope: 'https://www.googleapis.com/auth/youtube',
        access_type: 'offline', include_granted_scopes: 'true', prompt: 'consent',
        code_challenge_method: 'S256', code_challenge: challenge, state: oauthState,
      }).toString();
      location.assign(authorize.href);
    } catch (error) {
      button.classList.remove('is-loading');
      showToast(error.message || 'YouTube Music authorization failed.');
    }
  }

  async function disconnectYouTubeMusic() {
    const token = state.youtubeToken;
    state.youtubeAuthorized = false;
    state.youtubeToken = null;
    sessionStorage.removeItem(YOUTUBE_OAUTH_PENDING_KEY);
    try { await deleteVaultRecord(VAULT_RECORDS, YOUTUBE_SESSION_RECORD); } catch { /* Clear in-memory authorization regardless. */ }
    updateConnectButtons();
    if (token?.refreshToken) {
      try {
        await fetch('/api/youtube/revoke', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: token.refreshToken }), cache: 'no-store' });
        showToast('Logged out of YouTube Music and revoked this app’s Google access.');
      } catch { showToast('Logged out on this device. Google access can also be revoked in your Google Account settings.'); }
    } else showToast('Logged out of YouTube Music on this device.');
  }

  async function getYouTubeAccessToken() {
    if (!state.youtubeToken) throw new Error('Connect YouTube Music to continue.');
    if (state.youtubeToken.expiresAt > Date.now() + 60_000) return state.youtubeToken.accessToken;
    if (!state.youtubeToken.refreshToken) throw new Error('Your Google session expired. Connect YouTube Music again.');
    const response = await fetch('/api/youtube/refresh', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: state.youtubeToken.refreshToken }), cache: 'no-store',
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Your Google session expired. Connect again.');
    state.youtubeToken = youtubeTokenFromResponse(result, state.youtubeToken);
    await saveYouTubeSession();
    return state.youtubeToken.accessToken;
  }

  async function youtubeFetch(url, options = {}, retry = true) {
    const token = await getYouTubeAccessToken();
    const response = await fetch(url, { ...options, headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` }, cache: 'no-store' });
    if (response.status === 429 && retry) {
      const seconds = Math.min(Number(response.headers.get('Retry-After') || 2), 10);
      await sleep(seconds * 1000);
      return youtubeFetch(url, options, false);
    }
    if (response.status === 401 && retry && state.youtubeToken?.refreshToken) {
      state.youtubeToken.expiresAt = 0;
      await getYouTubeAccessToken();
      return youtubeFetch(url, options, false);
    }
    if (!response.ok) throw new Error(await responseMessage(response, 'YouTube Music request failed.'));
    return response;
  }

  async function responseMessage(response, fallback) {
    let payload = null;
    try { payload = await response.json(); } catch { /* empty response */ }
    const message = payload?.error?.message || payload?.error_description || payload?.errors?.[0]?.detail || payload?.errors?.[0]?.title;
    if (fallback.startsWith('YouTube') && payload?.error?.errors?.some((item) => ['quotaExceeded', 'dailyLimitExceeded'].includes(item.reason))) return 'YouTube’s daily search quota has been reached for this app. Try again after the quota resets or use an app with more approved quota.';
    if (response.status === 403 && fallback.startsWith('Spotify')) return 'Spotify only allows track reads for playlists you own or collaborate on. Choose one of those playlists and try again.';
    if (response.status === 401) return 'This account session expired. Reconnect the music service and try again.';
    if (response.status === 429) return 'The music service is rate limiting requests. Wait a moment and try again.';
    return message ? `${fallback} ${message}` : `${fallback} (${response.status})`;
  }

  async function matchPlaylist() {
    if (!state.sourceTracks.length || !state.youtubeAuthorized) return;
    transferInProgress = true;
    const button = $('#match-button');
    button.classList.add('is-loading');
    $('#match-button-label').textContent = 'Matching tracks';
    $('#match-progress-wrap').hidden = false;
    $('#tracks-empty').hidden = true;
    $('#tracks-wrap').hidden = true;
    $('#create-playlist-row').hidden = true;
    $('#success-panel').hidden = true;
    $('#progress-fill').style.width = '0%';
    const output = new Array(state.sourceTracks.length);
    let complete = 0;
    $('#progress-label').textContent = 'Searching YouTube Music catalog';
    $('#progress-count').textContent = `0 / ${state.sourceTracks.length}`;
    $('#match-status').textContent = 'Searching YouTube Music for possible video matches. Review each result before moving it.';
    try {
      await mapConcurrent(state.sourceTracks, 3, async (track, index) => {
        const candidates = await searchYouTubeSong(track);
        output[index] = scoreCandidates(track, candidates);
        complete += 1;
        const percent = Math.round((complete / state.sourceTracks.length) * 100);
        $('#progress-count').textContent = `${complete} / ${state.sourceTracks.length}`;
        $('#progress-fill').style.width = `${percent}%`;
        $('#match-status').textContent = complete === state.sourceTracks.length ? 'Matches are ready to review.' : `Matching ${complete} of ${state.sourceTracks.length} tracks…`;
      });
      state.matches = output;
      renderMatches();
      saveSnapshot('YouTube Music matches reviewed');
      showToast(`${state.matches.filter((match) => match.chosenYouTubeId).length} YouTube Music matches ready to review`);
    } catch (error) {
      $('#match-status').textContent = error.message || 'YouTube Music matching stopped.';
      $('#tracks-empty').hidden = false;
      $('#tracks-empty').innerHTML = '<span class="empty-wave">∿</span><p>Matching stopped. Reconnect YouTube Music and try again.</p>';
      showToast(error.message || 'YouTube Music matching failed.');
    } finally {
      transferInProgress = false;
      button.classList.remove('is-loading');
      $('#match-button-label').textContent = 'Refresh matches';
      updateConnectButtons();
    }
  }

  async function searchYouTubeSong(track) {
    const term = [track.title, track.artist].filter(Boolean).join(' ');
    const url = new URL(`${YOUTUBE_API}/search`);
    url.search = new URLSearchParams({ part: 'snippet', type: 'video', videoCategoryId: '10', maxResults: '10', q: term }).toString();
    const response = await youtubeFetch(url.href);
    const payload = await response.json();
    return (payload.items || []).map((video) => ({
      id: video.id?.videoId, title: video.snippet?.title || '', artist: video.snippet?.channelTitle || '',
      album: '', url: `https://music.youtube.com/watch?v=${encodeURIComponent(video.id?.videoId || '')}`,
    })).filter((video) => video.id && video.title);
  }

  function normalizeForMatch(value) {
    return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/\b(feat|featuring|ft)\.?\b/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
  }

  function similarity(left, right) {
    const a = normalizeForMatch(left), b = normalizeForMatch(right);
    if (!a && !b) return 1;
    if (!a || !b) return 0;
    if (a === b) return 1;
    const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i += 1) {
      let diagonal = previous[0];
      previous[0] = i;
      for (let j = 1; j <= b.length; j += 1) {
        const old = previous[j];
        previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
        diagonal = old;
      }
    }
    return Math.max(0, 1 - previous[b.length] / Math.max(a.length, b.length));
  }

  function scoreCandidates(track, candidates) {
    const scored = candidates.map((candidate) => {
      const titleScore = similarity(track.title, candidate.title);
      const sourceArtists = String(track.artist || '').split(/,\s*/);
      const artistScore = Math.max(0, ...sourceArtists.map((artist) => similarity(artist, candidate.artist)));
      const albumScore = track.album && candidate.album ? similarity(track.album, candidate.album) : 0;
      const score = titleScore * .68 + artistScore * .27 + albumScore * .05;
      return { ...candidate, score };
    }).sort((a, b) => b.score - a.score);
    const best = scored[0];
    return {
      spotifyTrack: { ...track }, candidates: scored,
      chosenYouTubeId: best && best.score >= .68 ? best.id : '',
      score: best?.score || 0,
      manuallySkipped: false,
    };
  }

  async function mapConcurrent(items, concurrency, callback) {
    let cursor = 0;
    let failed = null;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (cursor < items.length && !failed) {
        const index = cursor++;
        try { await callback(items[index], index); await sleep(100); }
        catch (error) { failed = error; }
      }
    });
    await Promise.all(workers);
    if (failed) throw failed;
  }

  function renderMatches() {
    const list = $('#tracks-list');
    list.innerHTML = state.matches.map((match, index) => {
      const track = match.spotifyTrack;
      const spotifyHref = safeSpotifyUrl(track.spotifyUrl);
      const candidates = match.candidates;
      const hasChosen = Boolean(match.chosenYouTubeId);
      const chosen = candidates.find((candidate) => candidate.id === match.chosenYouTubeId);
      let statusText = 'NO MATCH', statusClass = '';
      if (hasChosen && match.score >= .86) { statusText = 'MATCHED'; statusClass = 'is-found'; }
      else if (hasChosen) { statusText = 'REVIEW'; statusClass = 'is-review'; }
      else if (match.manuallySkipped) { statusText = 'SKIPPED'; statusClass = 'is-skipped'; }
      const options = `<option value="">${candidates.length ? 'Skip this track' : 'No catalog result'}</option>` + candidates.map((candidate) => `<option value="${escapeHtml(candidate.id)}" ${candidate.id === match.chosenYouTubeId ? 'selected' : ''}>${escapeHtml(candidate.title)} · ${escapeHtml(candidate.artist)}${candidate.album ? ` — ${escapeHtml(candidate.album)}` : ''}</option>`).join('');
      return `<li class="track-row" data-track-index="${index}" style="animation-delay:${Math.min(index * 18, 220)}ms">
        <div class="track-source"><span class="source-mark" aria-hidden="true">♫</span><div><a href="${escapeHtml(spotifyHref || '#')}" target="_blank" rel="noreferrer" title="Open this track on Spotify"><strong>${escapeHtml(track.title)}</strong></a><small>${escapeHtml(track.artist || 'Artist not listed')}${track.album ? ` · ${escapeHtml(track.album)}` : ''}</small></div></div>
        <span class="row-arrow" aria-hidden="true">→</span>
        <div class="youtube-candidate"><span class="candidate-icon" aria-hidden="true">♪</span><div><select class="candidate-select" data-index="${index}" aria-label="Choose YouTube Music match for ${escapeHtml(track.title)}">${options}</select><small class="candidate-subtitle">${chosen ? `${escapeHtml(chosen.artist)}${chosen.album ? ` · ${escapeHtml(chosen.album)}` : ''}` : 'Choose a result or skip'}</small></div></div>
        <span class="row-status ${statusClass}" data-status-index="${index}">${statusText}</span>
      </li>`;
    }).join('');
    $('#tracks-empty').hidden = state.matches.length > 0;
    $('#tracks-wrap').hidden = state.matches.length === 0;
    $('#match-progress-wrap').hidden = true;
    $('#create-playlist-row').hidden = state.matches.length === 0;
    $('#match-status').textContent = 'Review low-confidence matches and skip anything you do not want to move.';
    updateMatchSummary();
  }

  function updateMatchSummary() {
    const total = state.matches.length;
    const found = state.matches.filter((match) => match.chosenYouTubeId).length;
    $('#matched-track-count').textContent = found.toLocaleString();
    $('#unmatched-track-count').textContent = (total - found).toLocaleString();
    const button = $('#create-playlist');
    button.disabled = found === 0 || transferInProgress || !state.youtubeAuthorized;
    const label = found ? `Create in YouTube Music · ${found}` : 'Create in YouTube Music';
    $('#create-button-label').textContent = label;
  }

  function updateOneMatch(index, videoId) {
    const match = state.matches[index];
    if (!match) return;
    match.chosenYouTubeId = videoId;
    match.manuallySkipped = !videoId;
    const chosen = match.candidates.find((candidate) => candidate.id === videoId);
    match.score = chosen?.score || match.score || 0;
    const row = $(`.track-row[data-track-index="${index}"]`);
    const subtitle = $('.candidate-subtitle', row);
    subtitle.textContent = chosen ? `${chosen.artist}${chosen.album ? ` · ${chosen.album}` : ''}` : 'Choose a result or skip';
    const status = $(`[data-status-index="${index}"]`);
    status.className = 'row-status';
    if (chosen && match.score >= .86) { status.textContent = 'MATCHED'; status.classList.add('is-found'); }
    else if (chosen) { status.textContent = 'REVIEW'; status.classList.add('is-review'); }
    else status.textContent = match.candidates.length ? 'SKIPPED' : 'NO MATCH';
    updateMatchSummary();
    saveSnapshot('Match selection updated');
  }

  function openCreateConfirm() {
    const count = state.matches.filter((match) => match.chosenYouTubeId).length;
    if (!count || !state.youtubeAuthorized) return;
    const skipped = state.matches.length - count;
    $('#confirm-title').textContent = `Create “${cleanText($('#destination-name').value) || state.selectedPlaylist?.name || 'Spotify playlist'}”?`;
    $('#confirm-copy').textContent = `Songvista will create a new ${$('#public-playlist').checked ? 'public' : 'private'} YouTube Music playlist with ${count} matched ${count === 1 ? 'track' : 'tracks'}${skipped ? ` and skip ${skipped} unmatched ${skipped === 1 ? 'track' : 'tracks'}` : ''}. Your Spotify playlist will not be changed.`;
    confirmAction = createYouTubePlaylist;
    $('#confirm-dialog').showModal();
  }

  async function createYouTubePlaylist() {
    if (!state.youtubeAuthorized || !state.youtubeToken) throw new Error('Reconnect YouTube Music before creating the playlist.');
    const selected = state.matches.filter((match) => match.chosenYouTubeId).map((match) => {
      const candidate = match.candidates.find((item) => item.id === match.chosenYouTubeId);
      return { id: match.chosenYouTubeId, title: candidate?.title || match.spotifyTrack.title };
    });
    if (!selected.length) throw new Error('Choose at least one YouTube Music match.');
    const name = cleanText($('#destination-name').value) || state.selectedPlaylist?.name || 'Spotify playlist';
    transferInProgress = true;
    const button = $('#create-playlist');
    button.classList.add('is-loading');
    button.disabled = true;
    $('#create-button-label').textContent = 'Creating playlist';
    $('#match-progress-wrap').hidden = false;
    $('#progress-label').textContent = 'Creating YouTube Music playlist';
    $('#progress-count').textContent = '0%';
    $('#progress-fill').style.width = '0%';
    let createdPlaylist = null;
    let added = 0;
    try {
      const createUrl = new URL(`${YOUTUBE_API}/playlists`);
      createUrl.search = new URLSearchParams({ part: 'snippet,status' });
      const createResponse = await youtubeFetch(createUrl.href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          snippet: { title: name, description: `Moved from Spotify with Songvista · ${new Date().toLocaleDateString()}` },
          status: { privacyStatus: $('#public-playlist').checked ? 'public' : 'private' },
        }),
      });
      const created = await createResponse.json();
      const playlist = created;
      if (!playlist?.id) throw new Error('YouTube Music created a playlist but returned no playlist ID.');
      createdPlaylist = playlist;
      for (const track of selected) {
        const itemUrl = new URL(`${YOUTUBE_API}/playlistItems`);
        itemUrl.search = new URLSearchParams({ part: 'snippet' });
        await youtubeFetch(itemUrl.href, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ snippet: { playlistId: playlist.id, resourceId: { kind: 'youtube#video', videoId: track.id } } }),
        });
        added += 1;
        const percent = Math.round((added / selected.length) * 100);
        $('#progress-label').textContent = 'Adding matched tracks';
        $('#progress-count').textContent = `${added} / ${selected.length}`;
        $('#progress-fill').style.width = `${percent}%`;
      }
      const url = `https://music.youtube.com/playlist?list=${encodeURIComponent(playlist.id)}`;
      $('#success-title').textContent = 'Your playlist made it.';
      $('#success-copy').textContent = `${added} tracks added to “${name}”.${selected.length < state.sourceTracks.length ? ` ${state.sourceTracks.length - selected.length} unmatched tracks were left behind.` : ''}`;
      $('#success-link').href = url;
      $('#success-panel').hidden = false;
      $('#create-playlist-row').hidden = true;
      $('#match-progress-wrap').hidden = true;
      $('#match-status').textContent = `Created in YouTube Music · ${added} tracks added.`;
      saveSnapshot('Transfer completed');
      $('#success-panel').scrollIntoView({ behavior: 'smooth', block: 'center' });
      showToast('Playlist created in YouTube Music.');
    } catch (error) {
      $('#match-status').textContent = error.message || 'Playlist creation failed.';
      if (createdPlaylist) {
        const partialUrl = `https://music.youtube.com/playlist?list=${encodeURIComponent(createdPlaylist.id)}`;
        $('#success-title').textContent = added ? 'Your playlist was partly moved.' : 'The playlist was created.';
        $('#success-copy').textContent = added ? `${added} of ${selected.length} matched tracks were added before YouTube Music stopped the transfer.` : 'YouTube Music created the playlist, but could not add the matched tracks.';
        $('#success-link').href = partialUrl;
        $('#success-panel').hidden = false;
        $('#create-playlist-row').hidden = true;
      }
      showToast(error.message || 'Could not create the YouTube Music playlist.');
    } finally {
      transferInProgress = false;
      button.classList.remove('is-loading');
      updateMatchSummary();
      updateConnectButtons();
    }
  }

  function renderHistory() {
    $('#history-count').textContent = state.snapshots.length > 99 ? '99+' : String(state.snapshots.length);
    const list = $('#snapshot-list');
    list.innerHTML = state.snapshots.map((snapshot) => `<article class="snapshot-item" data-snapshot-id="${escapeHtml(snapshot.id)}"><span class="snapshot-icon">♫</span><div><strong>${escapeHtml(snapshot.name || 'Spotify playlist')}</strong><p>${formatDate(snapshot.createdAt)} · ${(snapshot.tracks || []).length} tracks · ${escapeHtml(snapshot.reason || 'Checkpoint')}</p></div><button data-action="restore" type="button">Restore ↗</button></article>`).join('');
    $('#snapshot-empty').hidden = state.snapshots.length > 0;
    $('#clear-snapshots').disabled = state.snapshots.length === 0;
  }

  function formatDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? 'Saved locally' : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  }

  function restoreSnapshot(id) {
    const snapshot = state.snapshots.find((item) => item.id === id);
    if (!snapshot) return;
    state.selectedPlaylist = { id: snapshot.playlistId, name: snapshot.name, external_urls: { spotify: snapshot.spotifyUrl } };
    state.sourceTracks = snapshot.tracks.map((track) => ({ ...track }));
    state.matches = snapshot.matches.map((match) => {
      const candidates = (match.candidates || []).filter((candidate) => safeYouTubeUrl(candidate.url));
      const chosenYouTubeId = candidates.some((candidate) => candidate.id === (match.chosenYouTubeId || match.chosenAppleId)) ? (match.chosenYouTubeId || match.chosenAppleId) : '';
      return { ...match, spotifyTrack: { ...match.spotifyTrack }, candidates, chosenYouTubeId };
    });
    $('#spotify-playlist-url').value = snapshot.spotifyUrl || '';
    $('#spotify-playlist-meta').textContent = snapshot.name || 'Restored snapshot';
    $('#spotify-playlist-meta').hidden = false;
    $('#destination-name').value = snapshot.name;
    $('#transfer-workspace').hidden = false;
    $('#transfer-placeholder').hidden = true;
    $('#transfer-playlist-name').textContent = snapshot.name;
    $('#source-playlist-link').href = safeSpotifyUrl(snapshot.spotifyUrl) || '#';
    $('#source-track-count').textContent = snapshot.tracks.length.toLocaleString();
    $('#reset-transfer').hidden = false;
    $('#success-panel').hidden = true;
    if (state.matches.length && state.matches.some((match) => match.candidates.length)) renderMatches();
    else {
      state.matches = [];
      $('#tracks-empty').hidden = false;
      $('#tracks-wrap').hidden = true;
      $('#tracks-empty').innerHTML = '<span class="empty-wave">∿</span><p>Checkpoint restored. Find YouTube Music matches to continue.</p>';
      $('#match-status').textContent = 'Checkpoint restored. Find YouTube Music matches to continue.';
    }
    $('#history-dialog').close();
    updateConnectButtons();
    $('#transfer-workspace').scrollIntoView({ behavior: 'smooth', block: 'center' });
    showToast('Snapshot restored in this browser.');
  }

  function resetTransfer() {
    state.selectedPlaylist = null;
    state.sourceTracks = [];
    state.matches = [];
    $('#spotify-playlist-url').value = '';
    $('#spotify-playlist-meta').hidden = true;
    $('#transfer-workspace').hidden = true;
    $('#transfer-placeholder').hidden = false;
    $('#reset-transfer').hidden = true;
    updateConnectButtons();
  }

  async function confirmCreate() {
    $('#confirm-dialog').close();
    if (!confirmAction) return;
    const action = confirmAction;
    confirmAction = null;
    await action().catch((error) => showToast(error.message || 'Could not create the playlist.'));
  }

  function bindUi() {
    $('#spotify-connect').addEventListener('click', () => state.spotifyToken?.accessToken ? disconnectSpotify() : connectSpotify());
    $('#youtube-connect').addEventListener('click', () => state.youtubeAuthorized ? disconnectYouTubeMusic() : connectYouTubeMusic());
    $('#spotify-link-form').addEventListener('submit', loadSpotifyPlaylistFromLink);
    $('#spotify-playlist-url').addEventListener('input', syncPlaylistLinkButton);
    $('#match-button').addEventListener('click', matchPlaylist);
    $('#create-playlist').addEventListener('click', openCreateConfirm);
    $('#tracks-list').addEventListener('change', (event) => {
      const select = event.target.closest('.candidate-select');
      if (select) updateOneMatch(Number(select.dataset.index), select.value);
    });
    $('#reset-transfer').addEventListener('click', resetTransfer);
    $('#history-open').addEventListener('click', () => $('#history-dialog').showModal());
    $('#history-close').addEventListener('click', () => $('#history-dialog').close());
    $('#snapshot-list').addEventListener('click', (event) => {
      const button = event.target.closest('[data-action="restore"]');
      const item = event.target.closest('[data-snapshot-id]');
      if (button && item) restoreSnapshot(item.dataset.snapshotId);
    });
    $('#clear-snapshots').addEventListener('click', async () => {
      state.snapshots = [];
      await persistSnapshots();
      renderHistory();
      showToast('Local snapshots cleared.');
    });
    $('#confirm-cancel').addEventListener('click', () => { confirmAction = null; $('#confirm-dialog').close(); });
    $('#confirm-go').addEventListener('click', confirmCreate);
    $('#public-playlist').addEventListener('change', updateMatchSummary);
    $('#destination-name').addEventListener('input', () => {
      const button = $('#create-playlist');
      button.title = cleanText($('#destination-name').value) || 'YouTube Music playlist name';
    });
    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault(); deferredInstall = event; $('#install-button').hidden = false;
    });
    $('#install-button').addEventListener('click', async () => {
      if (!deferredInstall) return;
      deferredInstall.prompt();
      await deferredInstall.userChoice;
      deferredInstall = null;
      $('#install-button').hidden = true;
    });
  }

  async function disconnectSpotify() {
    clearTimeout(state.snapshotTimer);
    state.spotifyToken = null;
    state.spotifyUser = null;
    state.snapshots = [];
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(OAUTH_PENDING_KEY);
    sessionStorage.removeItem('songvista.spotify-oauth-state');
    sessionStorage.removeItem('songvista.spotify-pkce-verifier');
    localStorage.removeItem(SNAPSHOT_KEY);
    localStorage.removeItem('songvista.library.v1');
    await snapshotWriteQueue.catch(() => {});
    let vaultCleared = true;
    try {
      await deleteVaultRecord(VAULT_RECORDS, SPOTIFY_SESSION_RECORD);
      await deleteVaultRecord(VAULT_RECORDS, SNAPSHOT_RECORD);
    }
    catch { vaultCleared = false; }
    state.selectedPlaylist = null;
    state.sourceTracks = [];
    state.matches = [];
    $('#spotify-playlist-url').value = '';
    $('#spotify-playlist-meta').hidden = true;
    $('#transfer-workspace').hidden = true;
    $('#transfer-placeholder').hidden = false;
    $('#reset-transfer').hidden = true;
    renderHistory();
    updateConnectButtons();
    showToast(vaultCleared ? 'Logged out of Spotify. Its saved session and local snapshots were cleared.' : 'Signed out here, but some encrypted Spotify data could not be cleared. Close other Songvista tabs and log out again.');
  }

  bootstrap().catch((error) => {
    console.error('Songvista startup error:', error);
    showToast('Songvista could not finish loading. Refresh the page and try again.');
  });
})();
