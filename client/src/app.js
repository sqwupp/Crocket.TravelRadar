import L from 'leaflet';
import 'leaflet.markercluster';
import 'leaflet/dist/leaflet.css';
import 'leaflet.markercluster/dist/MarkerCluster.css';
import 'leaflet.markercluster/dist/MarkerCluster.Default.css';
import { api, getToken, setToken, fmt, mpsToKmh } from './lib.js';

const root = document.querySelector('#root');
const pageContent = document.querySelector('.page-content');
const homeContent = pageContent.innerHTML;
const DEFAULT_PREFS = { refreshSeconds: 90, speedUnit: 'kmh', altitudeUnit: 'ft', theme: 'dark' };
const state = {
  user: null,
  route: '/',
  map: null,
  markers: null,
  poll: null,
  aircraft: [],
  liveAircraft: [],
  selected: null,
  selectedExtra: null,
  query: '',
  history: [],
  historyIndex: 0,
  historyMode: false,
  historyPlaying: false,
  historyTimer: null,
  markerTimer: null,
  replayTimer: null,
  replayPositions: [],
  replayTime: 0,
  replaySpeed: 1,
  extraMaps: new Set(),
  prefs: readPrefs(),
  authMode: 'login',
  airportTab: 'departure',
  airportCode: '',
  profile: { display_name: '', username: '', avatar_url: '' },
};

function readPrefs() {
  try {
    return {
      ...DEFAULT_PREFS,
      ...JSON.parse(localStorage.getItem('skytrace-preferences') || '{}'),
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function esc(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char],
  );
}

function updateShell() {
  const path = location.pathname;
  const displayName =
    state.user?.user_metadata?.username || state.user?.email?.split('@')[0] || 'Guest mode';
  const signedIn = Boolean(state.user);
  document.querySelector('[data-shell-avatar]').textContent =
    state.user?.email?.[0]?.toUpperCase() || 'G';
  document.querySelector('[data-shell-name]').textContent = displayName;
  document.querySelector('[data-shell-status]').textContent = signedIn ? 'Signed in' : 'Guest';
  document.querySelector('[data-shell-sign-out]').hidden = !signedIn;
  document.querySelector('[data-shell-user-sign-in]').hidden = signedIn;
  document.querySelector('[data-shell-sign-in]').hidden = signedIn;
  document.querySelectorAll('[data-nav]').forEach((link) => {
    const active =
      path === link.getAttribute('href') ||
      (link.getAttribute('href') === '/radar' && path === '/timeline');
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}

function title(eyebrow, heading, description = '', action = '') {
  return `<div class="page-title"><div><div class="eyebrow">${esc(eyebrow)}</div><h1>${esc(heading)}</h1>${description ? `<p>${esc(description)}</p>` : ''}</div>${action}</div>`;
}

function notice(message, kind = '') {
  return message ? `<div class="notice ${kind}">${esc(message)}</div>` : '';
}

function pageAuth() {
  const register = state.authMode === 'register';
  return `<div class="auth-wrap"><div class="auth-card"><div class="auth-logo"><div class="brand-mark">✈</div><b>CROCKET.TRAVEL</b></div><div class="eyebrow">PERSONAL FLIGHT INTELLIGENCE</div><h1>${register ? 'Create account' : 'Welcome back'}</h1><p>${register ? 'Создайте аккаунт, чтобы сохранять самолёты и рейсы.' : 'Войдите в аккаунт CROCKET.TRAVEL.'}</p>
    <form data-form="auth">${register ? '<label>Username<input name="name" required placeholder="Your name"></label>' : ''}<label>Email<input name="email" required type="email" placeholder="name@example.com"></label><label>Password<input name="password" required minlength="8" type="password" placeholder="At least 8 characters"></label><button class="btn primary full" id="auth-submit">${register ? 'Create account' : 'Sign in'}</button></form><div id="auth-message"></div>
    <div class="auth-links"><button data-action="toggle-auth">${register ? 'Already have an account? Sign in' : 'Create an account'}</button></div></div></div>`;
}

function pageRadar() {
  return `<div class="radar-page"><div class="radar-topline"><div class="hero-search"><span>⌕</span><input id="radar-search" value="${esc(state.query)}" placeholder="Search for flight, airport or airline…"><kbd>/</kbd></div><button class="profile-shortcut"><a href="${getToken() ? '/profile' : '/auth'}" data-link>◉</a></button></div>
    <div class="radar-main-grid"><section class="map-panel"><div class="map-canvas" id="radar-map"><div class="map-loading"><span class="loader"></span>Connecting to aviation network…</div><div class="map-live-badge" id="map-live-badge"><i></i>Live · loading</div><div class="map-error" id="radar-error" hidden></div></div><div class="map-foot"><span>Map data © OpenStreetMap contributors</span><span id="map-source">Aircraft data © OpenSky Network</span></div></section><aside class="flight-focus" id="flight-focus"><div class="focus-empty"><h2>Select an aircraft</h2><p>Choose an aircraft on the map to see its photo, model and live flight data.</p></div></aside></div>
    <section class="live-flights"><div class="live-flights-head"><b id="live-heading">Live Flights</b><button data-action="refresh-radar">↻ Refresh</button></div><div class="live-flight-row" id="live-flight-row"><div class="live-empty">Loading live aircraft…</div></div></section>
    <section class="radar-timeline"><div class="radar-timeline-head"><div class="radar-timeline-title"><span class="eyebrow">GLOBAL HISTORY · LAST 24 HOURS</span><b>Timeline всех самолётов</b><small id="timeline-summary">Загрузка снимков…</small></div><div class="radar-timeline-actions"><button class="timeline-mode-btn ${state.historyMode ? '' : 'active'}" data-action="live-mode">Live</button><button class="timeline-mode-btn ${state.historyMode ? 'active' : ''}" data-action="history-mode" ${state.history.length ? '' : 'disabled'}>24 часа</button><button class="timeline-refresh-btn" data-action="refresh-history">↻ Обновить</button></div></div>
    <input aria-label="Перемотка общей истории за 24 часа" class="radar-timeline-range" id="timeline-range" type="range" min="0" max="${Math.max(0, state.history.length - 1)}" value="${state.historyIndex}" ${state.history.length < 2 ? 'disabled' : ''}>
    <div class="radar-timeline-foot"><span id="timeline-start">24 часа назад</span><div class="radar-timeline-playback"><button class="timeline-step-btn" data-action="history-back" ${state.historyIndex < 1 ? 'disabled' : ''}>‹</button><button class="timeline-play-btn" data-action="history-play">${state.historyPlaying ? 'Ⅱ Пауза' : '▶ Воспроизвести'}</button><button class="timeline-step-btn" data-action="history-next">›</button><label>Скорость<select id="history-speed"><option value="1">×1</option><option value="2">×2</option><option value="4">×4</option></select></label></div><span id="timeline-count"></span></div></section></div>`;
}

function pageFavorites() {
  if (!state.user)
    return `${title('YOUR COLLECTION', 'Favorites', 'Сохранённые борта и рейсы.')}${'<div class="empty-card">Войдите в аккаунт, чтобы синхронизировать избранное между устройствами. <a href="/auth" data-link>Sign in</a></div>'}`;
  return `${title('YOUR COLLECTION', 'Favorites', 'Сохранённые борта и рейсы.')}${notice('Загрузка…')}<div class="content-card" id="favorites-list"></div>`;
}

function pageAirports() {
  return `${title('GLOBAL INFRASTRUCTURE', 'Airports', 'Каталог аэропортов: поиск по названию, IATA и ICAO-коду.')}<form class="airport-search" data-form="airport-search"><span>⌕</span><input name="q" value="${esc(state.query)}" placeholder="Например: Frankfurt, FRA или EDDF…"><button class="btn primary">Search</button></form><div id="airports-message"></div><div class="airport-grid" id="airport-grid"></div>`;
}

function pageAirportDetail(code) {
  return `${title('AIRPORT DETAILS', code.toUpperCase(), 'Airport information')}<div class="tabbar"><button class="${state.airportTab === 'departure' ? 'active' : ''}" data-action="airport-tab" data-value="departure">Departures</button><button class="${state.airportTab === 'arrival' ? 'active' : ''}" data-action="airport-tab" data-value="arrival">Arrivals</button></div><div id="airport-detail"></div>`;
}

function pageAircraftDetail(id) {
  return `${title('AIRCRAFT PROFILE', id.toUpperCase(), `ICAO24 · ${id.toUpperCase()}`)}<div id="aircraft-detail"><div class="empty-card">Loading aircraft data…</div></div>`;
}

function pageFlightDetail(number) {
  return `${title('FLIGHT TRACKING', number.toUpperCase(), 'Детали рейса и реальные аэропорты отправления и прибытия.', `<button class="btn ghost" data-action="save-flight">☆ Add to favorites</button>`)}<div id="flight-detail"><div class="empty-card">Loading flight data…</div></div>`;
}

function pageProfile() {
  if (!state.user)
    return `${title('ACCOUNT', 'My Profile', 'Управление личной информацией и настройками аккаунта.')}<div class="empty-card">Войдите, чтобы открыть профиль. <a href="/auth" data-link>Sign in</a></div>`;
  return `${title('ACCOUNT', 'My Profile', 'Управление личной информацией и настройками аккаунта.')}<div class="content-card profile-card"><div class="profile-avatar">${esc(state.user.email?.[0]?.toUpperCase())}</div><div><b>${esc(state.user.email)}</b><small>Joined ${new Date(state.user.created_at).toLocaleDateString()}</small></div><form data-form="profile"><label>Display name<input name="display_name"></label><label>Username<input name="username"></label><label>Avatar URL<input name="avatar_url" placeholder="https://…"></label><button class="btn primary">Save profile</button></form><div id="profile-message"></div></div>`;
}

function pageSettings() {
  return `${title('PREFERENCES', 'Settings', 'Эти параметры влияют на обновление карты и отображение данных.')}<div class="content-card settings-form">
    <label>Частота обновления интерфейса<select name="refreshSeconds" data-setting><option value="90">90 секунд (рекомендуется)</option><option value="120">120 секунд</option><option value="180">180 секунд</option></select><small>Фактический запрос не будет чаще лимита OpenSky.</small></label>
    <label>Единицы скорости<select name="speedUnit" data-setting><option value="kmh">км/ч</option><option value="knots">узлы (kt)</option></select><small>Применяется к карточкам самолётов.</small></label>
    <label>Единицы высоты<select name="altitudeUnit" data-setting><option value="ft">футы (ft)</option><option value="m">метры (m)</option></select><small>Применяется к списку и карточке самолёта.</small></label>
    <label>Тема интерфейса<select name="theme" data-setting><option value="dark">Тёмная</option><option value="light">Светлая</option></select><small>Тема применяется после сохранения.</small></label>
    <div class="settings-actions"><button class="btn primary" data-action="save-settings">Сохранить настройки</button><button class="btn ghost" data-action="reset-settings">Сбросить</button></div><div id="settings-message"></div></div>
    <div class="content-card"><h3>Подключение сервисов</h3><p class="muted">Регистрация на сайте и доступ к данным аэропортов — разные вещи. Для каталога аэропортов и расписаний нужен API-ключ Aviationstack. Состояние подключения смотрите в server/.env и на странице API /api/health.</p></div>`;
}

function render() {
  clearMap();
  clearInterval(state.poll);
  clearInterval(state.historyTimer);
  state.historyPlaying = false;
  document.body.style.overflow = '';
  const path = location.pathname;
  state.route = path;
  let content;
  if (path === '/radar' || path === '/timeline') content = pageRadar();
  else if (path === '/auth') content = pageAuth();
  else if (path === '/favorites') content = pageFavorites();
  else if (path === '/airports') content = pageAirports();
  else if (path.startsWith('/airport/'))
    content = pageAirportDetail(decodeURIComponent(path.split('/')[2] || ''));
  else if (path.startsWith('/aircraft/'))
    content = pageAircraftDetail(decodeURIComponent(path.split('/')[2] || ''));
  else if (path.startsWith('/flight/'))
    content = pageFlightDetail(decodeURIComponent(path.split('/')[2] || ''));
  else if (path === '/profile') content = pageProfile();
  else if (path === '/settings') content = pageSettings();
  else content = '';
  pageContent.innerHTML = content || homeContent;
  updateShell();
  document.documentElement.dataset.theme = state.prefs.theme;
  if (path === '/radar' || path === '/timeline') initRadar();
  if (path === '/favorites' && state.user) loadFavorites();
  if (path === '/airports') searchAirports('');
  if (path.startsWith('/airport/')) loadAirport(decodeURIComponent(path.split('/')[2] || ''));
  if (path.startsWith('/aircraft/')) loadAircraft(decodeURIComponent(path.split('/')[2] || ''));
  if (path.startsWith('/flight/')) loadFlight(decodeURIComponent(path.split('/')[2] || ''));
  if (path === '/profile' && state.user) loadProfile();
  if (path === '/settings') loadSettings();
}

function go(path) {
  if (location.pathname === path) return;
  history.pushState({}, '', path);
  state.query = '';
  render();
  window.scrollTo(0, 0);
}

function clearMap() {
  if (state.map) {
    state.map.remove();
    state.map = null;
    state.markers = null;
  }
  state.extraMaps.forEach((map) => map.remove());
  state.extraMaps.clear();
  clearInterval(state.markerTimer);
  clearInterval(state.replayTimer);
  state.replayTimer = null;
}

function initMap(element, center = [39, 48], zoom = 3) {
  const map = L.map(element, { minZoom: 2, worldCopyJump: true, preferCanvas: true }).setView(
    center,
    zoom,
  );
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap contributors',
    className: 'night-tiles',
  }).addTo(map);
  map.attributionControl.setPrefix(false);
  if (element.id !== 'radar-map') state.extraMaps.add(map);
  return map;
}

function makePlaneIcon(heading = 0, selected = false) {
  return L.divIcon({
    className: 'plane-marker-wrap',
    html: `<div class="plane-marker ${selected ? 'selected' : ''}" style="transform:rotate(${Number(heading) || 0}deg)">✈</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

function predictedPosition(item, now) {
  const lat = Number(item.latitude);
  const lon = Number(item.longitude);
  const speed = Number(item.velocity);
  const heading = Number(item.heading);
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    !Number.isFinite(speed) ||
    !Number.isFinite(heading) ||
    item.onGround
  )
    return [lat, lon];
  const observed = Number(item.lastContact || item.timePosition || now);
  const angular = (speed * Math.max(0, Math.min(120, now - observed))) / 6371000;
  const bearing = (heading * Math.PI) / 180;
  const phi1 = (lat * Math.PI) / 180;
  const lambda1 = (lon * Math.PI) / 180;
  const phi2 = Math.asin(
    Math.sin(phi1) * Math.cos(angular) + Math.cos(phi1) * Math.sin(angular) * Math.cos(bearing),
  );
  const lambda2 =
    lambda1 +
    Math.atan2(
      Math.sin(bearing) * Math.sin(angular) * Math.cos(phi1),
      Math.cos(angular) - Math.sin(phi1) * Math.sin(phi2),
    );
  return [(phi2 * 180) / Math.PI, (((lambda2 * 180) / Math.PI + 540) % 360) - 180];
}

function animateMarkers() {
  if (!state.markers) return;
  const now = Date.now() / 1000;
  for (const marker of state.markers.values()) {
    const item = marker.options.liveState;
    if (!item) continue;
    const position = predictedPosition(item, now);
    if (Number.isFinite(position[0]) && Number.isFinite(position[1])) marker.setLatLng(position);
  }
}

function syncMarkers() {
  if (!state.map || !state.markers) return;
  const bounds = state.map.getBounds().pad(0.25);
  const shown = state.aircraft
    .filter(
      (item) =>
        Number.isFinite(Number(item.latitude)) &&
        Number.isFinite(Number(item.longitude)) &&
        bounds.contains([item.latitude, item.longitude]),
    )
    .slice(0, 4500);
  const incoming = new Set(shown.map((item) => item.icao24));
  const add = [];
  shown.forEach((item) => {
    let marker = state.markers.get(item.icao24);
    if (!marker) {
      marker = L.marker([item.latitude, item.longitude], {
        icon: makePlaneIcon(item.heading, item.icao24 === state.selected?.icao24),
        title: item.callsign || item.icao24,
      });
      marker.on('click', () => selectAircraft(marker.options.liveState));
      state.markers.set(item.icao24, marker);
      add.push(marker);
    }
    marker.options.liveState = item;
    const isSelected = item.icao24 === state.selected?.icao24;
    if (marker.options.liveHeading !== item.heading || marker.options.liveSelected !== isSelected) {
      marker.setIcon(makePlaneIcon(item.heading, isSelected));
      marker.options.liveHeading = item.heading;
      marker.options.liveSelected = isSelected;
    }
  });
  if (add.length) state.cluster.addLayers(add);
  for (const [icao, marker] of state.markers) {
    if (!incoming.has(icao)) {
      state.cluster.removeLayer(marker);
      state.markers.delete(icao);
    }
  }
}

function initRadar() {
  const mapNode = document.querySelector('#radar-map');
  if (!mapNode) return;
  mapNode.querySelector('.map-loading')?.remove();
  state.map = initMap(mapNode);
  state.cluster = L.markerClusterGroup({
    chunkedLoading: true,
    maxClusterRadius: 42,
    showCoverageOnHover: false,
    animate: false,
    removeOutsideVisibleBounds: true,
  });
  state.map.addLayer(state.cluster);
  state.markers = new Map();
  state.map.on('moveend zoomend', syncMarkers);
  loadRadar();
  loadTimeline();
  state.markerTimer = setInterval(animateMarkers, 1000);
  state.poll = setInterval(loadRadar, Math.max(90000, Number(state.prefs.refreshSeconds) * 1000));
}

async function loadRadar() {
  try {
    const data = await api('/aircraft');
    state.liveAircraft = data.states || [];
    if (!state.historyMode) state.aircraft = state.liveAircraft;
    if (!state.historyMode && state.selected)
      state.selected =
        state.liveAircraft.find((item) => item.icao24 === state.selected.icao24) || state.selected;
    syncMarkers();
    paintRadar();
  } catch (error) {
    const target = document.querySelector('#radar-error');
    if (target) {
      target.hidden = false;
      target.textContent = error.message;
    }
    const list = document.querySelector('#live-flight-row');
    if (list && !state.aircraft.length)
      list.innerHTML = `<div class="live-empty">${esc(error.message)}</div>`;
  }
}

function currentAircraft() {
  const frame = state.historyMode ? state.history[state.historyIndex] : null;
  return frame?.aircraft || state.aircraft;
}

function paintRadar() {
  const list = document.querySelector('#live-flight-row');
  if (!list) return;
  const flights = currentAircraft().filter((item) =>
    `${item.callsign || ''} ${item.icao24 || ''} ${item.originCountry || ''} ${item.registration || ''}`
      .toLowerCase()
      .includes(state.query.toLowerCase()),
  );
  list.innerHTML = flights.length
    ? flights
        .slice(0, 5)
        .map(
          (item) =>
            `<button class="live-flight-card ${item.icao24 === state.selected?.icao24 ? 'active' : ''}" data-action="select-aircraft" data-value="${esc(item.icao24)}"><div class="live-card-top"><b>${esc(item.callsign?.trim() || item.icao24?.toUpperCase())}</b><span>✈</span></div><small>${esc(item.originCountry || 'Unknown country')}</small><div class="live-card-bottom"><i class="${item.onGround ? 'ground' : 'air'}"></i>${item.onGround ? 'On Ground' : 'In Flight'}<span>${speedLabel(item.velocity)}</span></div></button>`,
        )
        .join('')
    : `<div class="live-empty">${state.historyMode ? 'No aircraft in this historical snapshot.' : 'No aircraft match your search.'}</div>`;
  const badge = document.querySelector('#map-live-badge');
  if (badge)
    badge.innerHTML = `<i></i>${state.historyMode ? `HISTORY · ${esc(state.history[state.historyIndex]?.time ? new Date(state.history[state.historyIndex].time * 1000).toLocaleString() : '')}` : `Live · ${state.aircraft.length.toLocaleString()} aircraft`}`;
  const heading = document.querySelector('#live-heading');
  if (heading)
    heading.textContent = state.historyMode ? 'Aircraft at selected time' : 'Live Flights';
  updateFocus();
  updateTimeline();
}

function speedLabel(value) {
  if (value == null) return 'Нет данных';
  return state.prefs.speedUnit === 'knots'
    ? `${fmt(value * 1.943844)} kt`
    : `${fmt(value * 3.6)} km/h`;
}

async function selectAircraft(item) {
  if (!item) return;
  state.selected = item;
  state.selectedExtra = null;
  if (state.map && !state.historyMode && state.markers?.has(item.icao24))
    state.map.panTo(state.markers.get(item.icao24).getLatLng(), { animate: true, duration: 0.35 });
  syncMarkers();
  paintRadar();
  try {
    const data = await api(`/aircraft/${encodeURIComponent(item.icao24)}`);
    if (state.selected?.icao24 === item.icao24) {
      state.selectedExtra = data;
      updateFocus();
    }
  } catch (error) {
    if (state.selected?.icao24 === item.icao24) {
      state.selectedExtra = { error: error.message };
      updateFocus();
    }
  }
}

function updateFocus() {
  const panel = document.querySelector('#flight-focus');
  if (!panel) return;
  const item = state.selected;
  if (!item) {
    panel.innerHTML =
      '<div class="focus-empty"><h2>Select an aircraft</h2><p>Choose an aircraft on the map to see its photo, model and live flight data.</p></div>';
    return;
  }
  const extra = state.selectedExtra || {};
  const aircraft = extra.aircraft || {};
  const route = extra.route || {};
  const photo = extra.photo;
  const alt =
    item.baroAltitude == null
      ? 'Нет данных'
      : `${fmt(state.prefs.altitudeUnit === 'm' ? item.baroAltitude : item.baroAltitude / 0.3048)} ${state.prefs.altitudeUnit}`;
  panel.innerHTML = `<div class="focus-title"><div><h2>${esc(item.callsign?.trim() || item.icao24.toUpperCase())}</h2><p>${esc(aircraft.registered_owner || item.originCountry || 'Aircraft detected by ADS-B')}</p></div><span class="focus-live"><i></i>${state.historyMode ? 'HISTORY' : 'LIVE'}</span></div>
    <div class="plane-art">${photo?.url ? `<img src="${esc(photo.url)}" alt="Aircraft photo"><a class="photo-credit" href="${esc(photo.link || 'https://www.planespotters.net/')}" target="_blank" rel="noreferrer">Photo © ${esc(photo.photographer || photo.source || '')}</a>` : `<div class="plane-art-fallback"><span>✈</span><span>${extra.error ? esc(extra.error) : 'AIRCRAFT PHOTO NOT FOUND'}</span></div>`}</div>
    <div class="focus-aircraft-name"><b>${esc([aircraft.manufacturer, aircraft.type].filter(Boolean).join(' ') || 'Aircraft model unavailable')}</b><small>${esc(aircraft.registration || item.icao24.toUpperCase())}</small></div>
    <div class="focus-code"><div><b>${esc(route.origin?.iata || route.origin?.icao || '—')}</b><small>${esc(route.origin?.name || 'Departure airport not confirmed')}</small></div><div class="focus-arrow">→</div><div class="focus-state"><b>${esc(route.destination?.iata || route.destination?.icao || '—')}</b><small>${esc(route.destination?.name || 'Arrival airport not confirmed')}</small></div></div>
    <div class="focus-status"><span class="${item.onGround ? 'ground' : 'air'}">${item.onGround ? 'On Ground' : 'In Flight'}</span><small>${item.lastContact ? `Updated ${Math.max(0, Math.round(Date.now() / 1000 - item.lastContact))} sec ago` : 'Live position'}</small></div>
    <div class="focus-metrics"><div><small>Altitude</small><b>${alt}</b></div><div><small>Speed</small><b>${speedLabel(item.velocity)}</b></div><div><small>Heading</small><b>${item.heading == null ? '—' : `${fmt(item.heading)}°`}</b></div><div><small>Vertical rate</small><b>${item.verticalRate == null ? '—' : `${fmt(item.verticalRate)} m/s`}</b></div><div><small>Aircraft type</small><b>${esc(aircraft.icao_type_code || aircraft.type || '—')}</b></div><div><small>Registration</small><b>${esc(aircraft.registration || '—')}</b></div></div>
    <div class="focus-actions"><a class="focus-details" href="/aircraft/${encodeURIComponent(item.icao24)}" data-link>View Details →</a><button class="focus-save" data-action="save-aircraft" title="Add to favorites">☆</button></div>`;
}

async function loadTimeline() {
  const summary = document.querySelector('#timeline-summary');
  try {
    const data = await api('/timeline?hours=24');
    const previousLength = state.history.length;
    state.history = data.frames || [];
    state.historyIndex =
      state.historyIndex >= previousLength - 1
        ? Math.max(0, state.history.length - 1)
        : Math.min(state.historyIndex, Math.max(0, state.history.length - 1));
    state.captureInterval = data.collector?.intervalSeconds || 300;
    state.historyIndex = Math.min(state.historyIndex, Math.max(0, state.history.length - 1));
    if (summary) {
      if (data.collector?.lastError)
        summary.textContent = `Сборщик истории: ${data.collector.lastError}`;
      else if (state.history.length > 1)
        summary.textContent = `Сохранено ${Math.min(24, (state.history.at(-1).time - state.history[0].time) / 3600).toFixed(1)} ч из 24 ч · ${state.history.length} временных снимков`;
      else summary.textContent = data.note || 'История ещё накапливается.';
    }
    updateTimeline();
  } catch (error) {
    if (summary) summary.textContent = error.message;
  }
}

function updateTimeline() {
  const range = document.querySelector('#timeline-range');
  if (!range) return;
  range.max = String(Math.max(0, state.history.length - 1));
  range.value = String(state.historyIndex);
  range.disabled = state.history.length < 2;
  const first = document.querySelector('#timeline-start');
  const count = document.querySelector('#timeline-count');
  const frame = state.history[state.historyIndex];
  const historyButton = document.querySelector('[data-action="history-mode"]');
  const backButton = document.querySelector('[data-action="history-back"]');
  const nextButton = document.querySelector('[data-action="history-next"]');
  const playButton = document.querySelector('[data-action="history-play"]');
  if (historyButton) historyButton.disabled = !state.history.length;
  if (backButton) backButton.disabled = !state.history.length || state.historyIndex === 0;
  if (nextButton)
    nextButton.disabled = !state.history.length || state.historyIndex >= state.history.length - 1;
  if (playButton) playButton.textContent = state.historyPlaying ? 'Ⅱ Пауза' : '▶ Воспроизвести';
  if (first)
    first.textContent = state.history.length
      ? new Date(state.history[0].time * 1000).toLocaleString()
      : '24 часа назад';
  if (count)
    count.textContent = frame
      ? `${state.historyIndex + 1}/${state.history.length} снимков · ${(frame.aircraft || []).length.toLocaleString()} самолётов`
      : 'Нет снимков';
  document
    .querySelector('[data-action="live-mode"]')
    ?.classList.toggle('active', !state.historyMode);
  historyButton?.classList.toggle('active', state.historyMode);
}

function setHistory(index) {
  if (!state.history.length) return;
  state.historyMode = true;
  state.historyIndex = Math.max(0, Math.min(state.history.length - 1, index));
  const frame = state.history[state.historyIndex];
  if (state.selected)
    state.selected =
      (frame.aircraft || []).find((item) => item.icao24 === state.selected.icao24) || null;
  if (!state.selected) state.selectedExtra = null;
  state.aircraft = frame.aircraft || [];
  syncMarkers();
  paintRadar();
}

function renderAirportSummary(airport, label) {
  return `<div class="route-airport-summary"><small>${esc(label)}</small><b>${esc(airport?.iata || airport?.icao || '---')}</b><span>${esc(airport?.name || 'Airport name unavailable')}</span><em>${esc([airport?.city, airport?.country].filter(Boolean).join(' · '))}</em></div>`;
}

function hasCoords(airport) {
  return (
    airport &&
    Number.isFinite(Number(airport.latitude)) &&
    Number.isFinite(Number(airport.longitude))
  );
}

function mountRouteMap(container, route) {
  if (!hasCoords(route?.origin) || !hasCoords(route?.destination)) {
    container.innerHTML =
      '<div class="route-map-missing">Координаты подтверждённых аэропортов отсутствуют. Маршрут не рисуется по точкам наблюдения самолёта.</div>';
    return;
  }
  container.innerHTML = '<div class="route-map" id="route-map"></div>';
  const map = initMap(document.querySelector('#route-map'), [0, 0], 4);
  const points = [
    [Number(route.origin.latitude), Number(route.origin.longitude)],
    [Number(route.destination.latitude), Number(route.destination.longitude)],
  ];
  L.polyline(points, { color: '#45a9ff', weight: 3, opacity: 0.9, dashArray: '8 8' }).addTo(map);
  const icon = L.divIcon({
    className: 'route-airport-icon',
    html: '<span></span>',
    iconSize: [18, 18],
    iconAnchor: [9, 9],
  });
  L.marker(points[0], { icon })
    .bindPopup(
      `<b>${esc(route.origin.iata || route.origin.icao || '')}</b><br>${esc(route.origin.name || '')}`,
    )
    .addTo(map);
  L.marker(points[1], { icon })
    .bindPopup(
      `<b>${esc(route.destination.iata || route.destination.icao || '')}</b><br>${esc(route.destination.name || '')}`,
    )
    .addTo(map);
  map.fitBounds(L.latLngBounds(points), { padding: [35, 35], maxZoom: 6 });
}

async function loadFavorites() {
  const target = document.querySelector('#favorites-list');
  try {
    const data = await api('/favorites');
    if (!target) return;
    const items = data.favorites || [];
    target.innerHTML = items.length
      ? items
          .map(
            (item) =>
              `<div class="favorite-row"><div class="traffic-plane">✈</div><div><b>${esc(item.callsign || item.flight_number || item.icao24)}</b><small>${item.kind === 'flight' ? `Flight ${esc(item.flight_number)}` : `ICAO24 ${esc(item.icao24 || '').toUpperCase()}`}</small></div><a class="btn ghost" href="${item.kind === 'flight' ? `/flight/${encodeURIComponent(item.flight_number)}` : `/aircraft/${encodeURIComponent(item.icao24)}`}" data-link>Open details</a><button class="icon-btn" data-action="delete-favorite" data-value="${esc(item.flight_number || item.icao24)}" aria-label="Remove favorite">×</button></div>`,
          )
          .join('')
      : '<div class="empty-state">Пока нет сохранённых самолётов.</div>';
  } catch (error) {
    if (target) target.innerHTML = notice(error.message);
  }
}

async function searchAirports(query) {
  const grid = document.querySelector('#airport-grid');
  const message = document.querySelector('#airports-message');
  if (!grid) return;
  try {
    const data = await api(`/airports?search=${encodeURIComponent(query)}`);
    const items = data.airports || [];
    grid.innerHTML = items
      .map(
        (airport, index) =>
          `<div class="airport-card" key="${index}"><div class="airport-code">${esc(airport.iata_code || '—')}</div><b>${esc(airport.airport_name || 'Airport name unavailable')}</b><small>${esc([airport.city_iata_code, airport.country_name].filter(Boolean).join(' · ') || 'Location unavailable')}</small><div class="airport-meta"><span>ICAO ${esc(airport.icao_code || '—')}</span><span>${airport.latitude != null && airport.longitude != null ? `${Number(airport.latitude).toFixed(2)}, ${Number(airport.longitude).toFixed(2)}` : 'Coordinates unavailable'}</span></div><a href="/airport/${encodeURIComponent(airport.iata_code || airport.icao_code)}" data-link>Airport details →</a></div>`,
      )
      .join('');
    if (message)
      message.innerHTML = items.length
        ? ''
        : notice(
            query
              ? 'Ничего не найдено. Проверьте код или название аэропорта.'
              : 'Каталог пока пуст. Запусти импорт аэропортов в PostgreSQL.',
          );
  } catch (error) {
    if (message) message.innerHTML = notice(error.message);
  }
}

async function loadAirport(code) {
  const target = document.querySelector('#airport-detail');
  const [airportResult, flightResult] = await Promise.allSettled([
    api(`/airports/${encodeURIComponent(code)}`),
    api(`/airports/${encodeURIComponent(code)}/flights?type=${state.airportTab}`),
  ]);
  if (!target) return;
  if (airportResult.status === 'fulfilled') {
    const airport = airportResult.value.airport || {};
    const heading = document.querySelector('.page-title h1');
    const description = document.querySelector('.page-title p');
    if (heading) heading.textContent = airport.airport_name || code.toUpperCase();
    if (description)
      description.textContent =
        [airport.city_iata_code, airport.country_name].filter(Boolean).join(' · ') ||
        'Airport information';
  }
  if (flightResult.status === 'rejected') {
    target.innerHTML = notice(flightResult.reason.message);
    if (airportResult.status === 'rejected')
      target.insertAdjacentHTML('afterbegin', notice(airportResult.reason.message));
    return;
  }
  const flights = flightResult.value.flights || [];
  target.innerHTML = `<div class="content-card"><div class="table-wrap"><table><thead><tr><th>FLIGHT</th><th>AIRLINE</th><th>${state.airportTab === 'departure' ? 'DESTINATION' : 'ORIGIN'}</th><th>SCHEDULED</th><th>STATUS</th></tr></thead><tbody>${flights.map((flight) => `<tr><td>${esc(flight.flight?.iata || '—')}</td><td>${esc(flight.airline?.name || '—')}</td><td>${esc((state.airportTab === 'departure' ? flight.arrival?.airport : flight.departure?.airport) || '—')}</td><td>${esc((state.airportTab === 'departure' ? flight.departure?.scheduled : flight.arrival?.scheduled) || '—')}</td><td>${esc(flight.flight_status || '—')}</td></tr>`).join('')}</tbody></table>${flights.length ? '' : '<div class="empty-state">Нет доступных данных о рейсах.</div>'}</div></div>`;
  if (airportResult.status === 'rejected')
    target.insertAdjacentHTML('afterbegin', notice(airportResult.reason.message));
}

async function loadAircraft(id) {
  const target = document.querySelector('#aircraft-detail');
  try {
    const [aircraftResult, historyResult] = await Promise.allSettled([
      api(`/aircraft/${encodeURIComponent(id)}`),
      api(`/history/${encodeURIComponent(id)}`),
    ]);
    if (aircraftResult.status === 'rejected') throw aircraftResult.reason;
    const data = aircraftResult.value;
    const historyData =
      historyResult.status === 'fulfilled'
        ? historyResult.value
        : { positions: [], warning: historyResult.reason.message };
    if (!target) return;
    const aircraft = data.aircraft || {};
    const photo = data.photo;
    const route = data.route;
    const positions = historyData.positions || [];
    target.innerHTML = `<div class="aircraft-overview"><section class="aircraft-profile-card"><div class="aircraft-profile-photo">${photo?.url ? `<img src="${esc(photo.url)}" alt="Aircraft photo"><div class="aircraft-photo-credit">Photo © ${esc(photo.photographer || '')} · <a href="${esc(photo.link || 'https://www.planespotters.net/')}" target="_blank" rel="noreferrer">${esc(photo.source || 'Aircraft photo source')}</a></div>` : '<div class="aircraft-no-photo"><span>✈</span><span>Фотография этого борта пока не найдена</span></div>'}</div><div class="aircraft-profile-facts"><h2>${esc([aircraft.manufacturer, aircraft.type].filter(Boolean).join(' ') || 'Aircraft information')}</h2><div><small>Registration</small><b>${esc(aircraft.registration || 'Нет данных')}</b></div><div><small>ICAO type</small><b>${esc(aircraft.icao_type_code || 'Нет данных')}</b></div><div><small>Operator</small><b>${esc(aircraft.registered_owner || 'Нет данных')}</b></div><div><small>ICAO24</small><b>${esc(id.toUpperCase())}</b></div></div></section><section class="aircraft-route-card"><div class="route-card-head"><div><div class="eyebrow">FLIGHT ROUTE</div><h2>Аэропорт вылета и прилёта</h2></div><span class="route-source">${esc(route?.source || 'Нет данных о маршруте')}</span></div>${route?.origin && route?.destination ? `<div class="route-airports">${renderAirportSummary(route.origin, 'Вылет')}<div class="route-arrow-line">→</div>${renderAirportSummary(route.destination, 'Прилёт')}</div><div id="aircraft-route-map"></div><p class="route-note">Маршрут показывается между аэропортами из авиационной базы. Исторические координаты самолёта ниже отображаются отдельно.</p>` : '<div class="route-unavailable">Для этого позывного база пока не вернула подтверждённые аэропорты.</div>'}</section></div><div class="stats-row"><div class="stat-card"><div><small>ALTITUDE</small><strong>${data.state?.baroAltitude == null ? 'Нет данных' : `${fmt(data.state.baroAltitude / 0.3048)} ft`}</strong></div></div><div class="stat-card"><div><small>SPEED</small><strong>${data.state?.velocity == null ? 'Нет данных' : `${fmt(mpsToKmh(data.state.velocity))} km/h`}</strong></div></div><div class="stat-card"><div><small>OBSERVED POSITIONS</small><strong>${positions.length}</strong></div></div></div><div class="content-card replay-card"><div><div class="eyebrow">FLIGHT REPLAY</div><h2>История движения выбранного борта</h2><p>Источник: ${esc(historyData.source || 'загрузка')} · ${positions.length} реальных точек</p>${historyData.warning ? `<p class="muted">${esc(historyData.warning)}</p>` : ''}</div><div id="replay-area">${positions.length < 2 ? notice('Недостаточно реальных исторических точек для воспроизведения.') : '<div class="replay-controls"><div class="replay-map" id="replay-map"></div><p class="replay-map-note">Голубая линия — реальные координаты ADS-B. Длинные промежутки без наблюдений не соединяются прямой.</p><div class="replay-readout"><b id="replay-time"></b><span id="replay-index"></span></div><input id="replay-range" type="range"><div class="replay-row"><button class="icon-btn" data-action="replay-back">‹</button><button class="btn primary" data-action="replay-play">▶ Play</button><button class="icon-btn" data-action="replay-next">›</button><select id="replay-speed"><option value="1">×1</option><option value="2">×2</option><option value="5">×5</option><option value="10">×10</option><option value="30">×30</option></select></div><div class="replay-metrics"><span id="replay-altitude"></span><span id="replay-speed-value"></span><span id="replay-heading"></span></div></div>'}</div></div>`;
    if (route?.origin && route?.destination)
      mountRouteMap(document.querySelector('#aircraft-route-map'), route);
    if (positions.length > 1) mountReplay(positions);
  } catch (error) {
    if (target) target.innerHTML = notice(error.message);
  }
}

function mountReplay(positions) {
  state.replayPositions = positions;
  state.replayTime = Number(positions[0].time);
  const map = initMap(
    document.querySelector('#replay-map'),
    [Number(positions[0].latitude), Number(positions[0].longitude)],
    5,
  );
  const valid = positions.filter(
    (point) =>
      Number.isFinite(Number(point.latitude)) &&
      Number.isFinite(Number(point.longitude)) &&
      Number.isFinite(Number(point.time)),
  );
  if (valid.length > 1) {
    const segments = [];
    valid.forEach((point) => {
      const last = segments.at(-1);
      const prev = last?.at(-1);
      if (!prev || Number(point.time) - Number(prev.time) > 1200) segments.push([point]);
      else last.push(point);
    });
    segments
      .filter((segment) => segment.length > 1)
      .forEach((segment) =>
        L.polyline(
          segment.map((point) => [Number(point.latitude), Number(point.longitude)]),
          { color: '#50c9e8', weight: 3 },
        ).addTo(map),
      );
    map.fitBounds(
      L.latLngBounds(valid.map((point) => [Number(point.latitude), Number(point.longitude)])),
      { padding: [30, 30], maxZoom: 8 },
    );
  }
  state.replayMarker = L.marker([Number(positions[0].latitude), Number(positions[0].longitude)], {
    icon: makePlaneIcon(positions[0].heading),
  }).addTo(map);
  const range = document.querySelector('#replay-range');
  range.min = String(positions[0].time);
  range.max = String(positions.at(-1).time);
  range.step = '1';
  updateReplay();
}

function updateReplay() {
  const positions = state.replayPositions;
  if (!positions.length) return;
  let index = 0;
  while (index < positions.length - 1 && Number(positions[index + 1].time) < state.replayTime)
    index++;
  const from = positions[index];
  const to = positions[Math.min(index + 1, positions.length - 1)];
  const fraction = Math.max(
    0,
    Math.min(
      1,
      (state.replayTime - Number(from.time)) / Math.max(1, Number(to.time) - Number(from.time)),
    ),
  );
  const interpolate = (key) =>
    from[key] == null
      ? to[key]
      : to[key] == null
        ? from[key]
        : Number(from[key]) + (Number(to[key]) - Number(from[key])) * fraction;
  const latitude = interpolate('latitude');
  const longitude = interpolate('longitude');
  if (state.replayMarker && Number.isFinite(latitude) && Number.isFinite(longitude)) {
    state.replayMarker.setLatLng([latitude, longitude]);
    state.replayMarker.setIcon(makePlaneIcon(interpolate('heading')));
  }
  const range = document.querySelector('#replay-range');
  if (range) range.value = String(state.replayTime);
  const time = document.querySelector('#replay-time');
  if (time) time.textContent = new Date(state.replayTime * 1000).toLocaleString();
  const indexLabel = document.querySelector('#replay-index');
  if (indexLabel) indexLabel.textContent = `${index + 1} / ${positions.length} points`;
  const altitude = document.querySelector('#replay-altitude');
  const speed = document.querySelector('#replay-speed-value');
  const heading = document.querySelector('#replay-heading');
  if (altitude) altitude.textContent = `ALT ${fmt(interpolate('altitude'))} m`;
  if (speed) speed.textContent = `SPD ${fmt(mpsToKmh(interpolate('velocity')))} km/h`;
  if (heading) heading.textContent = `HEADING ${fmt(interpolate('heading'))}°`;
}

function moveReplay(direction) {
  if (!state.replayPositions.length) return;
  let index = 0;
  while (
    index < state.replayPositions.length - 1 &&
    state.replayPositions[index + 1].time < state.replayTime
  )
    index++;
  state.replayTime = Number(
    state.replayPositions[
      Math.max(0, Math.min(state.replayPositions.length - 1, index + direction))
    ].time,
  );
  updateReplay();
}

async function loadFlight(number) {
  const target = document.querySelector('#flight-detail');
  try {
    const data = await api(`/flights/${encodeURIComponent(number)}`);
    if (!target) return;
    const flight = data.flight;
    if (!flight) {
      target.innerHTML = notice(
        `Рейс ${number.toUpperCase()} не найден. Проверьте номер или попробуйте позже.`,
      );
      return;
    }
    state.flight = flight;
    const route = { origin: flight.departure, destination: flight.arrival };
    target.innerHTML = `<div class="flight-route-overview"><div class="flight-route-heading"><div><div class="eyebrow">FLIGHT ROUTE</div><h2>${esc(flight.airline?.name || 'Airline')} · ${esc(flight.flight?.iata || number.toUpperCase())}</h2></div><span class="flight-status-chip">${esc(flight.flight_status || 'Status unavailable')}</span></div><div class="route-airports">${renderAirportSummary(flight.departure, 'Вылет')}<div class="route-arrow-line">→</div>${renderAirportSummary(flight.arrival, 'Прилёт')}</div><div id="flight-route-map"></div><div class="detail-metrics"><div><small>AIRLINE</small><b>${esc(flight.airline?.name || 'No data')}</b></div><div><small>AIRCRAFT</small><b>${esc(flight.aircraft?.iata || 'No data')}</b></div><div><small>REGISTRATION</small><b>${esc(flight.aircraft?.registration || 'No data')}</b></div><div><small>DEPARTURE</small><b>${esc(flight.departure?.iata || 'No data')}</b></div><div><small>ARRIVAL</small><b>${esc(flight.arrival?.iata || 'No data')}</b></div><div><small>STATUS</small><b>${esc(flight.flight_status || 'No data')}</b></div></div><p class="muted">Если провайдер не вернул координаты аэропортов, карта не будет подменять их случайными координатами.</p></div>`;
    mountRouteMap(document.querySelector('#flight-route-map'), route);
  } catch (error) {
    if (target) target.innerHTML = notice(error.message);
  }
}

async function loadProfile() {
  try {
    const data = await api('/profile');
    state.profile = { ...state.profile, ...(data.profile || {}) };
    const form = document.querySelector('[data-form="profile"]');
    if (form)
      Object.entries(state.profile).forEach(([key, value]) => {
        if (form.elements[key]) form.elements[key].value = value || '';
      });
  } catch (error) {
    const target = document.querySelector('#profile-message');
    if (target) target.innerHTML = notice(error.message);
  }
}

async function loadSettings() {
  if (state.user) {
    try {
      const data = await api('/settings');
      state.prefs = { ...readPrefs(), ...(data.settings || {}) };
      localStorage.setItem('skytrace-preferences', JSON.stringify(state.prefs));
      document.documentElement.dataset.theme = state.prefs.theme;
    } catch (error) {
      const target = document.querySelector('#settings-message');
      if (target) target.innerHTML = notice(`Настройки загружены локально. ${error.message}`);
    }
  }
  document.querySelectorAll('[data-setting]').forEach((input) => {
    input.value = state.prefs[input.name];
  });
}

async function updateAuth() {
  if (!getToken()) {
    state.user = null;
    render();
    return;
  }
  try {
    const data = await api('/auth/me');
    state.user = data.user;
  } catch {
    setToken(null);
    state.user = null;
  }
  render();
}

function savePrefs() {
  localStorage.setItem('skytrace-preferences', JSON.stringify(state.prefs));
  document.documentElement.dataset.theme = state.prefs.theme;
  window.dispatchEvent(new Event('skytrace-settings-changed'));
}

function closestAction(event) {
  return event.target.closest('[data-action]');
}

root.addEventListener('click', async (event) => {
  const link = event.target.closest('a[data-link]');
  if (link && !event.metaKey && !event.ctrlKey && !event.shiftKey && link.target !== '_blank') {
    event.preventDefault();
    go(link.getAttribute('href'));
    return;
  }
  const button = closestAction(event);
  if (!button) return;
  const action = button.dataset.action;
  if (action === 'open-menu') {
    document.querySelector('.sidebar').classList.add('open');
    const backdrop = document.createElement('button');
    backdrop.className = 'sidebar-backdrop open';
    backdrop.dataset.action = 'close-menu';
    backdrop.setAttribute('aria-label', 'Закрыть меню');
    document.querySelector('.app-shell').append(backdrop);
    document.body.style.overflow = 'hidden';
  }
  if (action === 'close-menu') {
    document.querySelector('.sidebar').classList.remove('open');
    document.querySelector('.sidebar-backdrop')?.remove();
    document.body.style.overflow = '';
  }
  if (action === 'sign-out') {
    setToken(null);
    state.user = null;
    render();
  }
  if (action === 'example-flight') {
    const input = document.querySelector('[name="flightNumber"]');
    if (input) input.value = button.dataset.value;
  }
  if (action === 'toggle-auth') {
    state.authMode = state.authMode === 'login' ? 'register' : 'login';
    render();
  }
  if (action === 'refresh-radar') loadRadar();
  if (action === 'select-aircraft')
    selectAircraft(currentAircraft().find((item) => item.icao24 === button.dataset.value));
  if (action === 'save-aircraft') await saveAircraft();
  if (action === 'save-flight') await saveFlight();
  if (action === 'delete-favorite') {
    try {
      await api(`/favorites/${encodeURIComponent(button.dataset.value)}`, { method: 'DELETE' });
      button.closest('.favorite-row')?.remove();
    } catch (error) {
      alert(error.message);
    }
  }
  if (action === 'airport-tab') {
    state.airportTab = button.dataset.value;
    document
      .querySelectorAll('.tabbar button')
      .forEach((item) => item.classList.toggle('active', item === button));
    loadAirport(decodeURIComponent(location.pathname.split('/')[2]));
  }
  if (action === 'live-mode') {
    state.historyMode = false;
    state.historyPlaying = false;
    clearInterval(state.historyTimer);
    state.aircraft = state.liveAircraft;
    if (state.selected)
      state.selected =
        state.liveAircraft.find((item) => item.icao24 === state.selected.icao24) || null;
    syncMarkers();
    paintRadar();
  }
  if (action === 'history-mode') {
    state.historyMode = true;
    setHistory(state.historyIndex);
  }
  if (action === 'refresh-history') loadTimeline();
  if (action === 'history-back') setHistory(state.historyIndex - 1);
  if (action === 'history-next') setHistory(state.historyIndex + 1);
  if (action === 'history-play') {
    if (state.historyPlaying) {
      clearInterval(state.historyTimer);
      state.historyPlaying = false;
    } else if (state.history.length > 1) {
      if (state.historyIndex >= state.history.length - 1) state.historyIndex = 0;
      state.historyMode = true;
      state.historyPlaying = true;
      state.historyTimer = setInterval(
        () => {
          if (state.historyIndex >= state.history.length - 1) {
            clearInterval(state.historyTimer);
            state.historyPlaying = false;
            updateTimeline();
            return;
          }
          setHistory(state.historyIndex + 1);
        },
        Math.max(250, 1100 / Number(document.querySelector('#history-speed')?.value || 1)),
      );
    }
    button.textContent = state.historyPlaying ? 'Ⅱ Пауза' : '▶ Воспроизвести';
  }
  if (action === 'replay-play') {
    if (state.replayTimer) {
      clearInterval(state.replayTimer);
      state.replayTimer = null;
      button.textContent = '▶ Play';
    } else {
      button.textContent = 'Ⅱ Pause';
      state.replayTimer = setInterval(() => {
        const last = Number(state.replayPositions.at(-1)?.time || state.replayTime);
        state.replayTime = Math.min(last, state.replayTime + 0.1 * state.replaySpeed);
        updateReplay();
        if (state.replayTime >= last) {
          clearInterval(state.replayTimer);
          state.replayTimer = null;
          button.textContent = '▶ Play';
        }
      }, 100);
    }
  }
  if (action === 'replay-back') {
    clearInterval(state.replayTimer);
    state.replayTimer = null;
    moveReplay(-1);
  }
  if (action === 'replay-next') {
    clearInterval(state.replayTimer);
    state.replayTimer = null;
    moveReplay(1);
  }
  if (action === 'save-settings') await saveSettings();
  if (action === 'reset-settings') {
    localStorage.removeItem('skytrace-preferences');
    state.prefs = { ...DEFAULT_PREFS };
    document.querySelectorAll('[data-setting]').forEach((input) => {
      input.value = state.prefs[input.name];
    });
    document.querySelector('#settings-message').innerHTML = notice('Настройки сброшены.');
    document.documentElement.dataset.theme = 'dark';
  }
});

root.addEventListener('input', (event) => {
  if (event.target.id === 'radar-search') {
    state.query = event.target.value;
    paintRadar();
  }
  if (event.target.id === 'timeline-range') setHistory(Number(event.target.value));
  if (event.target.id === 'replay-range') {
    clearInterval(state.replayTimer);
    state.replayTimer = null;
    state.replayTime = Number(event.target.value);
    updateReplay();
  }
  if (event.target.id === 'replay-speed') state.replaySpeed = Number(event.target.value);
  if (event.target.id === 'history-speed' && state.historyPlaying) {
    clearInterval(state.historyTimer);
    state.historyTimer = setInterval(
      () => {
        if (state.historyIndex >= state.history.length - 1) {
          clearInterval(state.historyTimer);
          state.historyPlaying = false;
          updateTimeline();
          return;
        }
        setHistory(state.historyIndex + 1);
      },
      Math.max(250, 1100 / Number(event.target.value)),
    );
  }
});

root.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  if (form.dataset.form === 'flight-search') {
    const code = String(new FormData(form).get('flightNumber') || '')
      .trim()
      .replace(/[\s-]+/g, '')
      .toUpperCase();
    const message = document.querySelector('#home-message');
    if (!/^[A-Z0-9]{2,12}$/.test(code)) {
      message.textContent = code
        ? 'Проверьте номер рейса. Используйте латинские буквы и цифры.'
        : 'Введите номер рейса, например SU1234.';
      return;
    }
    go(`/flight/${encodeURIComponent(code)}`);
  }
  if (form.dataset.form === 'auth') {
    const button = document.querySelector('#auth-submit');
    const message = document.querySelector('#auth-message');
    button.disabled = true;
    button.textContent = 'Please wait…';
    message.textContent = '';
    const values = Object.fromEntries(new FormData(form));
    try {
      const endpoint = state.authMode === 'register' ? '/auth/register' : '/auth/login';
      const data = await api(endpoint, {
        method: 'POST',
        body: JSON.stringify({
          email: values.email,
          password: values.password,
          username: values.name,
        }),
      });
      setToken(data.token);
      state.user = data.user;
      go('/');
    } catch (error) {
      message.innerHTML = notice(error.message);
    } finally {
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = state.authMode === 'register' ? 'Create account' : 'Sign in';
      }
    }
  }
  if (form.dataset.form === 'airport-search') {
    state.query = new FormData(form).get('q') || '';
    searchAirports(state.query);
  }
  if (form.dataset.form === 'profile') {
    const message = document.querySelector('#profile-message');
    try {
      const data = await api('/profile', {
        method: 'PUT',
        body: JSON.stringify(Object.fromEntries(new FormData(form))),
      });
      state.profile = data.profile;
      message.innerHTML = notice('Профиль сохранён.');
    } catch (error) {
      message.innerHTML = notice(error.message);
    }
  }
});

async function saveAircraft() {
  if (!state.selected) return;
  const target = document.querySelector('#radar-error');
  try {
    if (!getToken()) throw new Error('Войдите в аккаунт, чтобы добавлять самолёты в избранное.');
    await api('/favorites', {
      method: 'POST',
      body: JSON.stringify({ icao24: state.selected.icao24, callsign: state.selected.callsign }),
    });
    if (target) {
      target.hidden = false;
      target.textContent = 'Самолёт добавлен в избранное.';
    }
  } catch (error) {
    if (target) {
      target.hidden = false;
      target.textContent = error.message;
    }
  }
}

async function saveFlight() {
  const target = document.querySelector('#flight-detail');
  try {
    if (!getToken()) throw new Error('Войдите в аккаунт, чтобы сохранять рейсы.');
    const number = location.pathname.split('/')[2];
    await api('/favorites', {
      method: 'POST',
      body: JSON.stringify({ flightNumber: number, kind: 'flight' }),
    });
    const button = document.querySelector('[data-action="save-flight"]');
    if (button) button.textContent = '✓ Saved';
  } catch (error) {
    if (target) target.insertAdjacentHTML('afterbegin', notice(error.message));
  }
}

async function saveSettings() {
  const target = document.querySelector('#settings-message');
  state.prefs = { ...state.prefs };
  document.querySelectorAll('[data-setting]').forEach((input) => {
    state.prefs[input.name] = input.name === 'refreshSeconds' ? Number(input.value) : input.value;
  });
  savePrefs();
  try {
    if (state.user) {
      await api('/settings', { method: 'PUT', body: JSON.stringify(state.prefs) });
      target.innerHTML = notice('Настройки сохранены в аккаунте и применены.');
    } else
      target.innerHTML = notice(
        'Настройки сохранены на этом устройстве. Войдите в аккаунт, чтобы синхронизировать их между устройствами.',
      );
  } catch (error) {
    target.innerHTML = notice(`Локально применено, но синхронизация не удалась: ${error.message}`);
  }
}

async function bootstrap() {
  document.documentElement.dataset.theme = state.prefs.theme;
  if (getToken()) {
    try {
      const data = await api('/auth/me');
      state.user = data.user;
    } catch {
      setToken(null);
    }
  }
  render();
}

window.addEventListener('popstate', render);
window.addEventListener('resize', () => {
  if (window.innerWidth > 760) {
    document.querySelector('.sidebar')?.classList.remove('open');
    document.querySelector('.sidebar-backdrop')?.remove();
    document.body.style.overflow = '';
  }
});
window.addEventListener('skytrace-auth-changed', updateAuth);
bootstrap();
