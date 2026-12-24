'use strict';

const AUTH = 'https://accounts.spotify.com';
const API = 'https://api.spotify.com/v1';
const SCOPES = 'user-read-playback-state user-modify-playback-state playlist-read-private playlist-read-collaborative';
const REDIRECT_URI = location.origin + location.pathname.replace(/index\.html$/, '');
const MAX_TILES = 4;
const POLL_MS = 5000;
const SEARCH_PAGE = 10; // the most Spotify returns per request

const $ = (id) => document.getElementById(id);
const store = {
  get(key) { try { return JSON.parse(localStorage.getItem('rr.' + key)); } catch { return null; } },
  set(key, value) { try { localStorage.setItem('rr.' + key, JSON.stringify(value)); } catch { /* storage blocked */ } },
  del(key) { try { localStorage.removeItem('rr.' + key); } catch { /* storage blocked */ } },
};

class ApiError extends Error {
  constructor(status, reason, retryAfter) {
    super(`Spotify ${status} ${reason || ''}`);
    this.status = status;
    this.reason = reason;
    this.retryAfter = retryAfter;
  }
}
class SignedOut extends Error {}

/* ---------- Sign-in (authorization code with PKCE, so no secret is needed) ---------- */

const base64url = (bytes) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomString = () => base64url(crypto.getRandomValues(new Uint8Array(48)));

async function signIn(clientId) {
  const verifier = randomString();
  const state = randomString();
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  store.set('clientId', clientId);
  store.set('login', { verifier, state });
  location.assign(`${AUTH}/authorize?` + new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    state,
    code_challenge_method: 'S256',
    code_challenge: base64url(new Uint8Array(hash)),
  }));
}

async function tokenRequest(params) {
  const res = await fetch(`${AUTH}/api/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: store.get('clientId'), ...params }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.error);
  const previous = store.get('token');
  const token = {
    access: body.access_token,
    refresh: body.refresh_token || (previous && previous.refresh),
    expires: Date.now() + (body.expires_in - 60) * 1000,
  };
  store.set('token', token);
  return token;
}

/* Returns an error message for the setup screen, or null. */
async function finishSignIn() {
  const query = new URLSearchParams(location.search);
  if (!query.has('code') && !query.has('error')) return null;
  history.replaceState(null, '', REDIRECT_URI);
  const login = store.get('login');
  store.del('login');
  if (query.has('error')) return 'Spotify didn’t connect. Tap Connect to try again.';
  if (!login || login.state !== query.get('state')) return 'That sign-in expired. Tap Connect to try again.';
  try {
    await tokenRequest({
      grant_type: 'authorization_code',
      code: query.get('code'),
      redirect_uri: REDIRECT_URI,
      code_verifier: login.verifier,
    });
    return null;
  } catch {
    return 'Spotify didn’t accept the sign-in. Check the Client ID and Redirect URI, then try again.';
  }
}

/* Refresh tokens can be single-use, so only one refresh may run at a time. */
let refreshing = null;
function accessToken(rejected) {
  const usable = (t) => t && t.expires > Date.now() && t.access !== rejected;
  const token = store.get('token');
  if (!token) return Promise.reject(new SignedOut());
  if (usable(token)) return Promise.resolve(token.access);
  const run = async () => {
    const latest = store.get('token');
    if (usable(latest)) return latest.access;
    if (!latest || !latest.refresh) throw new SignedOut();
    try {
      return (await tokenRequest({ grant_type: 'refresh_token', refresh_token: latest.refresh })).access;
    } catch (err) {
      if (err instanceof ApiError && err.reason === 'invalid_grant') {
        store.del('token');
        throw new SignedOut();
      }
      throw err;
    }
  };
  refreshing ||= (navigator.locks ? navigator.locks.request('rr-refresh', run) : run())
    .finally(() => { refreshing = null; });
  return refreshing;
}

/* ---------- Spotify Web API ---------- */

async function api(method, path, body, rejected) {
  const token = await accessToken(rejected);
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (res.status === 401 && !rejected) return api(method, path, body, token);
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))).error || {};
    throw new ApiError(res.status, err.reason, Number(res.headers.get('Retry-After')) || 0);
  }
  if (method !== 'GET' || res.status === 204) return null;
  return res.json();
}

/* With no active player, wake this phone. Never fall back to a speaker or TV at home. */
async function findPhone() {
  const { devices } = await api('GET', '/me/player/devices');
  const usable = devices.filter((d) => d.id && !d.is_restricted);
  const last = store.get('phone');
  return usable.find((d) => d.id === last) || usable.find((d) => d.type === 'Smartphone') || null;
}

async function command(method, path, body) {
  try {
    await api(method, path, body);
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 404) throw err;
    const phone = await findPhone();
    if (!phone) throw err;
    const url = new URL(API + path);
    url.searchParams.set('device_id', phone.id);
    await api(method, path + url.search, body);
  }
}

/* ---------- Remote ---------- */

let playing = false;
let holdUntil = 0;      // keep our own play/pause state until Spotify catches up
let commandCount = 0;   // lets us drop polls that started before the latest tap
let pollTimer = 0;
let toastTimer = 0;
let pausedUntil = 0;    // rate limit

function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4000);
}

function showError(err) {
  if (err instanceof SignedOut) return show('setup', 'Your Spotify sign-in ended. Tap Connect to sign in again.');
  if (!(err instanceof ApiError)) return toast(navigator.onLine ? 'Couldn’t reach Spotify' : 'No signal');
  if (err.status === 404) return toast('Open Spotify on this phone first');
  if (err.status === 429) {
    pausedUntil = Date.now() + (err.retryAfter || 5) * 1000;
    return toast('Too many taps. Wait a moment');
  }
  if (err.status === 403 && err.reason === 'PREMIUM_REQUIRED') return toast('This needs Spotify Premium');
  if (err.status === 403) return toast('Spotify doesn’t allow that right now');
  return toast('Spotify had a problem. Try again');
}

/* Spotify reports the position every few seconds; we count along in between. */
const clock = { uri: null, ms: 0, at: 0, duration: 0 };
const position = () => Math.min(clock.duration, clock.ms + (playing ? Date.now() - clock.at : 0));

function syncClock(item, progress) {
  // Small differences are only network delay, so ignore them to avoid a jumping bar
  if (item && item.uri === clock.uri && Math.abs(progress - position()) < 1500) return;
  Object.assign(clock, { uri: item && item.uri, ms: progress || 0, at: Date.now(), duration: item ? item.duration_ms : 0 });
}

function formatTime(ms) {
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}

function drawProgress() {
  if ($('remote').hidden || document.visibilityState !== 'visible') return;
  $('progress').hidden = !clock.duration;
  if (!clock.duration) return;
  const now = position();
  const done = now / clock.duration;
  $('bar').style.transform = `scaleX(${done})`;
  $('track').setAttribute('aria-valuenow', Math.round(done * 100));
  $('elapsed').textContent = formatTime(now);
  $('remaining').textContent = '-' + formatTime(clock.duration - Math.floor(now / 1000) * 1000);
}

function setPlaying(value) {
  clock.ms = position();
  clock.at = Date.now();
  playing = value;
  $('iconPlay').toggleAttribute('hidden', value);
  $('iconPause').toggleAttribute('hidden', !value);
  $('play').setAttribute('aria-label', value ? 'Pause' : 'Play');
}

function setCover(img, url) {
  if (url) { if (img.src !== url) img.src = url; img.hidden = false; }
  else { img.removeAttribute('src'); img.hidden = true; }
}

const isAndroid = /Android/.test(navigator.userAgent);
function spotifyLink(url) {
  const { host, pathname } = new URL(url || 'https://open.spotify.com/');
  if (host !== 'open.spotify.com') return spotifyLink();
  return isAndroid
    ? `intent://${host}${pathname}#Intent;scheme=https;package=com.spotify.music;end`
    : `https://${host}${pathname}`;
}

function render(state) {
  if (Date.now() > holdUntil) setPlaying(Boolean(state && state.is_playing));
  const item = state && state.item;
  syncClock(item, state && state.progress_ms);
  drawProgress();
  if (!item) {
    $('title').textContent = state ? 'Playing on Spotify' : 'Nothing playing';
    $('artist').textContent = state ? '' : 'Tap play or a playlist';
    setCover($('cover'), null);
    $('openSpotify').href = spotifyLink();
    return;
  }
  const device = state.device || {};
  if (device.type === 'Smartphone' && device.id) store.set('phone', device.id);
  const images = (item.album || item).images || [];
  const by = item.artists ? item.artists.map((a) => a.name).join(', ') : (item.show && item.show.name) || '';
  // Name the device only when it isn't a phone, so a wrong target is obvious
  const where = device.type && device.type !== 'Smartphone' ? ` · on ${device.name}` : '';
  $('title').textContent = item.name;
  $('artist').textContent = by + where;
  setCover($('cover'), images.length ? (images[1] || images[0]).url : null);
  $('openSpotify').href = spotifyLink(item.external_urls && item.external_urls.spotify);
}

function schedule(ms) {
  clearTimeout(pollTimer);
  if (!$('remote').hidden && document.visibilityState === 'visible') {
    pollTimer = setTimeout(poll, Math.max(ms, pausedUntil - Date.now()));
  }
}

async function poll() {
  const startedAt = commandCount;
  let wait = POLL_MS;
  try {
    const state = await api('GET', '/me/player?additional_types=track,episode');
    if (startedAt === commandCount) {
      render(state);
      if (state && state.is_playing && state.item) {
        wait = Math.min(wait, Math.max(1000, state.item.duration_ms - state.progress_ms + 700));
      }
    }
  } catch (err) {
    if (err instanceof SignedOut) return showError(err);
    if (err instanceof ApiError && err.status === 429) pausedUntil = Date.now() + (err.retryAfter || 5) * 1000;
    if (!navigator.onLine) { $('title').textContent = 'No signal'; $('artist').textContent = 'Buttons work again once you’re back online'; }
  }
  if (startedAt === commandCount) schedule(wait);
}

async function press(button, wantPlaying, method, path, body) {
  if (navigator.vibrate) navigator.vibrate(35);
  button.classList.add('hit');
  setTimeout(() => button.classList.remove('hit'), 250);
  if (Date.now() < pausedUntil) return toast('Wait a moment');

  const mine = ++commandCount;
  const before = playing;
  if (wantPlaying !== null) { setPlaying(wantPlaying); holdUntil = Date.now() + 2500; }
  try {
    await command(method, path, body);
  } catch (err) {
    if (mine === commandCount) { holdUntil = 0; setPlaying(before); }
    // Spotify answers 403 when it is already in the state we asked for
    const alreadyThere = err instanceof ApiError && err.status === 403 && err.reason !== 'PREMIUM_REQUIRED' && wantPlaying !== null && !body;
    if (!alreadyThere) showError(err);
  }
  if (mine === commandCount) schedule(700);
}

function drawTiles() {
  const tiles = store.get('tiles') || [];
  $('tiles').dataset.count = tiles.length;
  $('tiles').hidden = tiles.length === 0;
  $('remote').classList.toggle('no-tiles', tiles.length === 0);
  $('tiles').replaceChildren(...tiles.map((tile) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tile';
    const name = document.createElement('span');
    name.textContent = tile.name;
    button.append(name);
    button.addEventListener('click', () => press(button, true, 'PUT', '/me/player/play', { context_uri: tile.uri }));
    return button;
  }));
}

function coverImage(url) {
  const img = document.createElement('img');
  img.alt = '';
  img.src = url;
  img.addEventListener('error', () => img.remove());
  return img;
}

/* ---------- Search ---------- */

let searchTimer = 0;
let searchCount = 0;   // only the newest search may draw results
let searchOffset = 0;
let emptyPages = 0;    // stop after a few pages with nothing new
const shown = new Set();

// Loads the next page when the end of the list is almost on screen
const listEnd = new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting)) {
    listEnd.disconnect();
    runSearch(searchOffset);
  }
}, { rootMargin: '0px 0px 100px 0px' });

function openSearch() {
  history.pushState({ search: true }, '');   // so Android's back button closes search
  show('search');
  $('query').value = '';
  runSearch(0);
  $('query').focus();
}

const plain = (text) => text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

const PLURAL = { track: 'tracks', artist: 'artists', album: 'albums', playlist: 'playlists' };
const MAX_RECENT = 8;

async function runSearch(offset) {
  clearTimeout(searchTimer);
  const mine = ++searchCount;
  const query = $('query').value.trim();
  const status = $('searchStatus');
  listEnd.disconnect();
  $('retryMore').hidden = true;
  if (offset === 0) {
    emptyPages = 0;
    shown.clear();
    $('moreResults').hidden = true;
    $('results').replaceChildren();
  }
  try {
    if (query.length < 2) return await showSuggestions(mine);
    if (offset === 0) status.textContent = 'Searching…';
    const params = { q: query, type: Object.keys(PLURAL).join(','), limit: SEARCH_PAGE, offset };
    if (offset === 0) params.best_match = true;
    const [found, own] = await Promise.all([
      api('GET', '/search?' + new URLSearchParams(params)),
      offset === 0 ? myPlaylists().catch(() => []) : [],   // search still works without them
    ]);
    if (mine !== searchCount) return;
    const pages = Object.values(PLURAL).map((key) => found[key]).filter(Boolean);
    const added = addResults(ranked(query, found, own));
    emptyPages = added ? 0 : emptyPages + 1;
    searchOffset = offset + SEARCH_PAGE;
    const more = pages.some((p) => p.next) && searchOffset + SEARCH_PAGE <= 1000 && emptyPages < 3;
    $('moreResults').hidden = !more;
    if (more) listEnd.observe($('moreResults'));
    status.textContent = shown.size || more ? '' : 'Nothing found. Check the spelling.';
  } catch (err) {
    if (mine !== searchCount) return;
    if (err instanceof SignedOut) return showError(err);
    if (offset > 0) {
      $('moreResults').hidden = true;
      $('retryMore').hidden = false;
      return;
    }
    status.textContent = !navigator.onLine ? 'No signal. Try again when you’re back online.'
      : err.status === 429 ? 'Too many searches. Wait a moment, then try again.'
      : 'Search didn’t work. Press search on the keyboard to try again.';
  }
}

/* Before anything is typed: what you picked last time, then your playlists. */
async function showSuggestions(mine) {
  const section = (title, results) => {
    const fresh = results.filter((entry) => !shown.has(entry.uri));
    if (!fresh.length) return;
    const heading = document.createElement('h2');
    heading.textContent = title;
    $('results').append(heading);
    addResults(fresh);
  };
  $('searchStatus').textContent = 'Type only while parked.';
  section('Recent searches', store.get('recent') || []);
  const own = await myPlaylists().catch((err) => { if (err instanceof SignedOut) throw err; return []; });
  if (mine === searchCount) section('Your playlists', own.map(describe));
}

/* One mixed list. Spotify ranks within each type, so merge the types here:
   close name matches first, then songs, with artists, albums and playlists in between. */
function ranked(query, found, own) {
  const wanted = plain(query);
  const words = wanted.split(/\s+/);
  const closeness = (name) => (name === wanted ? 8 : name.startsWith(wanted) ? 2 : 0);
  const spread = { track: [0, 1], artist: [1, 4], album: [3, 3], playlist: [4, 3] };   // first place, then gap
  const merged = Object.entries(PLURAL).flatMap(([type, key]) =>
    ((found[key] && found[key].items) || [])
      .filter((item) => item && item.is_playable !== false)   // null means Spotify withholds it
      .map((item, i) => ({ item, place: spread[type][0] + i * spread[type][1] - closeness(plain(item.name || '')) })));
  merged.sort((a, b) => a.place - b.place);

  const mineMatching = own.filter((p) => words.every((w) => plain(p.name || '').includes(w)));
  const exact = mineMatching.filter((p) => plain(p.name) === wanted);
  const partial = mineMatching.filter((p) => !exact.includes(p));
  const best = ((found.best_match && found.best_match.items) || []).filter((item) => item && PLURAL[item.type]);
  return [...exact, ...best, ...partial.slice(0, 3), ...merged.map((m) => m.item), ...partial.slice(3)].map(describe);
}

/* Turns any Spotify item into what a row needs. */
function describe(item) {
  const by = (item.artists || []).map((a) => a.name).join(', ');
  const album = item.album || {};
  const owner = item.owner && item.owner.display_name;
  const images = item.images || album.images || [];
  const result = {
    uri: item.uri,
    title: item.name || 'Untitled',
    detail: '',
    image: images.length ? (images[1] || images[0]).url : null,
    body: { context_uri: item.uri },
  };
  if (item.type === 'track') {
    result.detail = `${item.explicit ? 'Explicit · ' : ''}Song · ${by}`;
    // Start inside the album, so music carries on after the song
    result.body = album.uri ? { context_uri: album.uri, offset: { uri: item.uri } } : { uris: [item.uri] };
  } else if (item.type === 'artist') result.detail = 'Artist';
  else if (item.type === 'album') result.detail = `Album · ${by}`;
  else result.detail = owner ? `Playlist · ${owner}` : 'Playlist';
  return result;
}

/* Adds rows for results not listed yet and returns how many were new. */
function addResults(results) {
  const fresh = results.filter((entry) => !shown.has(entry.uri) && shown.add(entry.uri));
  $('results').append(...fresh.map(resultRow));
  return fresh.length;
}

function resultRow(result) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'result';
  if (result.image) row.append(coverImage(result.image));
  const text = document.createElement('span');
  const name = document.createElement('b');
  name.textContent = result.title;
  const detail = document.createElement('small');
  detail.textContent = result.detail;
  text.append(name, detail);
  row.append(text);
  row.addEventListener('click', () => {
    const older = (store.get('recent') || []).filter((entry) => entry.uri !== result.uri);
    store.set('recent', [result, ...older].slice(0, MAX_RECENT));
    closeSearch();
    press(row, true, 'PUT', '/me/player/play', result.body);
  });
  return row;
}

function closeSearch() {
  if ($('search').hidden) return;
  clearTimeout(searchTimer);
  listEnd.disconnect();
  searchCount++;
  $('query').blur();
  show('remote');
  if (history.state && history.state.search) history.back();
}

/* ---------- Playlist picker ---------- */

async function fetchPlaylists() {
  const playlists = [];
  for (let offset = 0; offset < 500; offset += 50) {
    const page = await api('GET', `/me/playlists?limit=50&offset=${offset}`);
    playlists.push(...page.items.filter(Boolean));
    if (!page.next) break;
  }
  return (playlistCache = playlists);
}

let playlistCache = null;   // Edit always loads a fresh list
const myPlaylists = async () => playlistCache || fetchPlaylists();

async function openPicker() {
  show('picker');
  const list = $('playlistList');
  const status = $('pickerStatus');
  list.replaceChildren();
  status.hidden = false;
  status.textContent = 'Loading your playlists…';
  try {
    const playlists = await fetchPlaylists();
    const chosen = new Set((store.get('tiles') || []).map((t) => t.uri));
    list.replaceChildren(...playlists.map((p) => {
      const image = p.images && p.images.length ? p.images[p.images.length - 1].url : null;
      const row = document.createElement('label');
      row.className = 'pick';
      if (image) row.append(coverImage(image));
      const name = document.createElement('span');
      name.textContent = p.name || 'Untitled playlist';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = chosen.has(p.uri);
      box.tile = { uri: p.uri, name: name.textContent };
      row.append(name, box);
      return row;
    }));
    status.hidden = playlists.length > 0;
    status.textContent = 'No playlists found. Save one in Spotify, then come back.';
    limitPicks();
  } catch (err) {
    if (err instanceof SignedOut) return showError(err);
    status.textContent = err instanceof ApiError && err.status === 403
      ? 'Spotify refused. Check that your account is listed under User Management in the developer dashboard.'
      : 'Couldn’t load your playlists. Check your connection, then tap Done and Edit to try again.';
  }
}

function limitPicks() {
  const boxes = [...$('playlistList').querySelectorAll('input')];
  const full = boxes.filter((b) => b.checked).length >= MAX_TILES;
  boxes.forEach((b) => { b.disabled = full && !b.checked; });
}

function savePicks() {
  const boxes = [...$('playlistList').querySelectorAll('input')];
  // An empty list means loading failed, so keep the saved tiles
  if (boxes.length) store.set('tiles', boxes.filter((b) => b.checked).map((b) => b.tile));
  show('remote');
}

/* ---------- Screens ---------- */

let wakeLock = null;
async function keepAwake() {
  if (!('wakeLock' in navigator) || $('remote').hidden || document.visibilityState !== 'visible') return;
  if (wakeLock && !wakeLock.released) return;
  try { wakeLock = await navigator.wakeLock.request('screen'); } catch { /* battery saver */ }
}

function show(screen, message) {
  for (const id of ['setup', 'picker', 'search', 'remote']) $(id).hidden = id !== screen;
  clearTimeout(pollTimer);
  if (screen === 'setup') {
    $('redirectUri').textContent = REDIRECT_URI;
    $('clientId').value = store.get('clientId') || '';
    $('setupError').textContent = message || '';
    $('setupError').hidden = !message;
  }
  if (screen === 'remote') {
    drawTiles();
    poll();
    keepAwake();
  } else if (wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
  scrollTo(0, 0);
}

$('play').addEventListener('click', () =>
  press($('play'), !playing, 'PUT', playing ? '/me/player/pause' : '/me/player/play'));
$('next').addEventListener('click', () => press($('next'), null, 'POST', '/me/player/next'));
$('prev').addEventListener('click', () => press($('prev'), null, 'POST', '/me/player/previous'));
$('edit').addEventListener('click', openPicker);
$('openSearch').addEventListener('click', openSearch);
$('closeSearch').addEventListener('click', closeSearch);
$('retryMore').addEventListener('click', () => {
  $('moreResults').hidden = false;
  runSearch(searchOffset);
});
$('query').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => runSearch(0), 450);
});
$('query').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  $('query').blur();   // hide the keyboard so results are visible
  runSearch(0);
});
addEventListener('popstate', closeSearch);
$('savePicks').addEventListener('click', savePicks);
$('playlistList').addEventListener('change', limitPicks);
$('disconnect').addEventListener('click', () => {
  ['token', 'tiles', 'phone', 'login', 'recent'].forEach((key) => store.del(key));
  playlistCache = null;
  show('setup');
});
$('connect').addEventListener('click', () => {
  const id = $('clientId').value.trim();
  if (!/^[0-9a-f]{32}$/i.test(id)) return show('setup', 'That doesn’t look like a Client ID. It’s 32 letters and numbers.');
  signIn(id);
});
$('copyUri').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(REDIRECT_URI); $('copyUri').textContent = 'Copied'; }
  catch { getSelection().selectAllChildren($('redirectUri')); }
});
$('cover').addEventListener('error', () => { $('cover').hidden = true; });
document.addEventListener('visibilitychange', () => { schedule(0); keepAwake(); });
addEventListener('online', () => schedule(0));
setInterval(drawProgress, 500);

(async function start() {
  store.del('kind');   // left over from an earlier version
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  $('openSpotify').href = spotifyLink();
  const error = await finishSignIn();
  if (!store.get('token')) return show('setup', error);
  if (store.get('tiles') === null) return openPicker();
  show('remote');
})();
