const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

let QRCode = null;
try {
  QRCode = require('qrcode');
} catch (e) {
  console.warn('Hinweis: Paket "qrcode" nicht geladen, QR-SVG-Endpunkt nutzt Fallback.');
}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '5mb' }));

const DEFAULT_SETTINGS = {
  eventName: 'Rundenlauf Live-Tracker',
  pin: '1234',
  mode: 'auto', // 'auto' | 'open' | 'closed'
  regCutoffTime: '08:00',
  startTime: '08:01',
  endTime: '16:16',
  lapDistanceKm: '1.0',
  cooldownSec: '15',
  allowMobileLogging: 'true', // 'true' | 'false'
  vpMode: 'open', // 'open' | 'locked' (restricts VP QR scanner bookings to authorized VP station)
  vpCameraAllowed: 'true', // 'true' | 'false' (optional webcam QR scanner toggle on VP page)
  vpSecret: crypto.randomBytes(12).toString('hex')
};

// ---------------- ID & QR TOKEN HELPERS ----------------
function makeId(prefix = '') {
  return prefix + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
}

// Strictly lowercase hex [0-9a-f]{24} — layout-invariant across US QWERTY & German QWERTZ USB HID scanners!
function makeRunnerToken() {
  return crypto.randomBytes(12).toString('hex');
}

function isValidHexToken(tok) {
  return typeof tok === 'string' && /^[0-9a-f]{20,32}$/.test(tok);
}

// Extracts runner hex token from full QR URL, US/DE/ShiftLock keyboard-mangled HID scan string, or direct token
function extractTokenFromQr(raw) {
  const s = String(raw || '').replace(/[\x00-\x1F\x7F]+/g, '').trim();
  if (!s) return null;

  // 1. Matches /r/<hex> as well as US/DE layout-mangled separators (-r-, &r&, _r_, ÖrÖ, >r>, etc.)
  const urlMatch = s.match(/[\/\-&_:>Öö\\'?!]r[\/\-&_:>Öö\\'?!]([0-9a-fA-F]{20,32})(?:[^0-9a-fA-F]|$)/i);
  if (urlMatch && urlMatch[1]) {
    return urlMatch[1].toLowerCase();
  }

  // 2. Pure 20..32 hex token
  const pureHex = s.match(/^([0-9a-fA-F]{20,32})$/);
  if (pureHex && pureHex[1]) {
    return pureHex[1].toLowerCase();
  }

  // 3. Fallback if CapsLock / ShiftLock shifted number keys on DE or US layout
  const deShiftMap = { '=': '0', '!': '1', '"': '2', '§': '3', '$': '4', '%': '5', '&': '6', '/': '7', '(': '8', ')': '9' };
  const usShiftMap = { ')': '0', '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9' };
  const tailMatch = s.match(/[\/\-&_:>Öö\\'?!=]r[\/\-&_:>Öö\\'?!=](.{20,36})$/i);
  if (tailMatch && tailMatch[1]) {
    for (const map of [deShiftMap, usShiftMap]) {
      const unshifted = tailMatch[1].split('').map(ch => map[ch] || ch).join('');
      const mHex = unshifted.match(/^([0-9a-fA-F]{20,32})/);
      if (mHex && mHex[1]) return mHex[1].toLowerCase();
    }
  }

  return null;
}

// ---------------- TIME HELPERS (Europe/Berlin) ----------------
function getBerlinSecondsSinceMidnight(nowMs = Date.now()) {
  const parts = new Intl.DateTimeFormat('de-DE', {
    timeZone: 'Europe/Berlin',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(new Date(nowMs));

  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const h = parseInt(map.hour || '0', 10) % 24;
  const m = parseInt(map.minute || '0', 10);
  const s = parseInt(map.second || '0', 10);
  return h * 3600 + m * 60 + s;
}

function parseTimeToSeconds(hhmm, fallback) {
  const str = typeof hhmm === 'string' && /^\d{1,2}:\d{2}$/.test(hhmm.trim()) ? hhmm.trim() : fallback;
  const [h, m] = str.split(':').map(Number);
  return (Math.min(23, Math.max(0, h)) * 3600) + (Math.min(59, Math.max(0, m)) * 60);
}

function computeRaceStatus(settings, nowMs = Date.now()) {
  const mode = settings.mode || 'auto';
  if (mode === 'open') {
    return { canLog: true, phase: 'manual_open' };
  }
  if (mode === 'closed') {
    return { canLog: false, phase: 'manual_closed' };
  }
  const curSec = getBerlinSecondsSinceMidnight(nowMs);
  const regSec = parseTimeToSeconds(settings.regCutoffTime, '08:00');
  const startSec = parseTimeToSeconds(settings.startTime, '08:01');
  const endSec = parseTimeToSeconds(settings.endTime, '16:16');

  if (curSec < regSec) return { canLog: false, phase: 'registration' };
  if (curSec < startSec) return { canLog: false, phase: 'pre_start' };
  if (curSec >= startSec && curSec < endSec) return { canLog: true, phase: 'running' };
  return { canLog: false, phase: 'finished' };
}

// ---------------- DATABASE LAYER (PostgreSQL + JSON Fallback) ----------------
let pgPool = null;
let storageType = 'json-file';

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'race-db.json');

let memDb = {
  settings: { ...DEFAULT_SETTINGS },
  runners: [],
  laps: []
};

function ensureRunnerSecretsInMemory() {
  let changed = false;
  const usedTokens = new Set(
    memDb.runners.map(r => String(r.token || '').toLowerCase()).filter(isValidHexToken)
  );

  for (const r of memDb.runners) {
    const norm = String(r.token || '').toLowerCase();
    if (!isValidHexToken(norm)) {
      let tok = makeRunnerToken();
      while (usedTokens.has(tok)) tok = makeRunnerToken();
      usedTokens.add(tok);
      r.token = tok;
      changed = true;
    } else if (r.token !== norm) {
      r.token = norm;
      changed = true;
    }
  }

  for (const l of memDb.laps) {
    if (!l.source) {
      l.source = 'vp-qr';
      changed = true;
    }
  }

  if (!memDb.settings.vpSecret) {
    memDb.settings.vpSecret = crypto.randomBytes(12).toString('hex');
    changed = true;
  }
  return changed;
}

function ensureFileDbLoaded() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      memDb.settings = { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) };
      memDb.runners = Array.isArray(parsed.runners) ? parsed.runners : [];
      memDb.laps = Array.isArray(parsed.laps) ? parsed.laps : [];
      if (ensureRunnerSecretsInMemory()) {
        saveFileDb();
      }
    } else {
      ensureRunnerSecretsInMemory();
      saveFileDb();
    }
  } catch (err) {
    console.error('Warnung beim Laden der lokalen JSON-DB:', err.message);
  }
}

function saveFileDb() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(memDb, null, 2), 'utf8');
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.error('Fehler beim Speichern der JSON-DB:', err.message);
  }
}

async function initDatabase() {
  if (process.env.DATABASE_URL) {
    try {
      const tryPool = async (sslConfig) => {
        const pool = new Pool({
          connectionString: process.env.DATABASE_URL,
          ssl: sslConfig
        });
        await pool.query('SELECT 1');
        return pool;
      };

      try {
        pgPool = await tryPool({ rejectUnauthorized: false });
      } catch (sslErr) {
        pgPool = await tryPool(false);
      }

      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS runners (
          id TEXT PRIMARY KEY,
          bib TEXT DEFAULT '',
          name TEXT NOT NULL,
          category TEXT DEFAULT '',
          created_at BIGINT NOT NULL,
          token TEXT DEFAULT '',
          access_code TEXT DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS laps (
          id TEXT PRIMARY KEY,
          runner_id TEXT NOT NULL REFERENCES runners(id) ON DELETE CASCADE,
          timestamp BIGINT NOT NULL,
          source TEXT DEFAULT 'vp-qr'
        );
        ALTER TABLE runners ADD COLUMN IF NOT EXISTS token TEXT DEFAULT '';
        ALTER TABLE runners ADD COLUMN IF NOT EXISTS access_code TEXT DEFAULT '';
        ALTER TABLE laps ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'vp-qr';
        CREATE INDEX IF NOT EXISTS idx_laps_runner ON laps(runner_id);
        CREATE INDEX IF NOT EXISTS idx_laps_ts ON laps(timestamp);
        CREATE INDEX IF NOT EXISTS idx_runners_token ON runners(token);
      `);

      for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        await pgPool.query(
          'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
          [k, String(v)]
        );
      }

      // Ensure every existing runner has a valid lowercase hex QR token
      const existing = await pgPool.query('SELECT id, token FROM runners');
      for (const row of existing.rows) {
        const norm = String(row.token || '').toLowerCase();
        const tok = isValidHexToken(norm) ? norm : makeRunnerToken();
        if (tok !== row.token) {
          await pgPool.query('UPDATE runners SET token = $1 WHERE id = $2', [tok, row.id]);
        }
      }

      storageType = 'postgres';
      console.log('Datenbank verbunden: PostgreSQL');
      return;
    } catch (err) {
      console.error('PostgreSQL nicht erreichbar, wechsle auf lokale Datei-Datenbank:', err.message);
      pgPool = null;
    }
  }

  storageType = 'json-file';
  ensureFileDbLoaded();
  console.log('Datenbank aktiv: Lokale Datei-Datenbank (' + DATA_FILE + ')');
}

// ---------------- STORAGE OPERATIONS ----------------
async function getFullStateInternal() {
  if (pgPool) {
    const [sRes, rRes, lRes] = await Promise.all([
      pgPool.query('SELECT key, value FROM settings'),
      pgPool.query('SELECT id, bib, name, category, created_at, token FROM runners ORDER BY created_at ASC'),
      pgPool.query('SELECT id, runner_id, timestamp, source FROM laps ORDER BY timestamp ASC')
    ]);

    const settings = { ...DEFAULT_SETTINGS };
    for (const row of sRes.rows) {
      settings[row.key] = row.value;
    }
    const runners = rRes.rows.map(r => ({
      id: r.id,
      bib: r.bib || '',
      name: r.name,
      category: r.category || '',
      createdAt: Number(r.created_at),
      token: r.token || ''
    }));
    const laps = lRes.rows.map(l => ({
      id: l.id,
      runnerId: l.runner_id,
      timestamp: Number(l.timestamp),
      source: l.source || 'vp-qr'
    }));
    return { settings, runners, laps };
  }

  return {
    settings: { ...memDb.settings },
    runners: memDb.runners.map(r => ({ ...r })),
    laps: [...memDb.laps].sort((a, b) => a.timestamp - b.timestamp)
  };
}

// Public state NEVER exposes admin pin, vpSecret, or any runner's secret QR token!
async function getPublicState() {
  const full = await getFullStateInternal();
  const { pin, vpSecret, ...publicSettings } = full.settings;
  const safeRunners = full.runners.map(({ token, accessCode, ...pubRunner }) => pubRunner);
  return {
    settings: publicSettings,
    runners: safeRunners,
    laps: full.laps,
    storageType,
    serverTime: Date.now()
  };
}

// Personal state scoped strictly to ONE runner authenticated via their QR token
function buildPersonalRunnerPayload(full, runnerToken) {
  const runner = full.runners.find(r => r.token && r.token === runnerToken);
  if (!runner) return null;

  const { pin, vpSecret, ...publicSettings } = full.settings;

  const lapsByRunner = new Map();
  for (const r of full.runners) lapsByRunner.set(r.id, []);
  for (const l of full.laps) {
    if (lapsByRunner.has(l.runnerId)) {
      lapsByRunner.get(l.runnerId).push(l);
    }
  }

  const lapKm = parseFloat(publicSettings.lapDistanceKm) || 1.0;
  const leaderboard = full.runners.map(r => {
    const rl = (lapsByRunner.get(r.id) || []).sort((a, b) => a.timestamp - b.timestamp);
    const count = rl.length;
    const lastLapTs = count > 0 ? rl[count - 1].timestamp : null;
    return {
      id: r.id,
      bib: r.bib || '',
      name: r.name,
      category: r.category || '',
      lapCount: count,
      distanceKm: count * lapKm,
      lastLapTs,
      isMe: r.id === runner.id
    };
  });

  leaderboard.sort((a, b) => {
    if (b.lapCount !== a.lapCount) return b.lapCount - a.lapCount;
    if (a.lapCount > 0 && a.lastLapTs !== b.lastLapTs) return a.lastLapTs - b.lastLapTs;
    return a.name.localeCompare(b.name, 'de');
  });

  leaderboard.forEach((entry, idx) => {
    entry.rank = idx + 1;
  });

  const myRankEntry = leaderboard.find(e => e.isMe);
  const myLaps = (lapsByRunner.get(runner.id) || []).sort((a, b) => a.timestamp - b.timestamp);

  return {
    runner: {
      id: runner.id,
      bib: runner.bib || '',
      name: runner.name,
      category: runner.category || '',
      rank: myRankEntry ? myRankEntry.rank : null,
      totalRunners: full.runners.length
    },
    myLaps,
    leaderboard,
    settings: publicSettings,
    serverTime: Date.now()
  };
}

async function getAdminPin() {
  if (pgPool) {
    const res = await pgPool.query("SELECT value FROM settings WHERE key = 'pin'");
    return res.rows[0]?.value || DEFAULT_SETTINGS.pin;
  }
  return memDb.settings.pin || DEFAULT_SETTINGS.pin;
}

// ---------------- SSE LIVE BROADCAST ----------------
const sseClients = new Set();
const runnerSseClients = new Map(); // res -> token

async function broadcastState() {
  try {
    if (sseClients.size > 0) {
      const payload = JSON.stringify(await getPublicState());
      const msg = `event: state\ndata: ${payload}\n\n`;
      for (const res of sseClients) {
        res.write(msg);
      }
    }

    if (runnerSseClients.size > 0) {
      const full = await getFullStateInternal();
      for (const [res, token] of runnerSseClients.entries()) {
        const personal = buildPersonalRunnerPayload(full, token);
        if (!personal) {
          res.write(`event: revoked\ndata: {}\n\n`);
        } else {
          res.write(`event: state\ndata: ${JSON.stringify(personal)}\n\n`);
        }
      }
    }
  } catch (err) {
    console.error('SSE Broadcast Fehler:', err.message);
  }
}

setInterval(() => {
  for (const res of sseClients) {
    res.write(': heartbeat\n\n');
  }
  for (const res of runnerSseClients.keys()) {
    res.write(': heartbeat\n\n');
  }
}, 20000);

// ---------------- AUTH MIDDLEWARE ----------------
async function requireAdmin(req, res, next) {
  try {
    const provided = String(req.headers['x-admin-pin'] || '');
    const actual = await getAdminPin();
    if (!provided || provided !== actual) {
      return res.status(401).json({ error: 'Ungültige PIN.' });
    }
    next();
  } catch (err) {
    res.status(500).json({ error: 'Serverfehler bei der PIN-Prüfung.' });
  }
}

// Shared lap-booking logic (used by VP QR-Scanner AND personal mobile client)
async function recordRunnerLap({ full, runner, source }) {
  const now = Date.now();
  const status = computeRaceStatus(full.settings, now);
  const lapKm = parseFloat(full.settings.lapDistanceKm) || 1.0;

  const runnerLaps = full.laps
    .filter(l => l.runnerId === runner.id)
    .sort((a, b) => a.timestamp - b.timestamp);

  if (!status.canLog) {
    return {
      status: 403,
      body: {
        error: status.phase === 'finished'
          ? `Rennen beendet (Automatischer Stopp um ${full.settings.endTime || '16:16'} Uhr).`
          : `Runden-Logging startet um ${full.settings.startTime || '08:01'} Uhr.`,
        code: 'RACE_LOCKED',
        phase: status.phase,
        runnerName: runner.name,
        runnerBib: runner.bib || '',
        runnerCategory: runner.category || '',
        lapNumber: runnerLaps.length
      }
    };
  }

  const cooldownMs = Math.max(0, Number(full.settings.cooldownSec || 15)) * 1000;
  const lastLap = runnerLaps.length > 0 ? runnerLaps[runnerLaps.length - 1] : null;

  if (lastLap && now - lastLap.timestamp < cooldownMs) {
    const waitSec = Math.ceil((cooldownMs - (now - lastLap.timestamp)) / 1000);
    return {
      status: 429,
      body: {
        error: `Doppel-Scan-Schutz aktiv: Runde #${runnerLaps.length} wurde bereits gezählt (nächste Buchung in ${waitSec} Sek.).`,
        code: 'COOLDOWN',
        waitSec,
        runnerName: runner.name,
        runnerBib: runner.bib || '',
        runnerCategory: runner.category || '',
        lapNumber: runnerLaps.length,
        distanceKm: Number((runnerLaps.length * lapKm).toFixed(2))
      }
    };
  }

  const lap = { id: makeId('lap_'), runnerId: runner.id, timestamp: now, source };
  if (pgPool) {
    await pgPool.query(
      'INSERT INTO laps (id, runner_id, timestamp, source) VALUES ($1, $2, $3, $4)',
      [lap.id, lap.runnerId, lap.timestamp, lap.source]
    );
  } else {
    memDb.laps.push(lap);
    saveFileDb();
  }

  const newLapCount = runnerLaps.length + 1;
  const splitMs = lastLap ? (now - lastLap.timestamp) : null;

  broadcastState();
  return {
    status: 200,
    body: {
      ok: true,
      lap,
      runnerName: runner.name,
      runnerBib: runner.bib || '',
      runnerCategory: runner.category || '',
      lapNumber: newLapCount,
      distanceKm: Number((newLapCount * lapKm).toFixed(2)),
      splitMs
    }
  };
}

// ---------------- HTML PAGE ROUTES ----------------
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Scanning the QR code with a smartphone opens /r/:token -> logs straight into runner.html!
app.get(['/mobil', '/runner.html', '/r/:token'], (req, res) => {
  res.sendFile(path.join(__dirname, 'runner.html'));
});

// ---------------- PUBLIC & VP QR-SCANNER API ROUTES ----------------
app.get('/api/health', (req, res) => {
  res.json({ ok: true, storageType, serverTime: Date.now() });
});

app.get('/api/state', async (req, res) => {
  try {
    res.json(await getPublicState());
  } catch (err) {
    res.status(500).json({ error: 'Status konnte nicht geladen werden.' });
  }
});

app.get('/api/events', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  sseClients.add(res);

  try {
    const initial = JSON.stringify(await getPublicState());
    res.write(`event: state\ndata: ${initial}\n\n`);
  } catch (e) {}

  req.on('close', () => {
    sseClients.delete(res);
  });
});

// Verify if this browser holds a valid VP station authorization key
app.post('/api/vp/verify', async (req, res) => {
  try {
    const full = await getFullStateInternal();
    const key = String(req.body?.vpKey || '');
    const valid = Boolean(key && key === full.settings.vpSecret);
    res.json({ ok: true, valid });
  } catch (err) {
    res.status(500).json({ error: 'Prüfung fehlgeschlagen.' });
  }
});

// Explicitly disable legacy manual button/keypress logging at VP
app.post('/api/laps', (req, res) => {
  res.status(410).json({
    error: 'Manuelles Loggen per Tastendruck/Klick am VP ist deaktiviert. Bitte den persönlichen QR-Code am VP-Scanner scannen.'
  });
});

// VP QR-Scanner endpoint: logs a lap ONLY via scanned runner QR code
app.post('/api/vp/scan', async (req, res) => {
  try {
    const rawQr = String(req.body?.qrData || '');
    const token = extractTokenFromQr(rawQr);
    if (!token) {
      return res.status(400).json({
        error: 'Kein gültiger Läufer-QR-Code erkannt.',
        code: 'INVALID_QR'
      });
    }

    const full = await getFullStateInternal();

    if (full.settings.vpMode === 'locked') {
      const vpKey = String(req.headers['x-vp-key'] || '');
      const adminPin = String(req.headers['x-admin-pin'] || '');
      const isAuthorizedVp =
        (vpKey && vpKey === full.settings.vpSecret) ||
        (adminPin && adminPin === full.settings.pin);
      if (!isAuthorizedVp) {
        return res.status(403).json({
          error: 'Dieser Rechner ist nicht als VP-Scanner-Station freigeschaltet. Auf dem Smartphone bitte den QR-Code zum Login unter /mobil nutzen.',
          code: 'VP_UNAUTHORIZED'
        });
      }
    }

    const runner = full.runners.find(r => r.token && r.token === token);
    if (!runner) {
      return res.status(404).json({
        error: 'Unbekannter oder gesperrter QR-Code (Läufer nicht gefunden).',
        code: 'UNKNOWN_QR'
      });
    }

    const result = await recordRunnerLap({ full, runner, source: 'vp-qr' });
    res.status(result.status).json(result.body);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'QR-Scan konnte nicht verarbeitet werden.' });
  }
});

// ---------------- PERSONAL PARTICIPANT CLIENT API (/mobil & /r/:token) ----------------

// Login on /mobil by scanning the EXACT SAME runner QR code
app.post('/api/runner/qr-login', async (req, res) => {
  try {
    const rawQr = String(req.body?.qrData || '');
    const token = extractTokenFromQr(rawQr);
    if (!token) {
      return res.status(400).json({
        error: 'Dieser QR-Code gehört nicht zu einem Teilnehmer-Profil.'
      });
    }

    const full = await getFullStateInternal();
    const runner = full.runners.find(r => r.token && r.token === token);
    if (!runner) {
      return res.status(404).json({
        error: 'Teilnehmer-QR-Code nicht gefunden oder nicht mehr gültig.'
      });
    }

    res.json({ ok: true, token: runner.token, name: runner.name });
  } catch (err) {
    res.status(500).json({ error: 'QR-Login fehlgeschlagen.' });
  }
});

// Fetch personal runner state (strictly scoped to the owner of :token)
app.get('/api/runner/:token', async (req, res) => {
  try {
    const token = String(req.params.token || '').trim().toLowerCase();
    if (!token) return res.status(400).json({ error: 'Token fehlt.' });

    const full = await getFullStateInternal();
    const payload = buildPersonalRunnerPayload(full, token);
    if (!payload) {
      return res.status(404).json({ error: 'Ungültiger oder abgelaufener Teilnehmer-QR-Code.' });
    }
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: 'Teilnehmerdaten konnten nicht geladen werden.' });
  }
});

// Personal SSE live stream for a single runner's smartphone
app.get('/api/runner/:token/events', async (req, res) => {
  const token = String(req.params.token || '').trim().toLowerCase();
  const full = await getFullStateInternal();
  const initial = buildPersonalRunnerPayload(full, token);
  if (!initial) {
    return res.status(404).end();
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  runnerSseClients.set(res, token);
  res.write(`event: state\ndata: ${JSON.stringify(initial)}\n\n`);

  req.on('close', () => {
    runnerSseClients.delete(res);
  });
});

// Log a lap on the runner's personal phone strictly for the owner of :token
app.post('/api/runner/:token/laps', async (req, res) => {
  try {
    const token = String(req.params.token || '').trim().toLowerCase();
    if (!token) return res.status(400).json({ error: 'Token fehlt.' });

    const full = await getFullStateInternal();
    if (full.settings.allowMobileLogging === 'false') {
      return res.status(403).json({
        error: 'Handy-Logging ist deaktiviert. Bitte deinen QR-Code direkt am VP-Scanner scannen.'
      });
    }

    const runner = full.runners.find(r => r.token && r.token === token);
    if (!runner) {
      return res.status(404).json({ error: 'Ungültiger Teilnehmer-Zugang.' });
    }

    const result = await recordRunnerLap({ full, runner, source: 'mobile' });
    res.status(result.status).json(result.body);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Runde konnte nicht gespeichert werden.' });
  }
});

// QR-Code SVG endpoint — encodes `${origin}/r/${runner.token}`
// This ONE QR code works BOTH at the VP QR-Scanner (logs lap) AND on the runner's smartphone (logs in to personal client)!
app.get('/api/qr/:token', async (req, res) => {
  try {
    const token = String(req.params.token || '').trim().toLowerCase();
    const full = await getFullStateInternal();
    const runner = full.runners.find(r => r.token && r.token === token);
    if (!runner) {
      return res.status(404).send('Not found');
    }

    let origin = String(req.query.origin || '').trim();
    if (!/^https?:\/\/[a-zA-Z0-9._:-]+$/.test(origin)) {
      const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
      origin = `${proto}://${req.get('host')}`;
    }
    const targetUrl = `${origin}/r/${encodeURIComponent(runner.token)}`;

    if (QRCode) {
      const svg = await QRCode.toString(targetUrl, {
        type: 'svg',
        errorCorrectionLevel: 'M',
        margin: 2,
        width: 260,
        color: { dark: '#0f172a', light: '#ffffff' }
      });
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(svg);
    }

    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(`<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80"><rect width="100%" height="100%" fill="#f8fafc"/><text x="10" y="44" font-family="monospace" font-size="11" fill="#0f172a">${targetUrl}</text></svg>`);
  } catch (err) {
    res.status(500).send('QR Error');
  }
});

// ---------------- ADMIN API ROUTES ----------------
app.post('/api/admin/verify', async (req, res) => {
  try {
    const pin = String(req.body?.pin || '');
    const actual = await getAdminPin();
    if (pin && pin === actual) {
      return res.json({ ok: true });
    }
    res.status(401).json({ error: 'Falsche PIN.' });
  } catch (err) {
    res.status(500).json({ error: 'Serverfehler.' });
  }
});

// Fetch secret runner QR tokens and vpSecret (Admin only!)
app.get('/api/admin/tokens', requireAdmin, async (req, res) => {
  try {
    const full = await getFullStateInternal();
    const tokens = {};
    for (const r of full.runners) {
      tokens[r.id] = { token: r.token };
    }
    res.json({
      ok: true,
      tokens,
      vpSecret: full.settings.vpSecret
    });
  } catch (err) {
    res.status(500).json({ error: 'QR-Zugangsdaten konnten nicht geladen werden.' });
  }
});

// Regenerate a runner's personal QR token (invalidates lost QR card)
app.post('/api/admin/runners/:id/regenerate-token', requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    const newToken = makeRunnerToken();

    if (pgPool) {
      const upd = await pgPool.query(
        'UPDATE runners SET token = $1 WHERE id = $2 RETURNING id',
        [newToken, id]
      );
      if (upd.rowCount === 0) return res.status(404).json({ error: 'Läufer nicht gefunden.' });
    } else {
      const r = memDb.runners.find(x => x.id === id);
      if (!r) return res.status(404).json({ error: 'Läufer nicht gefunden.' });
      r.token = newToken;
      saveFileDb();
    }

    broadcastState();
    res.json({ ok: true, token: newToken });
  } catch (err) {
    res.status(500).json({ error: 'QR-Code konnte nicht erneuert werden.' });
  }
});

// Add single or bulk runners
app.post('/api/admin/runners', requireAdmin, async (req, res) => {
  try {
    const incoming = Array.isArray(req.body?.runners)
      ? req.body.runners
      : [{ name: req.body?.name, bib: req.body?.bib, category: req.body?.category }];

    const valid = [];
    let ts = Date.now();
    for (const item of incoming) {
      const name = String(item?.name || '').trim();
      if (!name) continue;
      valid.push({
        id: makeId('run_'),
        bib: String(item?.bib || '').trim(),
        name,
        category: String(item?.category || '').trim(),
        createdAt: ts++,
        token: makeRunnerToken()
      });
    }

    if (valid.length === 0) {
      return res.status(400).json({ error: 'Kein gültiger Läufername angegeben.' });
    }

    if (pgPool) {
      const client = await pgPool.connect();
      try {
        await client.query('BEGIN');
        for (const r of valid) {
          await client.query(
            'INSERT INTO runners (id, bib, name, category, created_at, token) VALUES ($1, $2, $3, $4, $5, $6)',
            [r.id, r.bib, r.name, r.category, r.createdAt, r.token]
          );
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    } else {
      memDb.runners.push(...valid);
      saveFileDb();
    }

    broadcastState();
    res.json({ ok: true, added: valid.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Läufer konnten nicht angelegt werden.' });
  }
});

// Edit runner
app.put('/api/admin/runners/:id', requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    const name = String(req.body?.name || '').trim();
    const bib = String(req.body?.bib || '').trim();
    const category = String(req.body?.category || '').trim();
    if (!name) return res.status(400).json({ error: 'Name darf nicht leer sein.' });

    if (pgPool) {
      await pgPool.query(
        'UPDATE runners SET name = $1, bib = $2, category = $3 WHERE id = $4',
        [name, bib, category, id]
      );
    } else {
      const r = memDb.runners.find(x => x.id === id);
      if (!r) return res.status(404).json({ error: 'Läufer nicht gefunden.' });
      r.name = name;
      r.bib = bib;
      r.category = category;
      saveFileDb();
    }

    broadcastState();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Läufer konnte nicht bearbeitet werden.' });
  }
});

// Delete runner
app.delete('/api/admin/runners/:id', requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    if (pgPool) {
      await pgPool.query('DELETE FROM runners WHERE id = $1', [id]);
    } else {
      memDb.runners = memDb.runners.filter(r => r.id !== id);
      memDb.laps = memDb.laps.filter(l => l.runnerId !== id);
      saveFileDb();
    }
    broadcastState();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Läufer konnte nicht gelöscht werden.' });
  }
});

// Admin-only manual correction (+1 Lap, protected by PIN)
app.post('/api/admin/laps', requireAdmin, async (req, res) => {
  try {
    const runnerId = String(req.body?.runnerId || '').trim();
    if (!runnerId) return res.status(400).json({ error: 'Läufer-ID fehlt.' });

    const lap = { id: makeId('lap_'), runnerId, timestamp: Date.now(), source: 'admin' };
    if (pgPool) {
      await pgPool.query(
        'INSERT INTO laps (id, runner_id, timestamp, source) VALUES ($1, $2, $3, $4)',
        [lap.id, lap.runnerId, lap.timestamp, lap.source]
      );
    } else {
      if (!memDb.runners.some(r => r.id === runnerId)) {
        return res.status(404).json({ error: 'Läufer nicht gefunden.' });
      }
      memDb.laps.push(lap);
      saveFileDb();
    }

    broadcastState();
    res.json({ ok: true, lap });
  } catch (err) {
    res.status(500).json({ error: 'Manuelle Korrektur fehlgeschlagen.' });
  }
});

// Delete specific lap (Storno)
app.delete('/api/admin/laps/:id', requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    if (pgPool) {
      await pgPool.query('DELETE FROM laps WHERE id = $1', [id]);
    } else {
      memDb.laps = memDb.laps.filter(l => l.id !== id);
      saveFileDb();
    }
    broadcastState();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Storno fehlgeschlagen.' });
  }
});

// Update Settings & optionally PIN
app.put('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const allowedKeys = [
      'eventName',
      'mode',
      'regCutoffTime',
      'startTime',
      'endTime',
      'lapDistanceKm',
      'cooldownSec',
      'allowMobileLogging',
      'vpMode',
      'vpCameraAllowed'
    ];
    const updates = {};
    for (const key of allowedKeys) {
      if (req.body[key] !== undefined) {
        updates[key] = String(req.body[key]).trim();
      }
    }
    if (req.body.newPin !== undefined) {
      const np = String(req.body.newPin).trim();
      if (np.length < 3) {
        return res.status(400).json({ error: 'Die neue PIN muss mindestens 3 Zeichen lang sein.' });
      }
      updates.pin = np;
    }

    if (pgPool) {
      for (const [k, v] of Object.entries(updates)) {
        await pgPool.query(
          'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
          [k, v]
        );
      }
    } else {
      memDb.settings = { ...memDb.settings, ...updates };
      saveFileDb();
    }

    broadcastState();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Einstellungen konnten nicht gespeichert werden.' });
  }
});

// Reset only laps (printed QR codes stay valid!)
app.post('/api/admin/reset-laps', requireAdmin, async (req, res) => {
  try {
    if (pgPool) {
      await pgPool.query('DELETE FROM laps');
    } else {
      memDb.laps = [];
      saveFileDb();
    }
    broadcastState();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Runden konnten nicht zurückgesetzt werden.' });
  }
});

// Reset entire database (runners + laps)
app.post('/api/admin/reset-all', requireAdmin, async (req, res) => {
  try {
    if (pgPool) {
      await pgPool.query('DELETE FROM laps');
      await pgPool.query('DELETE FROM runners');
    } else {
      memDb.laps = [];
      memDb.runners = [];
      saveFileDb();
    }
    broadcastState();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Zurücksetzen fehlgeschlagen.' });
  }
});

// Export full backup JSON (includes QR tokens so printed QR cards continue working after restore!)
app.get('/api/admin/backup', requireAdmin, async (req, res) => {
  try {
    const full = await getFullStateInternal();
    const { pin, vpSecret, ...safeSettings } = full.settings;
    res.json({
      exportedAt: new Date().toISOString(),
      settings: safeSettings,
      runners: full.runners,
      laps: full.laps
    });
  } catch (err) {
    res.status(500).json({ error: 'Backup fehlgeschlagen.' });
  }
});

// Import backup JSON
app.post('/api/admin/import', requireAdmin, async (req, res) => {
  try {
    const rawRunners = Array.isArray(req.body?.runners) ? req.body.runners : [];
    const rawLaps = Array.isArray(req.body?.laps) ? req.body.laps : [];
    const settings = req.body?.settings && typeof req.body.settings === 'object' ? req.body.settings : {};

    const runners = rawRunners.map(r => {
      const normTok = String(r.token || '').toLowerCase();
      return {
        id: String(r.id),
        bib: String(r.bib || ''),
        name: String(r.name),
        category: String(r.category || ''),
        createdAt: Number(r.createdAt || Date.now()),
        token: isValidHexToken(normTok) ? normTok : makeRunnerToken()
      };
    });

    const laps = rawLaps.map(l => ({
      id: String(l.id),
      runnerId: String(l.runnerId),
      timestamp: Number(l.timestamp),
      source: String(l.source || 'vp-qr')
    }));

    if (pgPool) {
      const client = await pgPool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM laps');
        await client.query('DELETE FROM runners');

        for (const [k, v] of Object.entries(settings)) {
          if (k === 'pin' || k === 'vpSecret') continue;
          await client.query(
            'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
            [k, String(v)]
          );
        }
        for (const r of runners) {
          await client.query(
            'INSERT INTO runners (id, bib, name, category, created_at, token) VALUES ($1, $2, $3, $4, $5, $6)',
            [r.id, r.bib, r.name, r.category, r.createdAt, r.token]
          );
        }
        for (const l of laps) {
          await client.query(
            'INSERT INTO laps (id, runner_id, timestamp, source) VALUES ($1, $2, $3, $4)',
            [l.id, l.runnerId, l.timestamp, l.source]
          );
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    } else {
      const currentPin = memDb.settings.pin;
      const currentVpSecret = memDb.settings.vpSecret;
      memDb.settings = { ...DEFAULT_SETTINGS, ...settings, pin: currentPin, vpSecret: currentVpSecret };
      memDb.runners = runners;
      memDb.laps = laps;
      saveFileDb();
    }

    broadcastState();
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Backup-Import fehlgeschlagen.' });
  }
});

initDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`Rundenlauf Live-Tracker v3 (QR-Scanner Edition) läuft auf Port ${PORT}`);
  });
});
