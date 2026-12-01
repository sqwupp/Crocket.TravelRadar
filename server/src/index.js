import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {
  sequelize,
  Op,
  User,
  Profile,
  Aircraft,
  Flight,
  Favorite,
  FlightPosition,
  Airport,
} from './database.js';

const app = express();
const PORT = Number(process.env.PORT || 8080);
const JWT_SECRET = process.env.JWT_SECRET;
const clientOrigins = [
  ...(process.env.CLIENT_ORIGIN || 'http://localhost:5173').split(','),
  'http://192.168.145.6:18003',
].map((origin) => origin.trim()).filter(Boolean);
const exactPattern = (value) =>
  String(value)
    .trim()
    .replace(/[\\%_]/g, '\\$&');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(
  cors({
    origin: clientOrigins,
    credentials: true,
  }),
);
app.use(express.json({ limit: '1mb' }));
app.use(
  '/api',
  rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }),
);

let tokenCache = { value: null, expiresAt: 0 };
let liveCache = { key: '', at: 0, data: null };
const memoryHistory = new Map();
const trackCache = new Map();

const configuredCaptureSeconds = Number(process.env.HISTORY_CAPTURE_SECONDS || 300);
const hasOpenSkyCredentials = Boolean(
  process.env.OPENSKY_CLIENT_ID && process.env.OPENSKY_CLIENT_SECRET,
);
const minimumCaptureSeconds = hasOpenSkyCredentials ? 300 : 900;
const captureIntervalSeconds = Math.max(
  minimumCaptureSeconds,
  Number.isFinite(configuredCaptureSeconds) ? configuredCaptureSeconds : minimumCaptureSeconds,
);
const captureInterval = captureIntervalSeconds * 1000;

const liveRefreshSeconds = hasOpenSkyCredentials ? 120 : 900;
const liveRefreshInterval = liveRefreshSeconds * 1000;
const configuredRetentionHours = Number(process.env.HISTORY_RETENTION_HOURS || 48);
const historyRetentionHours = Number.isFinite(configuredRetentionHours)
  ? Math.max(24, Math.min(168, configuredRetentionHours))
  : 48;
let lastSnapshotAt = null;
let lastCollectionError = null;
let lastHistoryCleanupAt = 0;
let collectionPromise = null;
let liveFetchPromise = null;
let lastLiveError = null;
let pendingSnapshotWrite = Promise.resolve();

function makeToken(user) {
  if (!JWT_SECRET) throw new Error('JWT_SECRET не задан в server/.env');
  return jwt.sign({ sub: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });
}
async function auth(req, res, next) {
  try {
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Сначала войдите в аккаунт.' });
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await User.findByPk(decoded.sub, {
      attributes: ['id', 'email', 'created_at'],
      raw: true,
    });
    if (!user) return res.status(401).json({ error: 'Пользователь не найден.' });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: 'Сессия истекла. Войдите снова.' });
  }
}
function parseState(row) {
  return {
    icao24: row[0],
    callsign: row[1]?.trim() || null,
    originCountry: row[2] || null,
    timePosition: row[3] || null,
    lastContact: row[4] || null,
    longitude: row[5],
    latitude: row[6],
    baroAltitude: row[7],
    onGround: row[8],
    velocity: row[9],
    heading: row[10],
    verticalRate: row[11],
    sensors: row[12],
    geoAltitude: row[13],
    squawk: row[14],
    spi: row[15],
    positionSource: row[16],
    category: row[17],
  };
}
async function openskyToken() {
  if (!process.env.OPENSKY_CLIENT_ID || !process.env.OPENSKY_CLIENT_SECRET) return null;
  if (tokenCache.value && Date.now() < tokenCache.expiresAt - 60000) return tokenCache.value;
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: process.env.OPENSKY_CLIENT_ID,
    client_secret: process.env.OPENSKY_CLIENT_SECRET,
  });
  const r = await fetch(
    'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token',
    { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body },
  );
  if (!r.ok) throw new Error(`OpenSky OAuth error (${r.status})`);
  const d = await r.json();
  tokenCache = { value: d.access_token, expiresAt: Date.now() + (d.expires_in || 1800) * 1000 };
  return tokenCache.value;
}
async function opensky(path) {
  const token = await openskyToken();
  const r = await fetch(`https://opensky-network.org/api${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) {
    const e = new Error(`OpenSky вернул ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return r.json();
}
async function savePositions(states, recordedAt = new Date()) {
  const unique = new Map();
  for (const state of states) {
    if (!state?.icao24 || state.latitude == null || state.longitude == null) continue;
    const latitude = Number(state.latitude);
    const longitude = Number(state.longitude);
    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 ||
      Math.abs(longitude) > 180
    )
      continue;
    unique.set(String(state.icao24).toLowerCase(), { ...state, latitude, longitude });
  }
  const valid = [...unique.values()];
  if (!valid.length) return 0;

  const icao24s = valid.map((state) => String(state.icao24).toLowerCase());
  await sequelize.transaction(async (transaction) => {
    await Aircraft.bulkCreate(
      icao24s.map((icao24) => ({ icao24 })),
      { ignoreDuplicates: true, transaction },
    );
    const aircraftRows = await Aircraft.findAll({
      attributes: ['id', 'icao24'],
      where: { icao24: { [Op.in]: icao24s } },
      raw: true,
      transaction,
    });
    const idByIcao = new Map(aircraftRows.map((row) => [String(row.icao24).toLowerCase(), row.id]));
    const positions = valid.map((state) => {
      const aircraftId = idByIcao.get(String(state.icao24).toLowerCase());
      if (aircraftId == null)
        throw new Error('Не удалось сопоставить часть самолётов с таблицей aircraft.');
      return {
        aircraft_id: aircraftId,
        latitude: state.latitude,
        longitude: state.longitude,
        altitude: state.baroAltitude == null ? null : Number(state.baroAltitude),
        velocity: state.velocity == null ? null : Number(state.velocity),
        heading: state.heading == null ? null : Number(state.heading),
        vertical_rate: state.verticalRate == null ? null : Number(state.verticalRate),
        recorded_at: recordedAt,
        callsign: state.callsign?.trim() || null,
        origin_country: state.originCountry || null,
        on_ground: Boolean(state.onGround),
      };
    });
    for (let offset = 0; offset < positions.length; offset += 500) {
      await FlightPosition.bulkCreate(positions.slice(offset, offset + 500), { transaction });
    }
  });

  const observedAt = Math.floor(recordedAt.getTime() / 1000);
  for (const state of valid) {
    const history = memoryHistory.get(state.icao24) || [];
    history.push({ ...state, observedAt });
    if (history.length > 2000) history.splice(0, history.length - 2000);
    memoryHistory.set(state.icao24, history);
  }
  return valid.length;
}

async function refreshGlobalLive() {
  if (liveFetchPromise) return liveFetchPromise;
  liveFetchPromise = (async () => {
    const response = await opensky('/states/all');
    const states = (response.states || [])
      .map(parseState)
      .filter((state) => state.latitude != null && state.longitude != null);
    const receivedAt = new Date();
    const payload = {
      time: response.time || Math.floor(receivedAt.getTime() / 1000),
      count: states.length,
      states,
      source: 'OpenSky Network',
      authenticated: hasOpenSkyCredentials,
      refreshAfterMs: liveRefreshInterval,
      capturedAt: receivedAt.toISOString(),
    };
    liveCache = { key: 'global', at: Date.now(), data: payload };
    lastLiveError = null;
    return payload;
  })()
    .catch((error) => {
      lastLiveError = error.message || 'Не удалось обновить live-данные OpenSky.';
      throw error;
    })
    .finally(() => {
      liveFetchPromise = null;
    });
  return liveFetchPromise;
}

async function collectGlobalSnapshot() {
  if (collectionPromise) return collectionPromise;
  collectionPromise = (async () => {
    const cacheAge =
      liveCache.key === 'global' && liveCache.data ? Date.now() - liveCache.at : Infinity;

    const livePayload =
      cacheAge <= liveRefreshInterval * 1.5 ? liveCache.data : await refreshGlobalLive();
    const states = livePayload?.states || [];
    const capturedAt = new Date();
    const savedCount = await savePositions(states, capturedAt);
    if (!savedCount)
      throw new Error('OpenSky не вернул самолёты с корректными координатами; снимок не сохранён.');

    lastSnapshotAt = capturedAt.toISOString();
    lastCollectionError = null;

    if (Date.now() - lastHistoryCleanupAt >= 6 * 60 * 60 * 1000) {
      await FlightPosition.destroy({
        where: {
          recorded_at: {
            [Op.lt]: new Date(Date.now() - historyRetentionHours * 60 * 60 * 1000),
          },
        },
      });
      lastHistoryCleanupAt = Date.now();
    }

    console.log(`History snapshot saved: ${savedCount} aircraft at ${capturedAt.toISOString()}`);
    return { savedCount, capturedAt: lastSnapshotAt };
  })()
    .catch((error) => {
      lastCollectionError = error.message || 'Не удалось сохранить снимок OpenSky.';
      console.error('Background history collector:', lastCollectionError);
      throw error;
    })
    .finally(() => {
      collectionPromise = null;
    });
  pendingSnapshotWrite = collectionPromise.then(() => undefined).catch(() => undefined);
  return collectionPromise;
}

function startHistoryCollector() {
  console.log(
    `OpenSky live refresh: every ${liveRefreshSeconds}s; history snapshots: every ${captureIntervalSeconds}s; retention: ${historyRetentionHours}h.`,
  );

  collectGlobalSnapshot().catch(() => null);
  const liveTimer = setInterval(() => {
    refreshGlobalLive().catch((error) => console.warn('OpenSky live refresh:', error.message));
  }, liveRefreshInterval);
  const historyTimer = setInterval(() => {
    collectGlobalSnapshot().catch(() => null);
  }, captureInterval);
  liveTimer.unref?.();
  historyTimer.unref?.();
}

app.get('/api/health', async (_req, res) => {
  let database = false;
  try {
    await sequelize.authenticate();
    database = true;
  } catch {}
  res.json({
    ok: true,
    database,
    openskyCredentials: Boolean(process.env.OPENSKY_CLIENT_ID && process.env.OPENSKY_CLIENT_SECRET),
    aviationstack: Boolean(process.env.AVIATIONSTACK_API_KEY),
    historyCollector: {
      running: Boolean(lastSnapshotAt),
      intervalSeconds: captureIntervalSeconds,
      liveRefreshSeconds,
      estimatedCreditsPerDay: Math.ceil(86400 / liveRefreshSeconds) * 4,
      retentionHours: historyRetentionHours,
      lastSnapshotAt,
      lastError: lastCollectionError,
      liveError: lastLiveError,
      collecting: Boolean(collectionPromise),
    },
  });
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const email = String(req.body?.email || '')
        .trim()
        .toLowerCase(),
      password = String(req.body?.password || ''),
      username = String(req.body?.username || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return res.status(400).json({ error: 'Введите корректный email.' });
    if (password.length < 8)
      return res.status(400).json({ error: 'Пароль должен содержать минимум 8 символов.' });
    const hash = await bcrypt.hash(password, 12);
    const user = await sequelize.transaction(async (transaction) => {
      const newUser = await User.create({ email, password_hash: hash }, { transaction });
      await Profile.create(
        {
          user_id: newUser.id,
          display_name: username || null,
          username: username || null,
        },
        { transaction },
      );
      return {
        id: newUser.id,
        email: newUser.email,
        created_at: newUser.created_at,
      };
    });
    res.status(201).json({ user, token: makeToken(user) });
  } catch (e) {
    if (e.name === 'SequelizeUniqueConstraintError')
      return res.status(409).json({ error: 'Этот email или username уже зарегистрирован.' });
    res.status(500).json({ error: e.message || 'Не удалось создать аккаунт.' });
  }
});
app.post('/api/auth/login', async (req, res) => {
  try {
    const email = String(req.body?.email || '')
        .trim()
        .toLowerCase(),
      password = String(req.body?.password || '');
    const userRecord = await User.findOne({
      where: { email },
      attributes: ['id', 'email', 'password_hash', 'created_at'],
    });
    if (!userRecord || !(await bcrypt.compare(password, userRecord.password_hash)))
      return res.status(401).json({ error: 'Неверный email или пароль.' });
    const user = {
      id: userRecord.id,
      email: userRecord.email,
      created_at: userRecord.created_at,
    };
    res.json({ user, token: makeToken(user) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get('/api/auth/me', auth, (req, res) => res.json({ user: req.user }));
app.post('/api/auth/logout', (_req, res) => res.json({ ok: true }));

app.get('/api/aircraft', async (req, res) => {
  try {
    const q = req.query,
      p = new URLSearchParams();
    for (const k of ['lamin', 'lomin', 'lamax', 'lomax'])
      if (q[k] !== undefined) p.set(k, String(q[k]));
    const key = p.toString() || 'global';
    res.set('Cache-Control', 'no-store');

    if (key === 'global') {
      const cacheAge =
        liveCache.key === 'global' && liveCache.data ? Date.now() - liveCache.at : Infinity;
      if (liveCache.key === 'global' && liveCache.data && cacheAge < liveRefreshInterval + 15000) {
        return res.json({
          ...liveCache.data,
          cached: true,
          dataAgeMs: cacheAge,
          collectorIntervalSeconds: captureIntervalSeconds,
        });
      }
      try {
        const payload = await refreshGlobalLive();
        return res.json({
          ...payload,
          cached: false,
          collectorIntervalSeconds: captureIntervalSeconds,
        });
      } catch (error) {
        if (liveCache.key === 'global' && liveCache.data) {
          return res.json({
            ...liveCache.data,
            cached: true,
            stale: true,
            collectionError: error.message,
            dataAgeMs: cacheAge,
            collectorIntervalSeconds: captureIntervalSeconds,
          });
        }
        throw error;
      }
    }

    const ttl = process.env.OPENSKY_CLIENT_ID ? 90000 : 300000;
    if (liveCache.key === key && Date.now() - liveCache.at < ttl && liveCache.data)
      return res.json({ ...liveCache.data, cached: true });
    const d = await opensky(`/states/all${p.size ? `?${p}` : ''}`),
      states = (d.states || [])
        .map(parseState)
        .filter((s) => s.latitude != null && s.longitude != null);
    const payload = {
      time: d.time,
      count: states.length,
      states,
      source: 'OpenSky Network',
      authenticated: Boolean(process.env.OPENSKY_CLIENT_ID),
      refreshAfterMs: ttl,
    };
    liveCache = { key, at: Date.now(), data: payload };
    res.json(payload);
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message, source: 'OpenSky Network' });
  }
});
const aircraftEnrichmentCache = new Map();

async function fetchExternalJson(url, timeoutMs = 9000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`External aviation service returned ${response.status}`);
  return response.json();
}

async function findAirportRecord(code) {
  if (!code) return null;
  const pattern = exactPattern(code);
  return Airport.findOne({
    attributes: ['iata_code', 'icao_code', 'name', 'city', 'country', 'latitude', 'longitude'],
    where: {
      [Op.or]: [{ iata_code: { [Op.iLike]: pattern } }, { icao_code: { [Op.iLike]: pattern } }],
    },
    raw: true,
  });
}

async function normalizeFlightAirport(providerAirport) {
  if (!providerAirport) return null;
  const source =
    typeof providerAirport === 'string'
      ? { iata: providerAirport.trim(), icao: providerAirport.trim() }
      : providerAirport;
  const code = source.iata || source.icao || source.code || source.ident || null;
  let local = null;
  try {
    local = await findAirportRecord(code);
  } catch (error) {
    console.warn('Airport lookup:', error.message);
  }
  let external = null;
  if ((!local || local.latitude == null || local.longitude == null) && code) {
    try {
      external = await fetchExternalJson(
        `https://hexdb.io/api/v2/airports/${encodeURIComponent(code)}`,
      );
    } catch {}
  }
  const numberOrNull = (...values) => {
    for (const value of values) {
      if (value === null || value === undefined || value === '') continue;
      const number = Number(value);
      if (Number.isFinite(number)) return number;
    }
    return null;
  };
  return {
    name:
      source.airport ||
      source.name ||
      local?.name ||
      external?.name ||
      code ||
      'Airport unavailable',
    iata: source.iata || local?.iata_code || external?.iata || null,
    icao: source.icao || local?.icao_code || external?.icao || null,
    city: local?.city || source.city || source.region || external?.region || null,
    country:
      local?.country || source.country || source.country_code || external?.country_code || null,
    latitude: numberOrNull(local?.latitude, source.latitude, external?.latitude),
    longitude: numberOrNull(local?.longitude, source.longitude, external?.longitude),
    scheduled: source.scheduled || source.estimated || null,
    terminal: source.terminal || null,
    gate: source.gate || null,
  };
}

async function enrichAircraft(hex, callsign) {
  const key = `${hex}:${callsign || ''}`.toLowerCase();
  const cached = aircraftEnrichmentCache.get(key);
  if (cached && Date.now() - cached.at < (cached.ttl || 30 * 60 * 1000)) return cached.data;

  const [aircraftResult, photoResult] = await Promise.allSettled([
    fetchExternalJson(`https://hexdb.io/api/v2/aircraft/${encodeURIComponent(hex)}`),
    fetchExternalJson(`https://api.planespotters.net/pub/photos/hex/${encodeURIComponent(hex)}`),
  ]);
  const aircraftInfo = aircraftResult.status === 'fulfilled' ? aircraftResult.value : null;
  const firstPhoto = photoResult.status === 'fulfilled' ? photoResult.value?.photos?.[0] : null;
  const photoUrl =
    firstPhoto?.thumbnail?.src ||
    firstPhoto?.thumbnail?.url ||
    firstPhoto?.src ||
    aircraftInfo?.images?.thumbnail ||
    aircraftInfo?.images?.full ||
    null;
  const photo = photoUrl
    ? {
        url: photoUrl,
        photographer: firstPhoto?.photographer || null,
        link: firstPhoto?.link || null,
        source: firstPhoto ? 'Planespotters.net' : 'HexDB',
      }
    : null;

  let flight = null;
  let route = null;
  const routeErrors = [];
  if (callsign && process.env.AVIATIONSTACK_API_KEY) {
    try {
      const aviationData = await aviation('flights', {
        flight_icao: callsign.trim().toUpperCase(),
        limit: '1',
      });
      flight = aviationData.data?.[0] || null;
    } catch (error) {
      routeErrors.push(`Aviationstack: ${error.message}`);
      console.warn('Aviationstack flight lookup:', error.message);
    }
  }

  if (flight?.departure && flight?.arrival) {
    const [origin, destination] = await Promise.all([
      normalizeFlightAirport(flight.departure),
      normalizeFlightAirport(flight.arrival),
    ]);
    route = {
      origin,
      destination,
      source: 'Aviationstack',
      flightNumber: flight.flight?.iata || flight.flight?.icao || callsign,
      status: flight.flight_status || null,
    };
  } else if (callsign) {
    try {
      const routeData = await fetchExternalJson(
        `https://hexdb.io/api/v2/routes/${encodeURIComponent(callsign.trim())}`,
      );
      if (routeData?.origin && routeData?.destination) {
        const [origin, destination] = await Promise.all([
          normalizeFlightAirport(routeData.origin),
          normalizeFlightAirport(routeData.destination),
        ]);
        if (origin && destination)
          route = {
            origin,
            destination,
            source: 'HexDB',
            flightNumber: callsign,
            updatedAt: routeData.updated_at || null,
          };
      }
    } catch (error) {
      routeErrors.push(`HexDB route: ${error.message}`);
    }
  }

  const enrichmentErrors = [...routeErrors];
  if (aircraftResult.status === 'rejected')
    enrichmentErrors.push(`HexDB: ${aircraftResult.reason?.message || 'aircraft lookup failed'}`);
  if (photoResult.status === 'rejected')
    enrichmentErrors.push(`Planespotters: ${photoResult.reason?.message || 'photo lookup failed'}`);
  const data = { aircraft: aircraftInfo, photo, route, flight, enrichmentErrors };

  const cacheTtl = photo && route ? 60 * 60 * 1000 : 5 * 60 * 1000;
  aircraftEnrichmentCache.set(key, { at: Date.now(), data, ttl: cacheTtl });
  return data;
}

app.get('/api/aircraft/:icao24', async (req, res) => {
  try {
    const id = req.params.icao24.toLowerCase();
    const [sd, td] = await Promise.allSettled([
      opensky(`/states/all?icao24=${encodeURIComponent(id)}`),
      opensky(`/tracks/all?icao24=${encodeURIComponent(id)}`),
    ]);
    const state =
      sd.status === 'fulfilled' ? (sd.value.states || []).map(parseState)[0] || null : null;
    const track = td.status === 'fulfilled' ? td.value : null;
    const callsign = state?.callsign || track?.callsign || track?.calllsign || '';
    const extra = await enrichAircraft(id, callsign);
    res.json({
      state,
      track,
      trackAvailable: Boolean(track),
      ...extra,
      errors: [sd, td].filter((x) => x.status === 'rejected').map((x) => x.reason.message),
    });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});
function haversineKm(a, b) {
  const radians = (value) => (value * Math.PI) / 180,
    dLat = radians(b.latitude - a.latitude),
    dLon = radians(b.longitude - a.longitude);
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(a.latitude)) * Math.cos(radians(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, x)));
}

app.get('/api/history/:icao24', async (req, res) => {
  try {
    const id = req.params.icao24.toLowerCase(),
      from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 86400000);
    if (Number.isNaN(from.getTime())) return res.status(400).json({ error: 'Некорректная дата.' });
    const savedRows = await FlightPosition.findAll({
      attributes: [
        'latitude',
        'longitude',
        'altitude',
        'velocity',
        'heading',
        'vertical_rate',
        'recorded_at',
      ],
      include: [
        {
          model: Aircraft,
          as: 'aircraft',
          attributes: [],
          required: true,
          where: { icao24: id },
        },
      ],
      where: { recorded_at: { [Op.gte]: from } },
      order: [['recorded_at', 'ASC']],
      limit: 5000,
      raw: true,
    });
    const savedPositions = savedRows
      .map((p) => ({
        latitude: Number(p.latitude),
        longitude: Number(p.longitude),
        altitude: p.altitude == null ? null : Number(p.altitude),
        velocity: p.velocity == null ? null : Number(p.velocity),
        heading: p.heading == null ? null : Number(p.heading),
        verticalRate: p.vertical_rate == null ? null : Number(p.vertical_rate),
        time: Math.floor(new Date(p.recorded_at).getTime() / 1000),
        source: 'PostgreSQL',
      }))
      .filter(
        (p) =>
          Number.isFinite(p.time) &&
          Number.isFinite(p.latitude) &&
          Number.isFinite(p.longitude) &&
          Math.abs(p.latitude) <= 90 &&
          Math.abs(p.longitude) <= 180,
      );

    let providerPositions = [];
    let providerWarning = null;
    try {
      let cachedTrack = trackCache.get(id);
      if (!cachedTrack || Date.now() - cachedTrack.at > 300000) {
        cachedTrack = {
          at: Date.now(),
          payload: await opensky(`/tracks/all?icao24=${encodeURIComponent(id)}&time=0`),
        };
        trackCache.set(id, cachedTrack);
      }
      providerPositions = (cachedTrack.payload?.path || [])
        .map((point) => ({
          time: Number(point?.[0]),
          latitude: Number(point?.[1]),
          longitude: Number(point?.[2]),
          altitude: point?.[3] == null ? null : Number(point[3]),
          heading: point?.[4] == null ? null : Number(point[4]),
          velocity: null,
          verticalRate: null,
          source: 'OpenSky historical track',
        }))
        .filter(
          (p) =>
            Number.isFinite(p.time) &&
            p.time * 1000 >= from.getTime() &&
            Number.isFinite(p.latitude) &&
            Number.isFinite(p.longitude) &&
            Math.abs(p.latitude) <= 90 &&
            Math.abs(p.longitude) <= 180,
        );
    } catch (error) {
      providerWarning = `OpenSky historical track unavailable: ${error.message}`;
      console.warn('OpenSky history lookup:', error.message);
    }

    const merged = [...providerPositions, ...savedPositions].sort((a, b) => a.time - b.time);
    const positions = [];
    for (const point of merged) {
      const previous = positions[positions.length - 1];
      if (
        previous &&
        Math.abs(previous.time - point.time) <= 5 &&
        haversineKm(previous, point) <= 1.5
      ) {
        if (point.source === 'PostgreSQL')
          positions[positions.length - 1] = { ...previous, ...point };
        continue;
      }
      positions.push(point);
    }
    const source =
      providerPositions.length && savedPositions.length
        ? 'OpenSky historical track + PostgreSQL'
        : providerPositions.length
          ? 'OpenSky historical track'
          : 'PostgreSQL saved observations';
    res.json({
      positions,
      source,
      savedCount: savedPositions.length,
      providerCount: providerPositions.length,
      warning:
        positions.length < 2
          ? 'Для этого борта пока недостаточно реальных исторических координат. Оставьте сервер и радар включёнными, чтобы новые наблюдения сохранялись.'
          : providerWarning,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/timeline', async (req, res) => {
  try {
    await pendingSnapshotWrite.catch(() => null);
    const allowedHours = [1, 6, 12, 24];
    const requestedHours = Number(req.query.hours || 24);
    const hours = allowedHours.includes(requestedHours) ? requestedHours : 24;
    const rows = await sequelize.query(
      `
      WITH distinct_times AS (
        SELECT DISTINCT recorded_at
        FROM flight_positions
        WHERE recorded_at >= NOW() - ($1::int * INTERVAL '1 hour')
      ),
      bucketed_times AS (
        SELECT recorded_at, NTILE(48) OVER (ORDER BY recorded_at) AS bucket_no
        FROM distinct_times
      ),
      snapshot_times AS (
        SELECT DISTINCT ON (bucket_no) recorded_at
        FROM bucketed_times
        ORDER BY bucket_no, recorded_at DESC
      ),
      frames AS (
        SELECT recorded_at, row_number() OVER (ORDER BY recorded_at) AS frame_no
        FROM snapshot_times
      )
      SELECT
        frames.frame_no,
        frames.recorded_at,
        sampled.icao24,
        sampled.registration,
        sampled.model,
        sampled.manufacturer,
        sampled.airline,
        sampled.callsign,
        sampled.origin_country,
        sampled.on_ground,
        sampled.latitude,
        sampled.longitude,
        sampled.altitude,
        sampled.velocity,
        sampled.heading,
        sampled.vertical_rate
      FROM frames
      JOIN LATERAL (
        SELECT
          a.icao24, a.registration, a.model, a.manufacturer, a.airline,
          fp.callsign, fp.origin_country, fp.on_ground,
          fp.latitude, fp.longitude, fp.altitude, fp.velocity, fp.heading, fp.vertical_rate
        FROM flight_positions fp
        JOIN aircraft a ON a.id = fp.aircraft_id
        WHERE fp.recorded_at = frames.recorded_at
          AND fp.latitude BETWEEN -90 AND 90
          AND fp.longitude BETWEEN -180 AND 180
        ORDER BY a.icao24
        LIMIT 6500
      ) AS sampled ON TRUE
      ORDER BY frames.frame_no, sampled.icao24
    `,
      { bind: [hours], type: 'SELECT' },
    );

    const grouped = new Map();
    const aircraftSeen = new Set();
    for (const row of rows) {
      const time = Math.floor(new Date(row.recorded_at).getTime() / 1000);
      if (!Number.isFinite(time)) continue;
      const key = String(row.frame_no);
      if (!grouped.has(key)) grouped.set(key, { time, aircraft: [] });
      grouped.get(key).aircraft.push({
        icao24: row.icao24,
        callsign: row.callsign || null,
        originCountry: row.origin_country || null,
        onGround: Boolean(row.on_ground),
        registration: row.registration || null,
        model: row.model || null,
        manufacturer: row.manufacturer || null,
        airline: row.airline || null,
        latitude: Number(row.latitude),
        longitude: Number(row.longitude),
        baroAltitude: row.altitude == null ? null : Number(row.altitude),
        velocity: row.velocity == null ? null : Number(row.velocity),
        heading: row.heading == null ? null : Number(row.heading),
        verticalRate: row.vertical_rate == null ? null : Number(row.vertical_rate),
        lastContact: time,
        timePosition: time,
      });
      aircraftSeen.add(row.icao24);
    }

    const frames = [...grouped.values()].sort((a, b) => a.time - b.time);
    res.set('Cache-Control', 'no-store');
    res.json({
      hours,
      frames,
      frameCount: frames.length,
      aircraftCount: aircraftSeen.size,
      sampleCount: rows.length,
      source: 'PostgreSQL background OpenSky collector',
      collector: {
        intervalSeconds: captureIntervalSeconds,
        liveRefreshSeconds,
        estimatedCreditsPerDay: Math.ceil(86400 / liveRefreshSeconds) * 4,
        lastSnapshotAt,
        lastError: lastCollectionError,
        retentionHours: historyRetentionHours,
      },
      note: frames.length
        ? 'Это реальные снимки фонового сборщика OpenSky. Показаны до 48 равномерно распределённых моментов за период; между снимками позиции не выдумываются.'
        : 'Пока нет сохранённых снимков за выбранный период. Фоновый сборщик начнёт запись после успешного подключения PostgreSQL и OpenSky.',
    });
  } catch (error) {
    console.error('Global timeline:', error.message);
    res
      .status(500)
      .json({ error: error.message || 'Не удалось загрузить общую историю самолётов.' });
  }
});

app.get('/api/favorites', auth, async (req, res) => {
  try {
    const records = await Favorite.findAll({
      where: { user_id: req.user.id },
      include: [
        {
          model: Flight,
          as: 'flight',
          attributes: ['flight_number', 'callsign'],
          include: [{ model: Aircraft, as: 'aircraft', attributes: ['icao24'] }],
        },
      ],
      order: [['created_at', 'DESC']],
    });
    const favorites = records.map((record) => {
      const favorite = record.get({ plain: true });
      return {
        id: favorite.id,
        flight_id: favorite.flight_id,
        created_at: favorite.created_at,
        flight_number: favorite.flight?.flight_number || null,
        callsign: favorite.flight?.callsign || null,
        icao24: favorite.flight?.aircraft?.icao24 || null,
        kind: favorite.flight_id ? 'flight' : 'aircraft',
      };
    });
    res.json({ favorites });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/favorites', auth, async (req, res) => {
  try {
    const { icao24, flightNumber, kind = 'aircraft', callsign } = req.body || {};
    if (kind === 'flight') {
      if (!flightNumber) return res.status(400).json({ error: 'flightNumber обязателен' });
      const favorite = await sequelize.transaction(async (transaction) => {
        let flight = await Flight.findOne({
          where: { flight_number: { [Op.iLike]: exactPattern(flightNumber) } },
          transaction,
        });
        if (!flight) {
          flight = await Flight.create(
            {
              flight_number: flightNumber.toUpperCase(),
              callsign: callsign || null,
              status: 'unknown',
            },
            { transaction },
          );
        }
        let saved = await Favorite.findOne({
          where: { user_id: req.user.id, flight_id: flight.id },
          transaction,
        });
        if (saved) {
          saved.created_at = new Date();
          await saved.save({ transaction });
        } else {
          saved = await Favorite.create(
            { user_id: req.user.id, flight_id: flight.id },
            { transaction },
          );
        }
        return saved;
      });
      return res.json({ favorite });
    }
    if (!icao24) return res.status(400).json({ error: 'icao24 обязателен' });
    const favorite = await sequelize.transaction(async (transaction) => {
      const [aircraft] = await Aircraft.findOrCreate({
        where: { icao24: icao24.toLowerCase() },
        defaults: { icao24: icao24.toLowerCase() },
        transaction,
      });
      let flight = await Flight.findOne({
        where: { aircraft_id: aircraft.id, callsign: callsign || null },
        transaction,
      });
      if (!flight) {
        flight = await Flight.create(
          { callsign: callsign || null, aircraft_id: aircraft.id, status: 'tracked' },
          { transaction },
        );
      }
      let saved = await Favorite.findOne({
        where: { user_id: req.user.id, flight_id: flight.id },
        transaction,
      });
      if (saved) {
        saved.created_at = new Date();
        await saved.save({ transaction });
      } else {
        saved = await Favorite.create(
          { user_id: req.user.id, flight_id: flight.id },
          { transaction },
        );
      }
      return saved;
    });
    res.json({ favorite });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.delete('/api/favorites/:key', auth, async (req, res) => {
  try {
    const key = req.params.key.trim();
    const pattern = exactPattern(key);
    const matches = await Favorite.findAll({
      where: { user_id: req.user.id },
      include: [
        {
          model: Flight,
          as: 'flight',
          attributes: [],
          required: true,
          where: { flight_number: { [Op.iLike]: pattern } },
        },
      ],
      attributes: ['id'],
    });
    const aircraftMatches = await Favorite.findAll({
      where: { user_id: req.user.id },
      include: [
        {
          model: Flight,
          as: 'flight',
          attributes: [],
          required: true,
          include: [
            {
              model: Aircraft,
              as: 'aircraft',
              attributes: [],
              required: true,
              where: { icao24: { [Op.iLike]: pattern } },
            },
          ],
        },
      ],
      attributes: ['id'],
    });
    const ids = [...new Set([...matches, ...aircraftMatches].map((item) => item.id))];
    await Favorite.destroy({ where: { id: { [Op.in]: ids } } });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get('/api/profile', auth, async (req, res) => {
  try {
    const profile = await Profile.findByPk(req.user.id, {
      attributes: [
        'display_name',
        'username',
        'avatar_url',
        'preferences',
        'notification_settings',
      ],
      raw: true,
    });
    res.json({ profile: profile || {} });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.put('/api/profile', auth, async (req, res) => {
  try {
    const { display_name, username, avatar_url } = req.body || {};
    const [profile] = await Profile.findOrCreate({
      where: { user_id: req.user.id },
      defaults: { user_id: req.user.id },
    });
    await profile.update({
      display_name: display_name || null,
      username: username || null,
      avatar_url: avatar_url || null,
      updated_at: new Date(),
    });
    res.json({
      profile: {
        display_name: profile.display_name,
        username: profile.username,
        avatar_url: profile.avatar_url,
        preferences: profile.preferences,
      },
    });
  } catch (e) {
    const duplicate = e.name === 'SequelizeUniqueConstraintError';
    res.status(duplicate ? 409 : 500).json({
      error: duplicate ? 'Такой username уже занят.' : e.message,
    });
  }
});
app.get('/api/settings', auth, async (req, res) => {
  try {
    const profile = await Profile.findByPk(req.user.id, { attributes: ['preferences'] });
    res.json({ settings: profile?.preferences || {} });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.put('/api/settings', auth, async (req, res) => {
  try {
    const p = {
      refreshSeconds: [30, 60, 90, 120, 180].includes(Number(req.body?.refreshSeconds))
        ? Number(req.body.refreshSeconds)
        : 90,
      speedUnit: req.body?.speedUnit === 'knots' ? 'knots' : 'kmh',
      altitudeUnit: req.body?.altitudeUnit === 'm' ? 'm' : 'ft',
      theme: req.body?.theme === 'light' ? 'light' : 'dark',
    };
    const [profile] = await Profile.findOrCreate({
      where: { user_id: req.user.id },
      defaults: { user_id: req.user.id },
    });
    await profile.update({ preferences: p, updated_at: new Date() });
    res.json({ settings: profile.preferences });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

async function aviation(path, query = {}) {
  if (!process.env.AVIATIONSTACK_API_KEY)
    throw new Error('Для этих данных укажите AVIATIONSTACK_API_KEY в server/.env');
  const p = new URLSearchParams({ access_key: process.env.AVIATIONSTACK_API_KEY, ...query });
  const r = await fetch(`https://api.aviationstack.com/v1/${path}?${p}`, {
    signal: AbortSignal.timeout(12000),
  });
  const d = await r.json();
  if (!r.ok || d.error) throw new Error(d.error?.message || `Aviationstack ${r.status}`);
  return d;
}
app.get('/api/airports', async (req, res) => {
  try {
    const search = String(req.query.search || '').trim();
    const where = search
      ? {
          [Op.or]: ['iata_code', 'icao_code', 'name', 'city', 'country'].map((column) => ({
            [column]: { [Op.iLike]: `%${search}%` },
          })),
        }
      : { [Op.or]: [{ iata_code: { [Op.ne]: null } }, { icao_code: { [Op.ne]: null } }] };
    const records = await Airport.findAll({
      attributes: [
        'id',
        'iata_code',
        'icao_code',
        'name',
        'city',
        'country',
        'latitude',
        'longitude',
        'timezone',
      ],
      where,
      order: [
        [sequelize.literal('CASE WHEN "iata_code" IS NOT NULL THEN 0 ELSE 1 END'), 'ASC'],
        ['name', 'ASC'],
      ],
      limit: 100,
      raw: true,
    });
    const airports = records.map((airport) => ({
      id: airport.id,
      iata_code: airport.iata_code,
      icao_code: airport.icao_code,
      airport_name: airport.name,
      city_iata_code: airport.city,
      country_name: airport.country,
      latitude: airport.latitude,
      longitude: airport.longitude,
      timezone: airport.timezone,
    }));
    res.json({ airports, count: airports.length, source: 'PostgreSQL / OurAirports' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get('/api/airports/:iata', async (req, res) => {
  try {
    const code = req.params.iata.trim();
    const pattern = exactPattern(code);
    const record = await Airport.findOne({
      attributes: [
        'id',
        'iata_code',
        'icao_code',
        'name',
        'city',
        'country',
        'latitude',
        'longitude',
        'timezone',
      ],
      where: {
        [Op.or]: [{ iata_code: { [Op.iLike]: pattern } }, { icao_code: { [Op.iLike]: pattern } }],
      },
      raw: true,
    });
    const airport = record
      ? {
          id: record.id,
          iata_code: record.iata_code,
          icao_code: record.icao_code,
          airport_name: record.name,
          city_iata_code: record.city,
          country_name: record.country,
          latitude: record.latitude,
          longitude: record.longitude,
          timezone: record.timezone,
        }
      : null;
    res.json({ airport });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get('/api/airports/:iata/flights', async (req, res) => {
  try {
    const key = req.query.type === 'arrival' ? 'arr_iata' : 'dep_iata';
    const d = await aviation('flights', { [key]: req.params.iata, limit: '100' });
    res.json({ flights: d.data || [] });
  } catch (e) {
    res.status(503).json({ error: e.message });
  }
});
app.get('/api/flights/:flightNumber', async (req, res) => {
  try {
    const d = await aviation('flights', {
      flight_iata: req.params.flightNumber.toUpperCase(),
      limit: '1',
    });
    const raw = d.data?.[0] || null;
    if (!raw) return res.json({ flight: null });
    const [departure, arrival] = await Promise.all([
      normalizeFlightAirport(raw.departure),
      normalizeFlightAirport(raw.arrival),
    ]);
    res.json({ flight: { ...raw, departure, arrival } });
  } catch (e) {
    res.status(503).json({ error: e.message });
  }
});

let historyCollectorStarted = false;
let historyDatabaseInitInFlight = false;
async function initializeHistoryCollector() {
  if (historyCollectorStarted || historyDatabaseInitInFlight) return;
  historyDatabaseInitInFlight = true;
  try {
    await sequelize.authenticate();
    const queryInterface = sequelize.getQueryInterface();
    const columns = await queryInterface.describeTable('flight_positions');
    const optionalColumns = ['callsign', 'origin_country', 'on_ground'];
    for (const column of optionalColumns) {
      if (!columns[column]) {
        await queryInterface.addColumn('flight_positions', column, {
          type: FlightPosition.rawAttributes[column].type,
        });
      }
    }
    const indexes = await queryInterface.showIndex('flight_positions');
    if (!indexes.some((index) => index.name === 'idx_flight_positions_recorded_at_aircraft')) {
      await queryInterface.addIndex('flight_positions', ['recorded_at', 'aircraft_id'], {
        name: 'idx_flight_positions_recorded_at_aircraft',
      });
    }
    console.log('PostgreSQL connected; global history schema and index ready.');
    historyCollectorStarted = true;
    startHistoryCollector();
  } catch (error) {
    console.error('History collector initialization:', error.message);
  } finally {
    historyDatabaseInitInFlight = false;
  }
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`CROCKET.TRAVEL API listening on 0.0.0.0:${PORT}`);
  initializeHistoryCollector();
  const retryTimer = setInterval(() => {
    if (!historyCollectorStarted) initializeHistoryCollector();
    else clearInterval(retryTimer);
  }, 60000);
  retryTimer.unref?.();
});
