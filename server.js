// Dart Tournament Server - Express + Socket.IO + SQLite

// Başlangıçta yakalanmayan hatalar loglanır — Render crash'lerini görünür yapar
process.on('uncaughtException', (err) => {
  console.error('[FATAL] uncaughtException:', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[FATAL] unhandledRejection:', reason);
  process.exit(1);
});
const path = require('path');
const express = require('express');
const session = require('express-session');
const http = require('http');
const { Server } = require('socket.io');

const db = require('./src/db');
const tournament = require('./src/tournament');
const engine = require('./src/match-engine');
const scheduler = require('./src/scheduler');
const auth = require('./src/auth');
const competitionReport = require('./src/competition-report');
const backup = require('./src/backup');

const app = express();
const server = http.createServer(app);
// perMessageDeflate: websocket paketlerini sıkıştırır. Çalışma mantığı aynı —
// sadece TV/izleyici/panel'e giden büyük 'state' paketleri çok daha küçük gider
// (bant genişliği tasarrufu). threshold: 1KB altı paketler sıkıştırılmaz (gereksiz CPU).
const io = new Server(server, {
  cors: { origin: '*' },
  perMessageDeflate: { threshold: 1024 },
});

// Render ve benzeri proxy'lerin arkasında çalışmak için — session cookie'lerin
// "secure" flag'i doğru çalışsın diye proxy'e güven.
app.set('trust proxy', 1);

// HTTP yanıtlarını (statik JS/CSS, REST JSON) gzip ile sıkıştır — bant genişliği
// tasarrufu, davranış aynı. 'compression' paketi opsiyonel (mailer/resend gibi):
// yoksa server sessizce sıkıştırmasız devam eder, çökmez.
try {
  const compression = require('compression');
  app.use(compression());
} catch (e) {
  console.warn('[compression] paket yok, sıkıştırma devre dışı:', e.message);
}

// Güvenlik header'ları — Helmet. 'helmet' paketi opsiyonel (compression gibi):
// yoksa server sessizce header'sız devam eder, çökmez.
// NOT: Content-Security-Policy KAPALI — uygulama çok sayıda inline <script>/<style>
// ve dış CDN (Socket.IO, cdnjs) kullandığı için CSP açılırsa sayfalar kırılır.
// CSP ileride nonce/hash altyapısıyla ayrıca açılabilir. Diğer tüm header'lar aktif
// (X-Frame-Options, HSTS, X-Content-Type-Options, Referrer-Policy, vb.).
try {
  const helmet = require('helmet');
  app.use(helmet({
    contentSecurityPolicy: false,
    // Tanıtım iframe'leri (tanitim.html anasayfaya gömülü) aynı origin — engellenmesin
    crossOriginEmbedderPolicy: false,
  }));
} catch (e) {
  console.warn('[helmet] paket yok, güvenlik header\'ları devre dışı:', e.message);
}

// Prod'da HTTP ile gelen istekleri HTTPS'e yönlendir
app.use((req, res, next) => {
  if (process.env.NODE_ENV === 'production' && req.headers['x-forwarded-proto'] !== 'https') {
    return res.redirect(301, 'https://' + req.headers.host + req.url);
  }
  next();
});

// Canonical host: production'da sadece CANONICAL_HOST üzerinden serve et,
// diğer host'lardan (örn. *.onrender.com, eski domain) 301 ile yönlendir.
// Env var ile değiştirilebilir; default dartcorepro.com.
const CANONICAL_HOST = (process.env.CANONICAL_HOST || 'dartcorepro.com').toLowerCase();
app.use((req, res, next) => {
  if (process.env.NODE_ENV !== 'production') return next();
  const raw = req.headers.host || '';
  const host = raw.split(':')[0].toLowerCase();
  // hem apex hem www kabul
  if (host === CANONICAL_HOST || host === 'www.' + CANONICAL_HOST) return next();
  // Sağlık kontrolü için /healthz hep cevap versin (Render check'leri için)
  if (req.url === '/healthz') return next();
  return res.redirect(301, 'https://' + CANONICAL_HOST + req.url);
});

app.use(express.json());

// Session — multi-organizer için kimlik izolasyonu
// better-sqlite3 ile yazılmış özel session store: connect-sqlite3 çakışması yok,
// session'lar kalıcı disk üzerindeki aynı data.db içinde saklanır.
const SESSION_SECRET = process.env.SESSION_SECRET
  || 'dev-secret-please-set-SESSION_SECRET-in-prod';

class BetterSQLiteStore extends session.Store {
  constructor() {
    super();
    // db.db = ham better-sqlite3 instance
    const raw = db.db;
    raw.exec(`CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      expired_at INTEGER NOT NULL
    )`);
    setInterval(() => {
      try { raw.prepare('DELETE FROM sessions WHERE expired_at < ?').run(Date.now()); } catch {}
    }, 60 * 60 * 1000).unref();
    this._raw = raw;
  }
  get(sid, cb) {
    try {
      const row = this._raw.prepare('SELECT sess, expired_at FROM sessions WHERE sid = ?').get(sid);
      if (!row || row.expired_at < Date.now()) return cb(null, null);
      cb(null, JSON.parse(row.sess));
    } catch (e) { cb(e); }
  }
  set(sid, sess, cb) {
    try {
      const maxAge = sess.cookie && sess.cookie.maxAge ? sess.cookie.maxAge * 1000 : 86400000 * 30;
      const expiredAt = Date.now() + maxAge;
      this._raw.prepare('INSERT OR REPLACE INTO sessions (sid, sess, expired_at) VALUES (?, ?, ?)')
        .run(sid, JSON.stringify(sess), expiredAt);
      console.log('[session.set]', sid.substring(0,8), 'expired_at:', expiredAt, 'userId:', sess.userId);
      cb(null);
    } catch (e) {
      console.error('[session.set HATA]', e.message, '| sid:', sid.substring(0,8), '| sess:', JSON.stringify(sess).substring(0,120));
      cb(e);
    }
  }
  destroy(sid, cb) {
    try {
      this._raw.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
      cb(null);
    } catch (e) { cb(e); }
  }
}

const sessionMiddleware = session({
  store: new BetterSQLiteStore(),
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 1000 * 60 * 60 * 24 * 30, // 30 gün
  },
});
app.use(sessionMiddleware);
app.use(auth.optionalAuth);

app.use(express.static(path.join(__dirname, 'public')));

// Tanıtım videoları galeri sayfası (kısa, paylaşılabilir URL)
app.get('/dartcorepronedir', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'dartcorepronedir.html'));
});

// --- Rate limiting — brute-force / spam koruması ---
// 'express-rate-limit' paketi opsiyonel (helmet/compression gibi): yoksa limiter
// no-op (geçirgen) olur, server çökmez. Kimlik uçlarına (login/register/şifre) uygulanır.
// Diğer uçlara (skor girişi, socket) DOKUNULMAZ — canlı turnuva hızını etkilemesin.
let authLimiter = (req, res, next) => next();      // login/register: 15 dk'da 20 deneme
let passwordLimiter = (req, res, next) => next();  // şifre/mail: 1 saatte 5 deneme
try {
  const rateLimit = require('express-rate-limit');
  const opts = {
    standardHeaders: true,
    legacyHeaders: false,
    // Render proxy arkasında gerçek IP için — trust proxy zaten 1 olarak set
    handler: (req, res) => res.status(429).json({
      error: 'Çok fazla deneme yaptınız. Lütfen bir süre sonra tekrar deneyin.',
    }),
  };
  authLimiter = rateLimit({ ...opts, windowMs: 15 * 60 * 1000, max: 20 });
  passwordLimiter = rateLimit({ ...opts, windowMs: 60 * 60 * 1000, max: 5 });
} catch (e) {
  console.warn('[rate-limit] paket yok, hız sınırı devre dışı:', e.message);
}

// Public istemci yapılandırması — captcha site key gibi gizli olmayan değerler.
// Turnstile site key'i açık (public) bir değerdir; secret ayrıdır (sadece server'da).
app.get('/api/config', (req, res) => {
  res.json({
    turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || null,
    gaMeasurementId: process.env.GA_MEASUREMENT_ID || null, // Google Analytics (yalnız onayla yüklenir)
  });
});

// --- Auth routes ---
app.post('/auth/register', authLimiter, auth.registerHandler);
app.post('/auth/login', authLimiter, auth.loginHandler);
app.post('/auth/logout', auth.logoutHandler);
app.get('/auth/me', auth.meHandler);
app.post('/auth/forgot-password', passwordLimiter, auth.forgotPasswordHandler);
app.post('/auth/reset-password', passwordLimiter, auth.resetPasswordHandler);
app.get('/auth/verify-email', auth.verifyEmailHandler);
app.post('/auth/resend-verify', passwordLimiter, auth.resendVerifyHandler);
app.post('/auth/delete-account', passwordLimiter, auth.deleteAccountHandler);
app.put('/auth/password', passwordLimiter, auth.changePasswordHandler);
app.get('/auth/export-data', auth.exportDataHandler);
// Görünen adı değiştir — istatistikler e-posta hesabına bağlı kalır, oyuncu kayıtları yeni adı alır
app.put('/auth/name', auth.requireAuth, (req, res) => {
  const name = String((req.body || {}).name || '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 60) return res.status(400).json({ error: 'Ad 2-60 karakter olmalı' });
  db.setUserName(req.user.id, name);
  scheduleBroadcast();
  res.json({ ok: true, name });
});
app.post('/auth/organizer-apply', auth.requireAuth, auth.applyOrganizerHandler);

// --- Admin paneli endpoint'leri (Turnuva Kayıt Sistemi — Dilim C) ---
// Bekleyen organizatör başvuruları
app.get('/api/admin/organizer-requests', auth.requireAdmin, (req, res) => {
  res.json({ requests: db.usersByOrganizerStatus('pending') });
});
// Başvuru onayla
app.post('/api/admin/organizer-requests/:userId/approve', auth.requireAdmin, (req, res) => {
  const u = db.userById(+req.params.userId);
  if (!u) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (u.organizer_status !== 'pending') return res.status(400).json({ error: 'Bu kullanıcının bekleyen bir başvurusu yok.' });
  db.setOrganizerStatus(u.id, 'approved', null);
  res.json({ ok: true });
});
// Başvuru reddet (opsiyonel not)
app.post('/api/admin/organizer-requests/:userId/reject', auth.requireAdmin, (req, res) => {
  const u = db.userById(+req.params.userId);
  if (!u) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (u.organizer_status !== 'pending') return res.status(400).json({ error: 'Bu kullanıcının bekleyen bir başvurusu yok.' });
  const note = (req.body && req.body.note ? String(req.body.note) : '').trim().slice(0, 1000) || null;
  db.setOrganizerStatus(u.id, 'rejected', note);
  res.json({ ok: true });
});
// Onaylı organizatörler
app.get('/api/admin/organizers', auth.requireAdmin, (req, res) => {
  res.json({ organizers: db.usersByOrganizerStatus('approved') });
});
// Organizatör yetkisini geri al
app.post('/api/admin/organizers/:userId/revoke', auth.requireAdmin, (req, res) => {
  const u = db.userById(+req.params.userId);
  if (!u) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (u.organizer_status !== 'approved') return res.status(400).json({ error: 'Bu kullanıcı onaylı organizatör değil.' });
  db.setOrganizerStatus(u.id, 'none', null);
  res.json({ ok: true });
});
// Oyuncu birleştir (yanlış e-postayla açılmış ikinci hesap). body: {from_player_id, to_player_id, account_email?, dry_run?}
app.post('/api/admin/merge-players', auth.requireAdmin, (req, res) => {
  try {
    const { from_player_id, to_player_id, account_email, dry_run } = req.body || {};
    let accId = null;
    if (account_email) {
      const u = db.db.prepare('SELECT id FROM users WHERE lower(email) = lower(?)').get(String(account_email).trim());
      if (!u) return res.status(404).json({ error: 'Bu e-postayla hesap bulunamadı' });
      accId = u.id;
    }
    const plan = db.mergePlayers(+from_player_id, +to_player_id, accId, !!dry_run);
    if (!dry_run && typeof scheduleBroadcast === 'function') scheduleBroadcast();
    res.json({ ok: true, plan });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// Tüm turnuvalar (sahip bilgisiyle)
app.get('/api/admin/tournaments', auth.requireAdmin, (req, res) => {
  res.json({ tournaments: db.adminAllTournaments() });
});
// Turnuvayı sonlandır
app.post('/api/admin/tournaments/:id/finish', auth.requireAdmin, (req, res) => {
  const t = db.tournamentById(+req.params.id);
  if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
  db.updateTournamentStatus(t.id, 'finished');
  db.clearTournamentBoards(t.user_id, t.id);
  res.json({ ok: true });
});
// Turnuvayı sil
app.delete('/api/admin/tournaments/:id', auth.requireAdmin, (req, res) => {
  const t = db.tournamentById(+req.params.id);
  if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
  db.deleteTournament(t.id);
  res.json({ ok: true });
});

// --- Helpers ---
// Multi-organizer: her bağlı socket için (userId varsa) o kullanıcıya özel
// snapshot yayınla. userId yoksa (login olmamış izleyici) public snapshot.
//
// PERF (Haziran 2026): İki katmanlı optimizasyon — bkz. CLAUDE.md "Ölçek".
//  1) flushBroadcast: yayın başına uid başına snapshot'ı TEK SEFER kurar.
//     Aynı organizatörün 40 tableti varsa eskiden snapshot 40 kez yeniden
//     üretiliyordu; artık 1 kez kurulup aynı nesne tüm socket'lere gönderilir.
//  2) scheduleBroadcast: 300ms trailing debounce. Her atış yerine, aynı tick'te
//     biriken N olay tek yayına iner. Skoru giren tablet zaten board:state +
//     match:update ile anlık güncelleniyor; bu debounce yalnızca izleyici/TV/
//     organizatör dashboard'unu etkiler (~300ms fark, hissedilmez).
function flushBroadcast() {
  // BELLEK (Ara 2026): Eskiden her socket'e ayrı socket.emit yapılıyordu →
  // socket.io büyük snapshot'ı HER socket için ayrı ayrı JSON'a çevirip ayrı
  // kopya tutuyordu (40 cihaz = 40 kopya). Artık aynı anahtarlı socket'ler
  // gruplanıp tek io.to([...]).emit ile gönderiliyor → paket bir kez kodlanır.
  // Ayrıca yazma tamponu şişmiş (yavaş/kopuk) socket'lere bu tur gönderilmez;
  // bir sonraki yayın zaten tam state taşır, birikme olmaz.
  const groups = new Map(); // key -> { boardMode, uid, ids: [] }
  for (const [id, socket] of io.sockets.sockets) {
    const uid = socket.data && socket.data.userId ? socket.data.userId : null;
    const boardMode = !!(socket.data && socket.data.boardId);
    const wb = socket.conn && socket.conn.writeBuffer;
    if (wb && wb.length > 20) continue; // geride kalmış istemci — atla
    const key = (boardMode ? 'b:' : 'f:') + (uid == null ? '__public__' : uid);
    let g = groups.get(key);
    if (!g) { g = { boardMode, uid, ids: [] }; groups.set(key, g); }
    g.ids.push(id);
  }
  for (const [, g] of groups) {
    const snap = g.boardMode ? getBoardSnapshot(g.uid) : getSnapshot(g.uid);
    if (!g.boardMode) _connectSnapCache.set(g.uid == null ? '__public__' : g.uid, { at: Date.now(), snap });
    io.to(g.ids).emit('state', snap);
  }
}

// BELLEK (Ara 2026): Yeni bağlanan socket'e verilen tam snapshot kısa süre
// paylaşılır. Wifi dalgalanmasında 10 tablet aynı anda yeniden bağlanınca 10
// ayrı büyük paket kurulmaz. Veri en fazla 2 sn eski olabilir; sonraki yayın tazeler.
const _connectSnapCache = new Map(); // uid|'__public__' -> { at, snap }
const CONNECT_SNAP_TTL_MS = 2000;
function connectSnapshot(uid) {
  const key = uid == null ? '__public__' : uid;
  const now = Date.now();
  const c = _connectSnapCache.get(key);
  if (c && now - c.at < CONNECT_SNAP_TTL_MS) return c.snap;
  const snap = getSnapshot(uid);
  _connectSnapCache.set(key, { at: now, snap });
  return snap;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, c] of _connectSnapCache) if (now - c.at > CONNECT_SNAP_TTL_MS) _connectSnapCache.delete(k);
}, 30 * 1000).unref();

let _broadcastTimer = null;
// İzleyici/TV/organizatör panelinin tazelenme aralığı. Skoru giren tablet
// bundan ETKİLENMEZ (board:state + match:update ile anlık). Spectator bir maça
// girince o maç da match:update ile anlık yenilenir; bu debounce yalnızca genel
// bracket/klasman listesinin tazelenme sıklığını belirler.
// Env ile ayarlanabilir (Render'da kod değişikliği gerekmez). ~750ms üstünde
// TV'de canlı skor aynası gözle görülür gecikir, CPU kazancı ise ihmal edilebilir.
const BROADCAST_DEBOUNCE_MS = Math.max(0, parseInt(process.env.BROADCAST_DEBOUNCE_MS || '500', 10) || 500);
// Tüm endpoint'ler bunu çağırır. Burst'ler tek yayına coalesce edilir.
function scheduleBroadcast() {
  if (_broadcastTimer) return; // zaten planlandı, biriktir
  _broadcastTimer = setTimeout(() => {
    _broadcastTimer = null;
    flushBroadcast();
  }, BROADCAST_DEBOUNCE_MS);
}

// Report (entry başına agregat istatistik) en pahalı sorgu ve yalnızca bir
// maç/leg bitince anlamlı değişir — visit ortasında değil. 1.5sn TTL cache
// ile atış başına yeniden hesaplamayı engelliyoruz. İstemci şekli değişmez.
const _reportCache = new Map(); // tournamentId -> { at, report }
const REPORT_TTL_MS = 1500;
function cachedReport(tournamentId) {
  const now = Date.now();
  const c = _reportCache.get(tournamentId);
  if (c && now - c.at < REPORT_TTL_MS) return c.report;
  const report = db.tournamentPlayerReport(tournamentId);
  _reportCache.set(tournamentId, { at: now, report });
  return report;
}
// Süresi geçmiş rapor önbelleklerini temizle (eskiden hiç silinmiyordu).
setInterval(() => {
  const now = Date.now();
  for (const [k, c] of _reportCache) if (now - c.at > REPORT_TTL_MS * 4) _reportCache.delete(k);
}, 60 * 1000).unref();

// ---- Hafif snapshot + turnuva arşivi (Ara 2026) ----
// Canlı yayına yalnız devam eden / taslak / son 12 saatte biten turnuvalar TAM
// gider. Daha eski bitmiş turnuvalar "hafif" gider (ad, aşamalar, özet); detayı
// tıklanınca /api/tournaments/:id/full ile arşivden gelir. Veri SİLİNMEZ.
// Acil geri dönüş: Render env SNAPSHOT_LIGHT_FINISHED=0 → eski davranış.
const LIGHT_FINISHED = process.env.SNAPSHOT_LIGHT_FINISHED !== '0';
const LIGHT_AFTER_MS = 12 * 60 * 60 * 1000;
function _tsMs(x) { if (!x) return 0; const v = Date.parse(String(x).replace(' ', 'T') + (String(x).includes('Z') ? '' : 'Z')); return isNaN(v) ? 0 : v; }
function _entryLbl(e) {
  if (!e) return null;
  const n = (p) => (p && (p.nickname || p.name)) || '?';
  return e.player2 ? `${n(e.player1)} / ${n(e.player2)}` : n(e.player1);
}
function buildTournamentPayload(tid) {
  return {
    stages: db.stagesForTournament(tid),
    matches: db.matchesForTournament(tid),
    entries: db.entriesForTournament(tid),
    report: db.tournamentPlayerReport(tid),
    avg3ByEntry: db.avg3ByEntry(tid),
  };
}
function buildTournamentSummary(p) {
  const matches = p.matches || [];
  const fm = matches.filter(m => m.bracket === 'final' && m.status === 'finished')
    .sort((x, y) => (y.is_reset_final || 0) - (x.is_reset_final || 0))[0];
  let champion = null;
  if (fm && fm.winner_entry_id) {
    const e = (p.entries || []).find(x => x.id === fm.winner_entry_id);
    champion = _entryLbl(e);
  }
  return {
    champion,
    entry_count: (p.entries || []).length,
    finished_matches: matches.filter(m => m.status === 'finished' && m.entry1_id && m.entry2_id).length,
    last_finished: matches.reduce((a, m) => (m.finished_at && m.finished_at > a ? m.finished_at : a), ''),
  };
}
// Arşivi gerekiyorsa (yoksa / veri değiştiyse) yeniden kurar. wantPayload=false
// iken yalnız özet döner (yayın yolu — büyük payload okunmaz).
function ensureArchive(tid, fp, wantPayload) {
  if (fp == null) { const f = db.tournamentFingerprints([tid]).get(tid); fp = f ? f.fp : ''; }
  const row = wantPayload ? db.archivePayload(tid) : db.archiveMeta(tid);
  if (row && row.fingerprint === fp) {
    if (wantPayload) return { payload: JSON.parse(row.payload_json) };
    return { summary: JSON.parse(row.summary_json || '{}') };
  }
  const payload = buildTournamentPayload(tid);
  const summary = buildTournamentSummary(payload);
  db.saveArchive(tid, fp, JSON.stringify(summary), JSON.stringify(payload));
  return { payload, summary };
}
// Tam turnuva nesnesi: bitmişse arşivden, değilse canlı.
function fullTournament(t) {
  if (t.status === 'finished') {
    try { return { ...t, ...ensureArchive(t.id, null, true).payload }; } catch (e) { console.error('[archive]', e.message); }
  }
  return { ...t, stages: db.stagesForTournament(t.id), matches: db.matchesForTournament(t.id),
    entries: db.entriesForTournament(t.id), report: cachedReport(t.id), avg3ByEntry: db.avg3ByEntry(t.id) };
}

function getSnapshot(userId = null) {
  const ts = db.allTournaments(userId);
  const now = Date.now();
  const fin = LIGHT_FINISHED ? ts.filter(t => t.status === 'finished') : [];
  let fps = new Map();
  try { fps = fin.length ? db.tournamentFingerprints(fin.map(t => t.id)) : new Map(); } catch (e) { console.error('[snapshot fp]', e.message); }
  return {
    players: db.allPlayers(userId),
    tournaments: ts.map(t => {
      const f = fps.get(t.id);
      if (f && f.lastFinished && now - _tsMs(f.lastFinished) > LIGHT_AFTER_MS) {
        try {
          const a = ensureArchive(t.id, f.fp, false);
          return { ...t, light: true, stages: db.stagesForTournament(t.id), matches: [], entries: [], report: [], summary: a.summary };
        } catch (e) { console.error('[snapshot light]', e.message); }
      }
      return {
        ...t,
        stages: db.stagesForTournament(t.id),
        matches: db.matchesForTournament(t.id),
        entries: db.entriesForTournament(t.id),
        // Klasman için entry başına agregat istatistikler (3-ok ort, leg, 180 vs.)
        report: t.status !== 'draft' ? cachedReport(t.id) : [],
      };
    }),
    boards: db.allBoards(userId).map(b => ({
      ...b,
      currentMatch: b.current_match_id ? db.matchById(b.current_match_id) : null,
    })),
    activeMatches: db.activeMatches(userId),
  };
}

// TABLET (board) için HAFİF snapshot — büyük paketi tablete göndermemek için.
// board.js `state` yayınından yalnız `boards` + turnuvaların (isim/durum/game_mode/
// entries) alanlarını kullanıyor; `matches`, `report`, `stages`, `players` HİÇ
// kullanılmıyor — bunlar 512 kişilik turnuvada paketin ağır kısmı (511 maç + entry
// başı rapor). Bir tablet belirli bir board'a abone olunca (board:subscribe) her
// atışta bu şişkin paketi indirip çöpe atıyordu; artık ona sadece bu ince sürüm gider.
// Skoru giren tablet zaten `board:state` + `match:update` ile anlık güncelleniyor,
// bu değişiklikten etkilenmez. NOT: `entries` korunuyor — skorer dropdown'ı (board.js
// renderMatch) için gerekli. Tam snapshot (organizatör/izleyici/TV) değişmedi.
function getBoardSnapshot(userId = null) {
  return {
    players: [],
    tournaments: db.allTournaments(userId).map(t => ({
      ...t,
      entries: db.entriesForTournament(t.id),
      // board.js renderPostMatch "SONRAKİ MAÇ var mı?" kararı için t.matches'e
      // bakıyor. Hafif snapshot'ta tüm maçları göndermiyoruz; sadece bu karara
      // yeten MİNİMAL listeyi (bitmemiş + iki oyuncusu belli maçlar, 4 alan)
      // koyuyoruz. Aksi halde tablet, maç bitince "SONRAKİ MAÇ" yerine
      // "Turnuva tamamlandı / Board'u serbest bırak" ekranını gösteriyordu.
      matches: db.matchesForTournament(t.id)
        .filter(mm => mm.status !== 'finished' && mm.entry1_id && mm.entry2_id)
        .map(mm => ({ id: mm.id, status: mm.status, entry1_id: mm.entry1_id, entry2_id: mm.entry2_id })),
    })),
    boards: db.allBoards(userId).map(b => ({
      ...b,
      currentMatch: b.current_match_id ? db.matchById(b.current_match_id) : null,
    })),
    activeMatches: [],
  };
}

// --- REST API ---

// Players
app.get('/api/players', (req, res) => {
  const uid = req.user ? req.user.id : null;
  res.json(db.allPlayers(uid));
});
app.post('/api/players', auth.requireAuth, (req, res) => {
  const { name, nickname } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'İsim gerekli' });
  const trimmed = name.trim();
  // Aynı kullanıcıya ait aynı isimde oyuncu varsa engelle (büyük/küçük harf farkı yok)
  const existing = db.allPlayers(req.user.id);
  const dupe = existing.find(p => p.name.toLowerCase() === trimmed.toLowerCase());
  if (dupe) return res.status(400).json({ error: `"${trimmed}" isimli oyuncu zaten mevcut` });
  const p = db.createPlayer(trimmed, nickname?.trim() || null, req.user.id);
  scheduleBroadcast();
  res.json(p);
});
app.delete('/api/players/:id', auth.requireAuth, (req, res) => {
  const p = db.playerById(+req.params.id);
  if (p && p.user_id && p.user_id !== req.user.id) {
    return res.status(403).json({ error: 'Yetkiniz yok' });
  }
  const active = db.playerActiveTournament(+req.params.id);
  if (active) {
    return res.status(409).json({
      error: `Aktif turnuvada (${active.tournament_name}) yer alıyor`,
      active: true,
    });
  }
  db.deletePlayer(+req.params.id);
  scheduleBroadcast();
  res.json({ ok: true });
});

// Boards
app.get('/api/boards', (req, res) => {
  const uid = req.user ? req.user.id : null;
  res.json(db.allBoards(uid));
});
app.post('/api/boards', auth.requireAuth, (req, res) => {
  const { name, tournament_id } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Board ismi gerekli' });
  let tid = null;
  if (tournament_id != null && tournament_id !== '') {
    const t = db.tournamentById(+tournament_id);
    if (!t || (t.user_id && t.user_id !== req.user.id)) {
      return res.status(403).json({ error: 'Geçersiz turnuva' });
    }
    tid = +tournament_id;
  }
  const b = db.createBoard(name.trim(), req.user.id, tid);
  scheduleBroadcast();
  res.json(b);
});
app.patch('/api/boards/:id', auth.requireAuth, (req, res) => {
  const b = db.boardById(+req.params.id);
  if (!b) return res.status(404).json({ error: 'Board bulunamadı' });
  if (b.user_id && b.user_id !== req.user.id) {
    return res.status(403).json({ error: 'Yetkiniz yok' });
  }
  let changedTournament = false;
  if ('tournament_id' in (req.body || {})) {
    let tid = null;
    if (req.body.tournament_id != null && req.body.tournament_id !== '') {
      const t = db.tournamentById(+req.body.tournament_id);
      if (!t || (t.user_id && t.user_id !== req.user.id)) {
        return res.status(403).json({ error: 'Geçersiz turnuva' });
      }
      tid = +req.body.tournament_id;
    }
    // Board FARKLI bir turnuvaya (veya boşa) taşınıyorsa, üzerinde kalan eski
    // maç referansını temizle. Aksi halde eski turnuvanın maçı yeni turnuvada
    // seçilen tablette görünmeye devam eder (tab başka turnuvanın maçını gösterir bug'ı).
    const oldTid = b.tournament_id || null;
    // Board'da CANLI maç varsa maçı bölme: board yeni turnuvaya işaretlenir ama tablet
    // mevcut maçı bitirene kadar onda kalır; maç bitip "sonraki" denince yeni turnuvadan maç alır.
    let liveKeep = false;
    if (oldTid !== tid && b.current_match_id) {
      const cur = db.matchById(b.current_match_id);
      if (cur && cur.status === 'live') liveKeep = true;
    }
    if (oldTid !== tid && b.current_match_id && !liveKeep) {
      try {
        const old = db.matchById(b.current_match_id);
        // Eski maç hâlâ bu board'a bağlı + henüz başlamamış (ready) ise havuza geri
        // döndür — eski turnuvada başka boş tablete yeniden atanabilsin. Canlı (live)
        // maça DOKUNMA (skoru var); sadece board'un işaretçisini boşaltmakla yetin.
        if (old && old.board_id === b.id && old.status === 'ready') {
          db.updateMatch(old.id, { board_id: null });
        }
      } catch (e) { console.warn('[patch board] eski maç serbest bırakma:', e.message); }
      // Board'u boşalt (current_match_id=NULL, status=idle)
      db.setBoardMatch(b.id, null);
    }
    db.setBoardTournament(b.id, tid);
    resumeOrphanLiveMatch(b.id);
    changedTournament = true;
  }
  // Board yeni bir turnuvaya baglandiysa scheduler'i tetikle — aksi halde
  // 'ready' bekleyen maçlar tablete düşmez (eski bug).
  if (changedTournament) {
    try { scheduler.assignPendingMatches(io, req.user.id); } catch (e) { console.warn('[patch board] scheduler:', e.message); }
  }
  scheduleBroadcast();
  res.json({ ok: true });
});
app.delete('/api/boards/:id', auth.requireAuth, (req, res) => {
  const b = db.boardById(+req.params.id);
  if (b && b.user_id && b.user_id !== req.user.id) {
    return res.status(403).json({ error: 'Yetkiniz yok' });
  }
  db.deleteBoard(+req.params.id);
  // Board silinince o board'a atanmis mac (varsa) board_id=NULL'a cekildi.
  // Hemen scheduler'i tetikle ki bos kalan baska tablete yeniden atansin.
  scheduler.assignPendingMatches(io, req.user.id);
  scheduleBroadcast();
  res.json({ ok: true });
});

// Tournaments
app.get('/api/tournaments', (req, res) => {
  const uid = req.user ? req.user.id : null;
  res.json(db.allTournaments(uid));
});

// Herkese açık — running + son 7 gün içi finished turnuvalar
app.get('/api/tournaments/public', (req, res) => {
  // Bu uç ASLA hata dönmemeli: izleyici ekranı her koşulda turnuvaları görmeli.
  try {
    return res.json(db.publicRunningTournaments());
  } catch (e) {
    console.error('GET /api/tournaments/public (ana sorgu):', e.message);
  }
  try {
    return res.json(db.publicTournamentsFallback());
  } catch (e) {
    console.error('GET /api/tournaments/public (yedek sorgu):', e.message);
    return res.json([]);
  }
});

// Organizatör: turnuvayı izleyici listesinden gizle
app.patch('/api/tournaments/:id/hide-public', auth.requireAuth, (req, res) => {
  db.setTournamentHiddenFromPublic(+req.params.id, req.session.userId);
  scheduleBroadcast();
  res.json({ ok: true });
});
app.post('/api/tournaments', auth.requireOrganizer, (req, res) => {
  try {
    const b = req.body || {};
    const reg = b.registration && typeof b.registration === 'object' ? b.registration : null;
    const t = tournament.createTournament({
      ...b, user_id: req.user.id,
      entries: Array.isArray(b.entries) ? b.entries : [],
      allow_empty: !!reg,
    });
    // Full Board modları: 10-11 tercihini turnuva config_json'una kaydet (tabletler buna uyar)
    if (b.game_mode === 'cricket_fb_cezali' || b.game_mode === 'cricket_fb_karambol') {
      let inc = true;
      try { const c = typeof b.config_json === 'string' ? JSON.parse(b.config_json) : (b.config_json || {}); if (c && c.include_low === false) inc = false; } catch {}
      let cfg = {};
      try { const row = db.db.prepare('SELECT config_json FROM tournaments WHERE id = ?').get(t.id); cfg = row?.config_json ? JSON.parse(row.config_json) : {}; } catch {}
      cfg.include_low = inc;
      db.db.prepare('UPDATE tournaments SET config_json = ? WHERE id = ?').run(JSON.stringify(cfg), t.id);
      t.config_json = JSON.stringify(cfg);
    }
    // Online kayıtlı turnuva: etkinlik ayarlarını hemen aç (dummy katılımcı gerekmez)
    if (reg) {
      const toInt = v => (v === '' || v == null ? null : (Number.isFinite(+v) && +v > 0 ? +v : null));
      const toStr = v => { const x = (v == null ? '' : String(v)).trim(); return x ? x.slice(0, 2000) : null; };
      db.upsertEventSettings(t.id, {
        reg_enabled: 1,
        checkin_enabled: reg.checkin_enabled ? 1 : 0,
        stats_to_profile: reg.stats_to_profile ? 1 : 0,
        capacity: toInt(reg.capacity),
        event_date: toStr(reg.event_date),
        reg_deadline: toStr(reg.reg_deadline),
        checkin_time: toStr(reg.checkin_time),
      });
    }
    scheduleBroadcast();
    res.json(t);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.post('/api/tournaments/:id/start', auth.requireOrganizer, (req, res) => {
  try {
    const t = db.tournamentById(+req.params.id);
    if (t && t.user_id && t.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Yetkiniz yok' });
    }
    // Sonradan (kayıt onayı sonrası) elle kurulan gruplar oyuncu-kimliğiyle saklanır;
    // başlatmadan önce motorun beklediği pozisyon index'lerine çevrilir.
    if (t && t.status === 'draft') {
      const st0 = db.stagesForTournament(t.id)[0];
      let cfg = {}; try { cfg = st0 && st0.config_json ? JSON.parse(st0.config_json) : {}; } catch (_) {}
      if (st0 && Array.isArray(cfg.groups_entry_ids) && cfg.groups_entry_ids.length) {
        const ids = db.entriesForTournament(t.id).map(e => e.id);
        const pos = new Map(ids.map((id, i) => [id, i]));
        const flat = cfg.groups_entry_ids.flat();
        if (flat.length !== ids.length || flat.some(id => !pos.has(id))) {
          return res.status(400).json({ error: 'Katılımcı listesi grup kurulumundan sonra değişti — "🧩 Grupları Düzenle" ile grupları yeniden kaydedin.' });
        }
        cfg.groups = cfg.groups_entry_ids.map(g => g.map(id => pos.get(id)));
        db.setStageConfig(st0.id, cfg);
      }
    }
    tournament.startTournament(+req.params.id);
    // "Braketi Kur": body.hold → braket kurulur ama tabletlere gönderilmez (Ekim 2026)
    if (req.body && req.body.hold) db.setTournamentConfigKey(+req.params.id, 'dispatch_hold', true);
    scheduler.assignPendingMatches(io, req.user.id);
    scheduleBroadcast();
    res.json({ ok: true, hold: !!(req.body && req.body.hold) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Turnuva sahipliği kontrolü (yeni uçlar için ortak)
function ownTournament(req, res) {
  const t = db.tournamentById(+req.params.id);
  if (!t) { res.status(404).json({ error: 'Turnuva bulunamadı' }); return null; }
  if (t.user_id && t.user_id !== req.user.id) { res.status(403).json({ error: 'Yetkiniz yok' }); return null; }
  return t;
}

// Bir turnuvanın board'larını boşalt + tabletlere bekleme ekranı yayınla
function releaseTournamentBoards(userId, tid) {
  const boards = db.clearTournamentBoards(userId, tid) || [];
  for (const b of boards) {
    io.to(`board:${b.id}`).emit('board:state', { board: db.boardById(b.id), match: null });
  }
}

// "Tabletlere Gönder – Başlat": beklemedeki turnuvanın maçlarını board'lara dağıt
app.post('/api/tournaments/:id/dispatch', auth.requireOrganizer, (req, res) => {
  try {
    const t = ownTournament(req, res); if (!t) return;
    if (t.status !== 'running') return res.status(400).json({ error: 'Önce braketi kurun' });
    db.setTournamentConfigKey(t.id, 'dispatch_hold', undefined);
    scheduler.assignPendingMatches(io, req.user.id);
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Taslağa geri dönülebilir mi? (buton görünürlüğü için)
app.get('/api/tournaments/:id/revert-check', auth.requireOrganizer, (req, res) => {
  const t = ownTournament(req, res); if (!t) return;
  const r = tournament.revertCheck(t.id);
  res.json({ ok: r.ok, error: r.error || null, hold: db.tournamentDispatchHold(t.id) });
});

// Taslağa geri dön: hiç oynanmamış turnuvanın maçlarını sil, draft'a al
app.post('/api/tournaments/:id/revert-to-draft', auth.requireOrganizer, (req, res) => {
  try {
    const t = ownTournament(req, res); if (!t) return;
    const r = tournament.revertToDraft(t.id);
    releaseTournamentBoards(req.user.id, t.id);
    scheduleBroadcast();
    res.json(r);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Lig round'unu geri al: hiç oynanmamışsa round turnuvasını sil, round'u "oynanabilir"e döndür
app.post('/api/competitions/:id/rounds/:roundNumber/unstart', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const roundNumber = +req.params.roundNumber;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    const rd = (db.leagueSchedule(compId) || []).find(r => r.round_number === roundNumber);
    if (!rd || !rd.tournament_id) return res.status(400).json({ error: 'Bu round başlatılmamış' });
    if (rd.results_recorded) return res.status(400).json({ error: 'Round sonuçları klasmana işlenmiş — geri alınamaz' });
    const chk = tournament.revertCheck(rd.tournament_id);
    if (!chk.ok) return res.status(400).json({ error: chk.error });
    releaseTournamentBoards(userId, rd.tournament_id);
    db.db.prepare('UPDATE league_schedule SET tournament_id = NULL WHERE competition_id = ? AND round_number = ?')
      .run(compId, roundNumber);
    db.deleteTournament(rd.tournament_id);
    scheduler.assignPendingMatches(io, userId);
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    console.error('POST rounds/:rn/unstart:', e);
    res.status(400).json({ error: e.message });
  }
});

// Grup aşaması bittikten sonra organizatör üst turu (tek/çift eleme) elle başlatır.
app.post('/api/tournaments/:id/advance-stage', auth.requireOrganizer, (req, res) => {
  try {
    const t = db.tournamentById(+req.params.id);
    if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
    if (t.user_id && t.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Yetkiniz yok' });
    }
    const override = Array.isArray(req.body?.qualifiers) ? req.body.qualifiers : null;
    const result = tournament.advanceStage(+req.params.id, override);
    scheduler.assignPendingMatches(io, req.user.id);
    scheduleBroadcast();
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
// Turnuva ayarlarını güncelle — sadece draft durumunda
app.patch('/api/tournaments/:id', auth.requireAuth, (req, res) => {
  try {
    const t = db.tournamentById(+req.params.id);
    if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
    if (t.user_id !== req.user.id) return res.status(403).json({ error: 'Yetkisiz' });
    if (t.status !== 'draft') return res.status(400).json({ error: 'Sadece taslak turnuvalar düzenlenebilir' });
    const { name, game_mode, legs_to_win, sets_to_win } = req.body;
    db.updateTournament(t.id, { name, game_mode, legs_to_win, sets_to_win });
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Turnuva etkinlik / kayıt ayarları — oku (Dilim D)
app.get('/api/tournaments/:id/event-settings', auth.requireAuth, (req, res) => {
  const t = db.tournamentById(+req.params.id);
  if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
  if (t.user_id !== req.user.id) return res.status(403).json({ error: 'Yetkisiz' });
  res.json({ settings: db.eventSettings(t.id) });
});
// Turnuva etkinlik / kayıt ayarları — kaydet (Dilim D)
app.put('/api/tournaments/:id/event-settings', auth.requireOrganizer, (req, res) => {
  const t = db.tournamentById(+req.params.id);
  if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
  if (t.user_id !== req.user.id) return res.status(403).json({ error: 'Yetkisiz' });
  const b = req.body || {};
  const toBool = v => (v ? 1 : 0);
  const toInt = v => (v === '' || v == null ? null : (Number.isFinite(+v) ? +v : null));
  const toStr = v => { const s = (v == null ? '' : String(v)).trim(); return s ? s.slice(0, 2000) : null; };
  const fields = {
    reg_enabled: toBool(b.reg_enabled),
    checkin_enabled: toBool(b.checkin_enabled),
    stats_to_profile: toBool(b.stats_to_profile),
    category: toStr(b.category),
    capacity: toInt(b.capacity),
    reg_deadline: toStr(b.reg_deadline),
    checkin_time: toStr(b.checkin_time),
    event_date: toStr(b.event_date),
    description: toStr(b.description),
  };
  res.json({ ok: true, settings: db.upsertEventSettings(t.id, fields) });
});

// --- Online kayıt / yedek liste (Dilim E) ---
// Gelecek turnuvalar (online kayıt açık) — herkese açık, giriş yapanın durumu işaretlenir
app.get('/api/public/upcoming-tournaments', auth.optionalAuth, (req, res) => {
  const list = db.upcomingTournaments();
  const uid = req.user && req.user.id;
  if (uid) {
    for (const t of list) {
      const r = db.registrationByUser(t.id, uid);
      t.my_status = r ? r.status : null;
    }
  }
  res.json({ tournaments: list });
});
// Turnuvanın katılımcı listesi — herkese açık (yalnızca ad + durum)
app.get('/api/public/tournament/:id/participants', (req, res) => {
  const t = db.tournamentById(+req.params.id);
  if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
  const rows = db.registrationsForTournament(t.id)
    .filter(r => ['registered', 'waitlisted', 'checked_in', 'confirmed'].includes(r.status))
    .map(r => ({ name: r.user_name || 'Oyuncu', status: r.status }));
  res.json({ participants: rows });
});
// Sezon oturumunun katılımcı listesi — herkese açık (yalnızca ad + durum)
app.get('/api/public/session/:sid/participants', (req, res) => {
  const s = db.sessionById(+req.params.sid);
  if (!s) return res.status(404).json({ error: 'Oturum bulunamadı' });
  const rows = db.sessionRegistrations(s.id)
    .filter(r => ['registered', 'waitlisted', 'checked_in', 'confirmed'].includes(r.status))
    .map(r => ({ name: r.user_name || 'Oyuncu', status: r.status }));
  res.json({ participants: rows });
});
// Turnuvaya kayıt ol
app.post('/api/tournaments/:id/register', auth.requireAuth, (req, res) => {
  const t = db.tournamentById(+req.params.id);
  if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
  if (t.status === 'finished') return res.status(400).json({ error: 'Turnuva sona ermiş' });
  const es = db.eventSettings(t.id);
  if (!es || !es.reg_enabled) return res.status(400).json({ error: 'Bu turnuvada online kayıt kapalı' });
  if (es.reg_deadline) {
    // Saat verilmişse o saat, yoksa gün sonu — Türkiye saatiyle (sunucu UTC'de çalışır)
    const dl = String(es.reg_deadline);
    const deadline = new Date(dl.includes('T') ? dl.slice(0, 16) + ':00+03:00' : dl + 'T23:59:59+03:00');
    if (!isNaN(deadline) && Date.now() > deadline.getTime()) {
      return res.status(400).json({ error: 'Kayıt süresi sona erdi' });
    }
  }
  const reg = db.createRegistration(t.id, req.user.id, es.capacity);
  res.json({ ok: true, status: reg.status });
});
// Kayıt iptal
app.post('/api/tournaments/:id/withdraw', auth.requireAuth, (req, res) => {
  const t = db.tournamentById(+req.params.id);
  if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
  const es = db.eventSettings(t.id);
  const r = db.withdrawRegistration(t.id, req.user.id, es ? es.capacity : null);
  if (!r.ok) return res.status(400).json({ error: 'Aktif kaydınız yok' });
  res.json({ ok: true });
});
// Turnuvalarım — kullanıcının kendi kayıtları
app.get('/api/my-registrations', auth.requireAuth, (req, res) => {
  res.json({ registrations: db.registrationsForUser(req.user.id) });
});
// --- Sezon oturumu online kaydı: katılımcı tarafı (Dilim 3) ---
// Kayıt açık sezon oturumları (Gelecek Turnuvalar listesine eklenir)
app.get('/api/public/upcoming-sessions', auth.optionalAuth, (req, res) => {
  const list = db.openSessionRegistrations();
  const uid = req.user && req.user.id;
  if (uid) {
    for (const s of list) {
      const r = db.sessionRegistrationByUser(s.session_id, uid);
      s.my_status = r ? r.status : null;
    }
  }
  res.json({ sessions: list });
});
// Sezon oturumuna kayıt ol
app.post('/api/sessions/:sid/register', auth.requireAuth, (req, res) => {
  const s = db.sessionById(+req.params.sid);
  if (!s) return res.status(404).json({ error: 'Oturum bulunamadı' });
  if (!s.reg_enabled || s.reg_status !== 'open') {
    return res.status(400).json({ error: 'Bu oturumda kayıt kapalı' });
  }
  const reg = db.createSessionRegistration(s.id, s.competition_id, req.user.id, s.capacity);
  res.json({ ok: true, status: reg.status });
});
// Sezon oturumu kaydını iptal et
app.post('/api/sessions/:sid/withdraw', auth.requireAuth, (req, res) => {
  const s = db.sessionById(+req.params.sid);
  if (!s) return res.status(404).json({ error: 'Oturum bulunamadı' });
  const r = db.withdrawSessionRegistration(s.id, req.user.id, s.capacity);
  if (!r.ok) return res.status(400).json({ error: 'Aktif kaydınız yok' });
  res.json({ ok: true });
});
// Turnuvalarım — kullanıcının sezon oturumu kayıtları
app.get('/api/my-session-registrations', auth.requireAuth, (req, res) => {
  res.json({ registrations: db.sessionRegistrationsForUser(req.user.id) });
});

// Katılımcı kariyer profili (Dilim G) — yalnızca istatistik açık turnuvalar
// Anasayfa "Merhaba" şeridi için tek, hafif özet (Ekim 2026)
app.get('/api/home-summary', auth.requireAuth, (req, res) => {
  try {
    const u = req.user;
    const isOrg = u.role === 'admin' || u.organizer_status === 'approved';
    const out = { is_organizer: isOrg, organizer_status: u.organizer_status || 'none', tournaments: [], registrations: [], open: [], profile: null };
    if (isOrg) {
      const rows = db.db.prepare(
        `SELECT t.*, es.reg_enabled, es.event_date, es.capacity,
           (SELECT COUNT(*) FROM matches m WHERE m.tournament_id = t.id AND (m.status != 'finished' OR (m.entry1_id IS NOT NULL AND m.entry2_id IS NOT NULL))) AS total_matches,
           (SELECT COUNT(*) FROM matches m WHERE m.tournament_id = t.id AND m.status = 'finished' AND m.entry1_id IS NOT NULL AND m.entry2_id IS NOT NULL) AS done_matches,
           (SELECT COUNT(*) FROM boards b WHERE b.tournament_id = t.id) AS boards,
           (SELECT COUNT(*) FROM entries e WHERE e.tournament_id = t.id) AS entries
         FROM tournaments t LEFT JOIN tournament_event_settings es ON es.tournament_id = t.id
         WHERE t.user_id = ? AND t.status != 'finished' AND t.name NOT LIKE '__team_pool_%'
         ORDER BY CASE t.status WHEN 'running' THEN 0 ELSE 1 END, t.id DESC LIMIT 12`).all(u.id);
      out.tournaments = rows.map(t => {
        let hold = false; try { hold = !!(t.config_json && JSON.parse(t.config_json).dispatch_hold); } catch (_) {}
        const kind = t.status === 'running' ? (hold ? 'hold' : 'live') : (t.reg_enabled ? 'reg' : 'draft');
        const o = { id: t.id, name: t.name, kind, done: t.done_matches, total: t.total_matches, boards: t.boards,
          entries: t.entries, event_date: t.event_date, capacity: t.capacity };
        if (kind === 'reg') {
          o.reg_count = db.countRegistrations(t.id, ['registered', 'checked_in', 'confirmed']);
          o.wait_count = db.countRegistrations(t.id, ['waitlisted']);
        }
        return o;
      });
    }
    // Katılımcı tarafı: aktif kayıtlarım (bitmemiş turnuvalar)
    const regs = db.registrationsForUser(u.id).filter(r => r.tournament_status !== 'finished' && !['withdrawn', 'no_show'].includes(r.status));
    out.registrations = regs.map(r => {
      let pos = null;
      if (r.status === 'waitlisted') {
        pos = db.db.prepare(`SELECT COUNT(*) AS n FROM registrations WHERE tournament_id = ? AND status = 'waitlisted'
                               AND (reg_order < ? OR (reg_order = ? AND id < ?))`).get(r.tournament_id, r.reg_order, r.reg_order, r.id).n + 1;
      }
      return { tournament_id: r.tournament_id, name: r.tournament_name, status: r.status, event_date: r.event_date, wait_pos: pos };
    });
    const mine = new Set(out.registrations.map(r => r.tournament_id));
    out.open = db.upcomingTournaments().filter(t => t.status === 'draft' && !mine.has(t.id)
      && (!t.capacity || t.active_count < t.capacity)).slice(0, 3)
      .map(t => ({ id: t.id, name: t.name, event_date: t.event_date, active: t.active_count, capacity: t.capacity, owner: t.owner_name }));
    try { const pr = db.playerCareerProfile(u.id); out.profile = pr && pr.totals; } catch (_) {}
    try {
      out.competitions = db.db.prepare(
        `SELECT DISTINCT c.id, c.name, c.type FROM competitions c
           JOIN competition_players cp ON cp.competition_id = c.id
           JOIN players p ON p.id = cp.player_id
          WHERE p.account_user_id = ? AND c.status = 'running' ORDER BY c.id DESC LIMIT 4`).all(u.id)
        .map(c => {
          const st = db.competitionPlayers(c.id);
          const ids = new Set(db.db.prepare('SELECT id FROM players WHERE account_user_id = ?').all(u.id).map(r => r.id));
          const idx = st.findIndex(x => ids.has(x.player_id));
          return { ...c, players: st.length, position: idx >= 0 ? idx + 1 : null, points: idx >= 0 ? st[idx].total_points : null };
        });
    } catch (_) { out.competitions = []; }
    res.json(out);
  } catch (e) {
    console.error('GET /api/home-summary:', e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/my-profile', auth.requireAuth, (req, res) => {
  res.json(db.playerCareerProfile(req.user.id));
});
// Organizatöre: bir turnuvanın kayıt listesi (sahiplik kontrolü)
app.get('/api/tournaments/:id/registrations', auth.requireAuth, (req, res) => {
  const t = db.tournamentById(+req.params.id);
  if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
  if (t.user_id !== req.user.id) return res.status(403).json({ error: 'Yetkisiz' });
  res.json({ registrations: db.registrationsForTournament(t.id), settings: db.eventSettings(t.id) });
});

// --- Check-in + Confirm (Dilim F) ---
function _ownTournamentOr(req, res) {
  const t = db.tournamentById(+req.params.id);
  if (!t) { res.status(404).json({ error: 'Turnuva bulunamadı' }); return null; }
  if (t.user_id !== req.user.id) { res.status(403).json({ error: 'Yetkisiz' }); return null; }
  return t;
}
// Kayıt durumunu değiştir (check-in / no-show / yedekten asıl listeye vb.)
app.post('/api/tournaments/:id/registrations/:regId/status', auth.requireOrganizer, (req, res) => {
  const t = _ownTournamentOr(req, res); if (!t) return;
  const reg = db.registrationById(+req.params.regId);
  if (!reg || reg.tournament_id !== t.id) return res.status(404).json({ error: 'Kayıt bulunamadı' });
  const allowed = ['registered', 'waitlisted', 'checked_in', 'no_show', 'withdrawn'];
  const status = String((req.body || {}).status || '');
  if (!allowed.includes(status)) return res.status(400).json({ error: 'Geçersiz durum' });
  if (reg.status === 'confirmed') return res.status(400).json({ error: 'Onaylanmış kayıt değiştirilemez' });
  db.setRegistrationStatus(reg.id, status);
  res.json({ ok: true });
});
// Confirm: aktif kayıtları motora aktar (players + entries)
app.post('/api/tournaments/:id/confirm', auth.requireOrganizer, (req, res) => {
  const t = _ownTournamentOr(req, res); if (!t) return;
  if (t.status !== 'draft') return res.status(400).json({ error: 'Sadece taslak turnuvaya katılımcı aktarılabilir' });
  const es = db.eventSettings(t.id);
  const checkinEnabled = !!(es && es.checkin_enabled);
  const result = db.confirmRegistrations(t.id, req.user.id, checkinEnabled);
  scheduleBroadcast();
  res.json({ ok: true, transferred: result.transferred });
});

// Taslak turnuvada tur bazında leg/set (kayıt onayı sonrası katılımcı sayısı belli olunca)
// body: { overrides: { "<stageIndex>": { "final-5": {legs:5}, ... } } }
app.put('/api/tournaments/:id/round-overrides', auth.requireOrganizer, (req, res) => {
  const t = db.tournamentById(+req.params.id);
  if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
  if (t.user_id !== req.user.id) return res.status(403).json({ error: 'Yetkisiz' });
  if (t.status !== 'draft') return res.status(400).json({ error: 'Yalnız taslak turnuvada düzenlenebilir' });
  const ov = (req.body && req.body.overrides) || {};
  const stages = db.stagesForTournament(t.id);
  for (const st of stages) {
    const raw = ov[String(st.stage_index)];
    if (!raw || typeof raw !== 'object') continue;
    const clean = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!/^((winners|losers|final)-\d+|rr)$/.test(k) || !v) continue;
      const o = {};
      if (+v.legs >= 1) o.legs = Math.floor(+v.legs);
      if (+v.sets >= 1) o.sets = Math.floor(+v.sets);
      if (Object.keys(o).length) clean[k] = o;
    }
    let cfg = {}; try { cfg = st.config_json ? JSON.parse(st.config_json) : {}; } catch (_) {}
    cfg.round_overrides = clean;
    db.setStageConfig(st.id, cfg);
  }
  scheduleBroadcast();
  res.json({ ok: true });
});

// Taslak RR turnuvasında grupları elle kur (ör. online kayıt onayından sonra)
// body: { groups: [[entryId, ...], ...] } — her katılımcı tam bir grupta, grup başına ≥2
app.put('/api/tournaments/:id/groups', auth.requireOrganizer, (req, res) => {
  const t = db.tournamentById(+req.params.id);
  if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
  if (t.user_id !== req.user.id) return res.status(403).json({ error: 'Yetkisiz' });
  if (t.status !== 'draft') return res.status(400).json({ error: 'Gruplar yalnız taslak turnuvada düzenlenebilir' });
  const st0 = db.stagesForTournament(t.id)[0];
  if (!st0 || st0.format !== 'round_robin') return res.status(400).json({ error: 'İlk aşama round-robin değil' });
  const groups = Array.isArray(req.body && req.body.groups) ? req.body.groups : null;
  if (!groups || !groups.length) return res.status(400).json({ error: 'Grup bilgisi eksik' });
  const ids = new Set(db.entriesForTournament(t.id).map(e => e.id));
  const clean = groups.map(g => (Array.isArray(g) ? g : []).map(Number));
  const flat = clean.flat();
  if (clean.some(g => g.length < 2)) return res.status(400).json({ error: 'Her grupta en az 2 oyuncu olmalı' });
  if (flat.length !== ids.size || new Set(flat).size !== flat.length || flat.some(id => !ids.has(id))) {
    return res.status(400).json({ error: 'Tüm katılımcılar tam olarak bir gruba atanmalı' });
  }
  let cfg = {}; try { cfg = st0.config_json ? JSON.parse(st0.config_json) : {}; } catch (_) {}
  cfg.groups_entry_ids = clean;
  delete cfg.groups; // başlatırken groups_entry_ids'ten yeniden üretilir
  db.setStageConfig(st0.id, cfg);
  scheduleBroadcast();
  res.json({ ok: true });
});

// Draft turnuvadan katılımcı çıkar — sadece draft durumunda
app.delete('/api/tournaments/:id/entries/:entryId', auth.requireOrganizer, (req, res) => {
  const t = db.tournamentById(+req.params.id);
  if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
  if (t.user_id !== req.user.id) return res.status(403).json({ error: 'Yetkisiz' });
  if (t.status !== 'draft') return res.status(400).json({ error: 'Sadece taslak turnuvadan katılımcı çıkarılabilir' });
  const r = db.removeEntry(t.id, +req.params.entryId);
  if (!r.ok) return res.status(404).json({ error: 'Katılımcı bulunamadı' });
  scheduleBroadcast();
  res.json({ ok: true });
});

// Katılımcı sırasını yeniden düzenle — sadece draft durumunda
app.put('/api/tournaments/:id/entries/reorder', auth.requireOrganizer, (req, res) => {
  try {
    const t = db.tournamentById(+req.params.id);
    if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
    if (t.user_id !== req.user.id) return res.status(403).json({ error: 'Yetkisiz' });
    if (t.status !== 'draft') return res.status(400).json({ error: 'Sadece taslak turnuvalar düzenlenebilir' });
    const { order } = req.body; // entry ID'lerin yeni sıralanmış dizisi
    if (!Array.isArray(order) || order.length === 0) {
      return res.status(400).json({ error: 'Geçersiz sıralama dizisi' });
    }
    db.updateEntrySlots(+req.params.id, order, req.body.seeds);
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/tournaments/:id', auth.requireOrganizer, (req, res) => {
  const t = db.tournamentById(+req.params.id);
  if (t && t.user_id && t.user_id !== req.user.id) {
    return res.status(403).json({ error: 'Yetkiniz yok' });
  }
  db.deleteTournament(+req.params.id);
  scheduleBroadcast();
  res.json({ ok: true });
});

// Turnuva boyunca oyuncu performans raporu
app.get('/api/tournaments/:id/report', (req, res) => {
  const id = +req.params.id;
  const t = db.tournamentById(id);
  if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
  const report = db.tournamentPlayerReport(id);
  res.json({ tournament: t, report });
});

// Match control (from board / tablet)
// Bir maçı /api/matches/:id ile aynı zenginleştirilmiş biçimde döndürür.
// Atış uçları bu nesneyi cevaba ekler → tablet ekranı fetch beklemeden anında çizer.
function enrichMatch(id) {
  const m = db.matchById(id);
  if (!m) return null;
  const t = db.tournamentById(m.tournament_id);
  const stage = db.stageById(m.stage_id);
  const stageMatches = db.matchesForStage(m.stage_id);
  const bracketSize = tournament.computeBracketSize(stage, stageMatches);
  const round_label = tournament.roundLabel(m, { bracketSize, format: stage?.format });
  return {
    ...m,
    throws: db.throwsForMatch(m.id),
    stats: db.statsForMatch(m.id),
    tournament_name: t?.name,
    game_mode: t?.game_mode,
    round_label,
  };
}

app.get('/api/matches/:id', (req, res) => {
  const m = enrichMatch(+req.params.id);
  if (!m) return res.status(404).json({ error: 'Maç bulunamadı' });
  res.json(m);
});

// Maça Başla: ready → live. Opsiyonel: scorer_entry_id override.
app.post('/api/matches/:id/begin', (req, res) => {
  try {
    const id = +req.params.id;
    const m = db.matchById(id);
    if (!m) return res.status(404).json({ error: 'Maç bulunamadı' });
    if (m.status === 'live') return res.json({ ok: true, already: true });
    if (m.status !== 'ready') return res.status(400).json({ error: `Maç ${m.status} durumunda, başlatılamaz` });
    if (!m.entry1_id || !m.entry2_id) return res.status(400).json({ error: 'Oyuncular henüz belli değil' });
    const patch = { status: 'live' };
    if (req.body && req.body.scorer_entry_id !== undefined) {
      patch.scorer_entry_id = req.body.scorer_entry_id || null;
    }
    // İlk atan oyuncu seçimi (1 ya da 2)
    const st = req.body?.starting_turn;
    if (st === 1 || st === 2) {
      patch.current_turn = st;
      patch.starter_slot = st;
    }
    // Doubles: pair içi başlayan oyuncu (1 ya da 2)
    const s1 = req.body?.p1_sub_turn;
    const s2 = req.body?.p2_sub_turn;
    if (s1 === 1 || s1 === 2) patch.p1_sub_turn = s1;
    if (s2 === 1 || s2 === 2) patch.p2_sub_turn = s2;
    // Cricket / FB Cezalı: state'i başlat
    const tour = db.tournamentById(m.tournament_id);
    if (tour?.game_mode === 'cricket' && !m.cricket_state_json) {
      patch.cricket_state_json = JSON.stringify(engine.initCricketState());
    }
    if (tour?.game_mode === 'cricket_fb_cezali' && !m.cricket_state_json) {
      let cfg = {};
      try { cfg = tour.config_json ? JSON.parse(tour.config_json) : {}; } catch {}
      // İstek body'sinde explicit gelirse onu kullan, yoksa tournament config, yoksa true
      // Turnuva ayarı belirleyici (kurulumda sorulur); tablet gönderse bile dikkate alınmaz
      const includeLow = cfg.include_low !== false;
      patch.cricket_state_json = JSON.stringify(engine.initFBCezaliState(includeLow));
    }
    if (tour?.game_mode === 'cricket_fb_karambol' && !m.cricket_state_json) {
      let cfg = {};
      try { cfg = tour.config_json ? JSON.parse(tour.config_json) : {}; } catch {}
      // Turnuva ayarı belirleyici (kurulumda sorulur); tablet gönderse bile dikkate alınmaz
      const includeLow = cfg.include_low !== false;
      patch.cricket_state_json = JSON.stringify(engine.initKarambolState(includeLow));
    }
    db.updateMatch(id, patch);
    if (m.board_id) {
      io.to(`board:${m.board_id}`).emit('board:state', {
        board: db.boardById(m.board_id),
        match: db.matchById(id),
      });
    }
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Cricket/FB/Karambol için son visit öncesi snapshot — GERİ AL için
// Cricket / FB Cezalı / Karambol GERİ: çok seviyeli geri alma.
// cricket_undo_json artık snapshot YIĞINI (dizi); her visit öncesi bir snapshot eklenir,
// her GERİ en sondakini geri yükler (X01'deki Geri Al gibi, leg geçişlerini de geri sarar).
// Eski kayıtlar tek nesne olarak durabilir → tek elemanlı yığın sayılır.
const CRICKET_UNDO_MAX = 200;
function readCricketUndoStack(m) {
  if (!m || !m.cricket_undo_json) return [];
  try {
    const v = JSON.parse(m.cricket_undo_json);
    return Array.isArray(v) ? v : (v && typeof v === 'object' ? [v] : []);
  } catch { return []; }
}
function cricketUndoSnapshot(matchId) {
  const m = db.matchById(matchId);
  if (!m) return;
  let st1 = {}, st2 = {};
  try { st1 = db.getStats(matchId, 1) || {}; st2 = db.getStats(matchId, 2) || {}; } catch {}
  const snap = {
    cricket_state_json: m.cricket_state_json || null,
    current_turn: m.current_turn,
    starter_slot: m.starter_slot,
    p1_legs: m.p1_legs,
    p2_legs: m.p2_legs,
    current_leg: m.current_leg,
    p1_sets: m.p1_sets,
    p2_sets: m.p2_sets,
    current_set: m.current_set,
    status: m.status,
    winner_entry_id: m.winner_entry_id,
    p1_sub_turn: m.p1_sub_turn,
    p2_sub_turn: m.p2_sub_turn,
    stats: {
      1: { legs_won: st1.legs_won || 0, sets_won: st1.sets_won || 0 },
      2: { legs_won: st2.legs_won || 0, sets_won: st2.sets_won || 0 },
    },
  };
  const stack = readCricketUndoStack(m);
  stack.push(snap);
  while (stack.length > CRICKET_UNDO_MAX) stack.shift();
  db.updateMatch(matchId, { cricket_undo_json: JSON.stringify(stack) });
}

// Cricket modları "Son el" özeti: tabletin gönderdiği el özetini (oklar, puan, işaret,
// atan oyuncu) cricket_state_json.last_visit.pX'e yazar. Sadece görüntü içindir; skor
// motoruna etkisi yok. Undo snapshot'ı state'i komple geri yüklediği için GERİ ile uyumlu.
function stampLastVisit(matchId, slot, visit) {
  if (!visit || typeof visit !== 'object' || (slot !== 1 && slot !== 2)) return;
  const m = db.matchById(matchId);
  if (!m || !m.cricket_state_json) return;
  let st; try { st = JSON.parse(m.cricket_state_json); } catch { return; }
  if (!st || typeof st !== 'object') return;
  const toInt = v => { const n = Math.round(+v); return Number.isFinite(n) ? Math.max(0, Math.min(n, 10000)) : 0; };
  st.last_visit = st.last_visit || {};
  st.last_visit[`p${slot}`] = {
    who: String(visit.who || '').slice(0, 40),
    darts: (Array.isArray(visit.darts) ? visit.darts : []).slice(0, 3).map(x => String(x).slice(0, 12)),
    pts: toInt(visit.pts),
    marks: toInt(visit.marks),
  };
  db.updateMatch(matchId, { cricket_state_json: JSON.stringify(st) });
}

// Cricket: bir visit (3 ok) kaydı — hits: {20: 2, 19: 1, ...}
app.post('/api/matches/:id/cricket-throw', (req, res) => {
  try {
    const id = +req.params.id;
    const { playerSlot, hits, clientThrowId } = req.body;
    if (!hits || typeof hits !== 'object') return res.status(400).json({ error: 'hits gerekli' });
    const result = db.applyThrowIdempotent(clientThrowId, id, () => {
      cricketUndoSnapshot(id); // önce snapshot
      const r = engine.recordCricketVisit(id, playerSlot, hits);
      stampLastVisit(id, playerSlot, req.body.visit);
      return r;
    });
    if (result && result.duplicate) { io.emit('match:update', { matchId: id }); scheduleBroadcast(); return res.json({ duplicate: true }); }
    try { backup.triggerBackup(); } catch (_) {}
    const m = db.matchById(id);
    if (m?.board_id) {
      io.to(`board:${m.board_id}`).emit('board:state', {
        board: db.boardById(m.board_id),
        match: m,
      });
    }
    if (result && result.matchFinished) handleMatchFinished(id);
    scheduleBroadcast();
    res.json({ ...result, match: enrichMatch(id) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Cricket Full Board Cezalı: bir visit kaydı — allocation: { marks: {target: count}, score: N }
app.post('/api/matches/:id/fb-cezali-throw', (req, res) => {
  try {
    const id = +req.params.id;
    const { playerSlot, allocation, clientThrowId } = req.body;
    if (!allocation || typeof allocation !== 'object') return res.status(400).json({ error: 'allocation gerekli' });
    const result = db.applyThrowIdempotent(clientThrowId, id, () => {
      cricketUndoSnapshot(id);
      const r = engine.recordFBCezaliVisit(id, playerSlot, allocation);
      stampLastVisit(id, playerSlot, req.body.visit);
      return r;
    });
    if (result && result.duplicate) { io.emit('match:update', { matchId: id }); scheduleBroadcast(); return res.json({ duplicate: true }); }
    try { backup.triggerBackup(); } catch (_) {}
    const m = db.matchById(id);
    if (m?.board_id) {
      io.to(`board:${m.board_id}`).emit('board:state', {
        board: db.boardById(m.board_id),
        match: m,
      });
    }
    if (result && result.matchFinished) handleMatchFinished(id);
    scheduleBroadcast();
    res.json({ ...result, match: enrichMatch(id) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Cricket Full Board Karambol: bir visit kaydı — allocation: { marks: {target: count} }
app.post('/api/matches/:id/karambol-throw', (req, res) => {
  try {
    const id = +req.params.id;
    const { playerSlot, allocation, clientThrowId } = req.body;
    if (!allocation || typeof allocation !== 'object') return res.status(400).json({ error: 'allocation gerekli' });
    const result = db.applyThrowIdempotent(clientThrowId, id, () => {
      cricketUndoSnapshot(id);
      const r = engine.recordKarambolVisit(id, playerSlot, allocation);
      stampLastVisit(id, playerSlot, req.body.visit);
      return r;
    });
    if (result && result.duplicate) { io.emit('match:update', { matchId: id }); scheduleBroadcast(); return res.json({ duplicate: true }); }
    try { backup.triggerBackup(); } catch (_) {}
    const m = db.matchById(id);
    if (m?.board_id) {
      io.to(`board:${m.board_id}`).emit('board:state', {
        board: db.boardById(m.board_id),
        match: m,
      });
    }
    if (result && result.matchFinished) handleMatchFinished(id);
    scheduleBroadcast();
    res.json({ ...result, match: enrichMatch(id) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Cricket/FB/Karambol — son visit'i geri al (snapshot'tan restore)
app.post('/api/matches/:id/cricket-undo', (req, res) => {
  try {
    const id = +req.params.id;
    const m = db.matchById(id);
    if (!m) return res.status(404).json({ error: 'Maç bulunamadı' });
    // Biten maç geri alınmaz (kazanan sonraki maça işlenmiş olabilir — braket bozulur)
    if (m.status !== 'live') return res.status(400).json({ error: 'Maç bitmiş, geri alınamaz' });
    const stack = readCricketUndoStack(m);
    if (!stack.length) return res.status(400).json({ error: 'Geri alınacak visit yok' });
    const snap = stack.pop();
    const patch = {
      cricket_state_json: snap.cricket_state_json,
      current_turn:      snap.current_turn,
      p1_legs:           snap.p1_legs,
      p2_legs:           snap.p2_legs,
      current_leg:       snap.current_leg,
      p1_sets:           snap.p1_sets,
      p2_sets:           snap.p2_sets,
      current_set:       snap.current_set,
      status:            snap.status,
      winner_entry_id:   snap.winner_entry_id,
      p1_sub_turn:       snap.p1_sub_turn,
      p2_sub_turn:       snap.p2_sub_turn,
      cricket_undo_json: stack.length ? JSON.stringify(stack) : null,
    };
    if (snap.starter_slot === 1 || snap.starter_slot === 2) patch.starter_slot = snap.starter_slot;
    db.updateMatch(id, patch);
    // Leg/set geri sarıldıysa istatistikteki legs_won / sets_won da geri alınır
    if (snap.stats) {
      for (const slot of [1, 2]) {
        try {
          const cur = db.getStats(id, slot) || {};
          const want = snap.stats[slot] || {};
          const d = {};
          if ((cur.legs_won || 0) !== (want.legs_won || 0)) d.legs_won = (want.legs_won || 0) - (cur.legs_won || 0);
          if ((cur.sets_won || 0) !== (want.sets_won || 0)) d.sets_won = (want.sets_won || 0) - (cur.sets_won || 0);
          if (Object.keys(d).length) db.updateStats(id, slot, d);
        } catch {}
      }
    }
    const updated = db.matchById(id);
    if (updated?.board_id) {
      io.to(`board:${updated.board_id}`).emit('board:state', {
        board: db.boardById(updated.board_id),
        match: updated,
      });
    }
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Doubles: yeni leg başında her takımdan ilk atan oyuncuyu güncelle.
app.post('/api/matches/:id/set-sub-starters', (req, res) => {
  try {
    const id = +req.params.id;
    const m = db.matchById(id);
    if (!m) return res.status(404).json({ error: 'Maç bulunamadı' });
    if (m.status !== 'live') return res.status(400).json({ error: 'Maç canlı değil' });
    const patch = {};
    const s1 = req.body?.p1_sub_turn;
    const s2 = req.body?.p2_sub_turn;
    if (s1 === 1 || s1 === 2) patch.p1_sub_turn = s1;
    if (s2 === 1 || s2 === 2) patch.p2_sub_turn = s2;
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'Geçersiz değer' });
    db.updateMatch(id, patch);
    if (m.board_id) {
      io.to(`board:${m.board_id}`).emit('board:state', {
        board: db.boardById(m.board_id),
        match: db.matchById(id),
      });
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Sonraki Maç: bitmiş maçı board'dan serbest bırak, scheduler'ı tetikle.
// Tablet endpoint'i — auth gerekmez ama scheduler board'un sahibi için çalışır.
// Bu board'a bağlı kalmış ama board'un göstermediği CANLI maç varsa (ör. board maç
// sırasında başka turnuvaya aktarıldı) board boşken onu geri bağla — yarım maç kaybolmasın.
function resumeOrphanLiveMatch(boardId) {
  try {
    const b = db.boardById(boardId);
    if (!b || b.current_match_id) return false;
    const orphan = db.db.prepare(
      "SELECT id FROM matches WHERE board_id = ? AND status = 'live' ORDER BY id LIMIT 1"
    ).get(boardId);
    if (!orphan) return false;
    db.setBoardMatch(boardId, orphan.id);
    return true;
  } catch (e) { console.warn('[resumeOrphanLiveMatch]', e.message); return false; }
}

app.post('/api/boards/:id/next', (req, res) => {
  try {
    const boardId = +req.params.id;
    const board = db.boardById(boardId);
    if (!board) return res.status(404).json({ error: 'Board bulunamadı' });
    const mid = board.current_match_id;
    if (mid) {
      const m = db.matchById(mid);
      if (m && m.status === 'finished') {
        db.updateMatch(mid, { board_id: null });
        db.setBoardMatch(boardId, null);
      } else if (m && m.status !== 'finished') {
        return res.status(400).json({ error: 'Maç henüz bitmemiş' });
      }
    }
    // Önce bu board'da yarım kalmış canlı maç varsa ona dön; yoksa scheduler yeni maç versin
    if (!resumeOrphanLiveMatch(boardId)) {
      scheduler.assignPendingMatches(io, board.user_id || null);
    }
    const refreshed = db.boardById(boardId);
    io.to(`board:${boardId}`).emit('board:state', {
      board: refreshed,
      match: refreshed.current_match_id ? db.matchById(refreshed.current_match_id) : null,
    });
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Bu board'a takas edilebilecek bekleyen (hazır) maçları listele.
// Geç kalan oyuncu yüzünden atanmış maç başlamazsa, organizatör tablet
// üzerinden aynı turnuvanın başka bir hazır maçını seçip oynatabilir.
app.get('/api/boards/:id/available-matches', (req, res) => {
  try {
    const board = db.boardById(+req.params.id);
    if (!board) return res.status(404).json({ error: 'Board bulunamadı' });
    if (!board.tournament_id) return res.json({ matches: [] });
    const userId = board.user_id || null;
    // Bekleyen TÜM hazır maçlar listelenir. Meşgul oyuncu/hakem filtresi
    // uygulanmaz — organizatör hakemi (yazıcı) ekrandan serbestçe
    // değiştirebildiği için aday listeyi daraltmaya gerek yok.
    const out = db.pendingReadyMatches(userId)
      .filter(m => m.tournament_id === board.tournament_id)
      .filter(m => m.id !== board.current_match_id)
      .filter(m => !m.board_id)               // başka tablete atanmamış
      .filter(m => m.entry1_id && m.entry2_id) // iki oyuncusu da belli
      .map(m => {
        const full = db.matchById(m.id);
        return { id: m.id, round: m.round, match_index: m.match_index,
          entry1: full.entry1, entry2: full.entry2 };
      });
    res.json({ matches: out });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Bu board'da duran maçı seçilen başka bir hazır maçla takas et.
// Eski maç havuza geri döner (board_id=NULL, status 'ready' kalır) ve
// scheduler tarafından başka boş tablete dağıtılabilir.
app.post('/api/boards/:id/swap-match', (req, res) => {
  try {
    const boardId = +req.params.id;
    const board = db.boardById(boardId);
    if (!board) return res.status(404).json({ error: 'Board bulunamadı' });
    const targetId = +req.body.match_id;
    const target = db.matchById(targetId);
    if (!target) return res.status(404).json({ error: 'Maç bulunamadı' });
    if (target.status !== 'ready') return res.status(400).json({ error: 'Maç başlatılabilir durumda değil' });
    if (target.tournament_id !== board.tournament_id) return res.status(400).json({ error: 'Maç bu tabletin turnuvasına ait değil' });
    if (target.board_id && target.board_id !== boardId) return res.status(400).json({ error: 'Maç başka bir tablete atanmış' });

    // Mevcut maçı havuza geri ver (devam eden maç takas edilemez)
    const curId = board.current_match_id;
    if (curId && curId !== targetId) {
      const cur = db.matchById(curId);
      if (cur && cur.status === 'live') return res.status(400).json({ error: 'Devam eden maç takas edilemez' });
      if (cur) db.updateMatch(curId, { board_id: null });
    }
    // Hedef maçı bu board'a ata
    db.updateMatch(targetId, { board_id: boardId });
    db.setBoardMatch(boardId, targetId);

    // Boşalan maçı (varsa) başka boş tablete dağıt
    try { scheduler.assignPendingMatches(io, board.user_id || null); } catch (e) { console.warn('[swap-match] scheduler:', e.message); }

    const refreshed = db.boardById(boardId);
    io.to(`board:${boardId}`).emit('board:state', {
      board: refreshed,
      match: refreshed.current_match_id ? db.matchById(refreshed.current_match_id) : null,
    });
    io.emit('match:assigned', { matchId: targetId, boardId });
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Maçın yazıcı-hakemini değiştir (organizer override)
app.patch('/api/matches/:id/scorer', (req, res) => {
  try {
    const id = +req.params.id;
    const m = db.matchById(id);
    if (!m) return res.status(404).json({ error: 'Maç bulunamadı' });
    const sid = req.body.scorer_entry_id;
    db.updateMatch(id, { scorer_entry_id: sid || null });
    if (m.board_id) {
      io.to(`board:${m.board_id}`).emit('board:state', {
        board: db.boardById(m.board_id),
        match: db.matchById(id),
      });
    }
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Maç bittiğinde ortak işlem: braket ilerletme + board/scheduler (X01 ve cricket modları)
function handleMatchFinished(matchId) {
  const m = db.matchById(matchId);
  // "Kazanan hakemlik": bu board'da biten maçın galibini board'a yaz.
  // /next ile board boşalınca scheduler bunu bir sonraki maçın scorer'ı yapabilir.
  if (m && m.board_id && m.winner_entry_id) {
    try { db.setBoardLastWinner(m.board_id, m.winner_entry_id); } catch (_) {}
  }
  if (m && m.team_phase_match_id) {
    // Takım maçı — ayrı işleyici
    onTeamMatchFinished(matchId, m);
  } else {
    const resetInfo = tournament.onMatchFinished(matchId);
    if (resetInfo && resetInfo.needsResetFinal) {
      // GF bitti, LB kazandı → organizatörden leg sayısı bekle
      io.emit('tournament:reset_needed', {
        tournamentId: resetInfo.tournamentId,
        gfMatchId: resetInfo.gfMatchId,
        defaultLegs: resetInfo.defaultLegs,
      });
    } else {
      const t = m ? db.tournamentById(m.tournament_id) : null;
      if (t && t.status === 'finished') {
        // SADECE biten turnuvanın board'larını serbest bırak — aynı
        // kullanıcının paralel oynayan başka turnuvalarına dokunma.
        const boards = db.clearTournamentBoards(t.user_id, t.id);
        for (const b of boards) {
          io.to(`board:${b.id}`).emit('board:state', { board: { ...b, current_match_id: null, status: 'idle' }, match: null });
        }
        // Boşalan board'lar bekleyen başka turnuvaya yarayabilir.
        scheduler.assignPendingMatches(io, t.user_id || null);
      } else {
        scheduler.assignPendingMatches(io, t?.user_id || null);
      }
    }
  }
}

app.post('/api/matches/:id/throw', (req, res) => {
  try {
    const { playerSlot, score, finishDarts, bust, clientThrowId } = req.body;
    const matchId = +req.params.id;
    // Tablet offline kuyruğu: aynı clientThrowId ikinci kez gelirse (cevap dönerken
    // kopmuş olabilir) atışı TEKRAR uygulama — çift sayma engellenir. clientThrowId
    // yoksa eski davranış (doğrudan recordThrow).
    const result = db.applyThrowIdempotent(clientThrowId, matchId,
      () => engine.recordThrow(matchId, playerSlot, +score, finishDarts ? +finishDarts : null, !!bust));
    // Duplicate ise motor çalışmadı; sadece state'i tazele, tekrar yayınla.
    if (result && result.duplicate) {
      io.emit('match:update', { matchId });
      scheduleBroadcast();
      return res.json({ duplicate: true });
    }
    // Turnuva oynanırken sık yedek: her atışta tetikle (debounce'lu, en fazla ~15dk'da bir).
    try { backup.triggerBackup(); } catch (_) {}
    io.emit('match:update', { matchId });
    if (result.matchFinished) handleMatchFinished(matchId);
    scheduleBroadcast();
    res.json({ ...result, match: enrichMatch(matchId) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Walkover: rakip gelmedi / çekildi — dart atılmadan kazanan belirlenir
// Hükmen (gelmedi) sonucu geri al — yanlışlıkla basıldıysa maç tekrar oynanabilir olur
app.post('/api/matches/:id/reopen', auth.requireOrganizer, (req, res) => {
  try {
    const m = db.matchById(+req.params.id);
    if (!m) return res.status(404).json({ error: 'Maç bulunamadı' });
    const t = db.tournamentById(m.tournament_id);
    if (!t || (t.user_id && t.user_id !== req.user.id)) return res.status(403).json({ error: 'Yetkisiz' });
    db.reopenWalkoverMatch(m.id);
    try { backup.triggerBackup(); } catch (_) {}
    scheduler.assignPendingMatches(io, t.user_id || null);
    for (const b of db.allBoards(t.user_id || null)) {
      io.to(`board:${b.id}`).emit('board:state', { board: b, match: b.current_match_id ? db.matchById(b.current_match_id) : null });
    }
    io.emit('match:update', { matchId: m.id });
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ── Kontrol Paneli (dashboard) uçları — Ekim 2026 ─────────────────────
function ownMatchTournament(req, res) {
  const m = db.matchById(+req.params.id);
  if (!m) { res.status(404).json({ error: 'Maç bulunamadı' }); return null; }
  const t = db.tournamentById(m.tournament_id);
  if (!t || (t.user_id && t.user_id !== req.user.id)) { res.status(403).json({ error: 'Yetkisiz' }); return null; }
  return { m, t };
}
function pushAllBoards(userId) {
  for (const b of db.allBoards(userId || null)) {
    io.to(`board:${b.id}`).emit('board:state', { board: b, match: b.current_match_id ? db.matchById(b.current_match_id) : null });
  }
}

// Biten maçı yeniden aç (yanlış girilen sonucu düzeltmek için)
app.post('/api/matches/:id/reopen-result', auth.requireOrganizer, (req, res) => {
  try {
    const r = ownMatchTournament(req, res); if (!r) return;
    db.reopenFinishedMatch(r.m.id);
    try { backup.triggerBackup(); } catch (_) {}
    scheduler.assignPendingMatches(io, r.t.user_id || null);
    pushAllBoards(r.t.user_id);
    io.emit('match:update', { matchId: r.m.id });
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Turu duraklat: yeni maç ataması durur (devam eden maçlar sürer). Devam = /dispatch
app.post('/api/tournaments/:id/pause', auth.requireOrganizer, (req, res) => {
  const t = ownTournament(req, res); if (!t) return;
  if (t.status !== 'running') return res.status(400).json({ error: 'Turnuva devam etmiyor' });
  db.setTournamentConfigKey(t.id, 'dispatch_hold', true);
  scheduleBroadcast();
  res.json({ ok: true });
});

// Başlamamış maçların leg/set sayısını değiştir. body: {stage_id, bracket, round (null=hepsi), legs, sets}
app.post('/api/tournaments/:id/round-legs', auth.requireOrganizer, (req, res) => {
  try {
    const t = ownTournament(req, res); if (!t) return;
    const { stage_id, bracket } = req.body || {};
    const round = req.body.round == null || req.body.round === '' ? null : +req.body.round;
    const legs = Math.floor(+req.body.legs), sets = Math.max(1, Math.floor(+req.body.sets || 1));
    if (!(legs >= 1)) return res.status(400).json({ error: 'Leg sayısı en az 1 olmalı' });
    const st = db.stageById(+stage_id);
    if (!st || st.tournament_id !== t.id) return res.status(400).json({ error: 'Aşama bulunamadı' });
    if (!['winners', 'losers', 'final', 'rr'].includes(bracket)) return res.status(400).json({ error: 'Geçersiz braket' });
    const n = db.setPendingRoundLegs(t.id, st.id, bracket, round, legs, sets);
    // Aşama config'ine de yaz (sonradan oluşan maçlar, ör. reset final, tutarlı olsun)
    if (round != null || bracket === 'rr') {
      let cfg = {}; try { cfg = st.config_json ? JSON.parse(st.config_json) : {}; } catch (_) {}
      cfg.round_overrides = cfg.round_overrides || {};
      cfg.round_overrides[bracket === 'rr' ? 'rr' : `${bracket}-${round}`] = { legs, sets };
      db.setStageConfig(st.id, cfg);
    }
    pushAllBoards(t.user_id);
    scheduleBroadcast();
    res.json({ ok: true, updated: n });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Oyuncu adını düzelt (her an güvenli; skoru etkilemez)
app.patch('/api/players/:id/name', auth.requireOrganizer, (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  if (!name) return res.status(400).json({ error: 'İsim boş olamaz' });
  const n = db.renamePlayer(+req.params.id, req.user.id, name);
  if (!n) return res.status(404).json({ error: 'Oyuncu bulunamadı' });
  pushAllBoards(req.user.id);
  scheduleBroadcast();
  res.json({ ok: true });
});

app.post('/api/matches/:id/walkover', (req, res) => {
  try {
    const matchId = +req.params.id;
    const { winnerSlot } = req.body; // 1 | 2
    if (winnerSlot !== 1 && winnerSlot !== 2) return res.status(400).json({ error: 'winnerSlot 1 veya 2 olmalı' });
    const m = db.matchById(matchId);
    if (!m) return res.status(404).json({ error: 'Maç bulunamadı' });
    if (m.status === 'finished') return res.status(400).json({ error: 'Maç zaten bitti' });
    // Walkover olarak bitir
    db.walkoverMatch(matchId, winnerSlot);
    try { backup.triggerBackup(); } catch (_) {}
    const updated = db.matchById(matchId);
    if (updated && updated.board_id && updated.winner_entry_id) {
      try { db.setBoardLastWinner(updated.board_id, updated.winner_entry_id); } catch (_) {}
    }
    if (updated && updated.team_phase_match_id) {
      onTeamMatchFinished(matchId, updated);
    } else {
      const resetInfo = tournament.onMatchFinished(matchId);
      if (resetInfo && resetInfo.needsResetFinal) {
        io.emit('tournament:reset_needed', {
          tournamentId: resetInfo.tournamentId,
          gfMatchId: resetInfo.gfMatchId,
          defaultLegs: resetInfo.defaultLegs,
        });
      } else {
        const t = updated ? db.tournamentById(updated.tournament_id) : null;
        if (t && t.status === 'finished') {
          // SADECE biten turnuvanın board'larını serbest bırak — paralel
          // oynayan başka turnuvaların board'larına dokunma.
          const boards = db.clearTournamentBoards(t.user_id, t.id);
          for (const b of boards) {
            io.to(`board:${b.id}`).emit('board:state', { board: { ...b, current_match_id: null, status: 'idle' }, match: null });
          }
          scheduler.assignPendingMatches(io, t.user_id || null);
        } else {
          scheduler.assignPendingMatches(io, t?.user_id || null);
        }
      }
    }
    io.emit('match:update', { matchId });
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Bracket Reset — organizatör leg sayısını seçip onaylayınca reset maçını oluşturur
app.post('/api/tournament/:id/create-reset-final', auth.requireAuth, (req, res) => {
  try {
    const tId = +req.params.id;
    const t = db.tournamentById(tId);
    if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
    if (t.user_id !== req.session.userId) return res.status(403).json({ error: 'Erişim reddedildi' });
    const { gfMatchId, legs_to_win } = req.body;
    if (!gfMatchId) return res.status(400).json({ error: 'gfMatchId gerekli' });
    const legsNum = legs_to_win ? +legs_to_win : null;
    if (legsNum !== null && (isNaN(legsNum) || legsNum < 1 || legsNum > 20)) {
      return res.status(400).json({ error: 'Geçersiz leg sayısı (1-20 arası)' });
    }
    const resetMatch = tournament.createResetFinal(+gfMatchId, legsNum);
    scheduler.assignPendingMatches(io, req.session.userId);
    scheduleBroadcast();
    res.json({ ok: true, matchId: resetMatch.id });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/matches/:id/undo', (req, res) => {
  try {
    const id = +req.params.id;
    if (!db.lastThrow(id)) return res.status(400).json({ error: 'Geri alınacak atış yok', code: 'NO_THROWS' });
    const result = engine.undoLastThrow(id);
    const updated = db.matchById(id);
    if (updated?.board_id) {
      io.to(`board:${updated.board_id}`).emit('board:state', { board: db.boardById(updated.board_id), match: updated });
    }
    scheduleBroadcast();
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Maç başlangıç ekranına dön (Ekim 2026): yanlış oyuncu/ilk atan seçilip başlatıldıysa.
// Yalnız maçta HİÇ atış/visit yokken ve skor 0-0 iken izin verilir → live → ready.
app.post('/api/matches/:id/unbegin', (req, res) => {
  try {
    const id = +req.params.id;
    const m = db.matchById(id);
    if (!m) return res.status(404).json({ error: 'Maç bulunamadı' });
    if (m.status !== 'live') return res.status(400).json({ error: 'Maç canlı değil' });
    if (db.lastThrow(id)) return res.status(400).json({ error: 'Maçta atış var, önce atışları geri alın' });
    if ((m.p1_legs || 0) || (m.p2_legs || 0) || (m.p1_sets || 0) || (m.p2_sets || 0))
      return res.status(400).json({ error: 'Maçta biten leg var, önce geri alın' });
    if (m.cricket_state_json) {
      let st = null;
      try { st = JSON.parse(m.cricket_state_json); } catch {}
      const dirty = st && ((st.p1_score || 0) || (st.p2_score || 0) ||
        Object.values(st.marks || {}).some(v => (v?.p1 || 0) || (v?.p2 || 0)));
      if (dirty) return res.status(400).json({ error: 'Maçta visit var, önce geri alın' });
    }
    db.updateMatch(id, {
      status: 'ready',
      current_turn: 1,
      starter_slot: 1,
      current_leg: 1,
      current_set: 1,
      p1_sub_turn: 1,
      p2_sub_turn: 1,
      cricket_state_json: null,
      cricket_undo_json: null,
    });
    const updated = db.matchById(id);
    if (updated?.board_id) {
      io.to(`board:${updated.board_id}`).emit('board:state', { board: db.boardById(updated.board_id), match: updated });
    }
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Reset — yalnızca giriş yapan organizatörün verisini siler (per-user)
app.post('/api/reset', auth.requireAuth, (req, res) => {
  db.resetAll(req.user.id);
  scheduleBroadcast();
  res.json({ ok: true });
});

// --- Socket.IO ---
// Express session'ı socket handshake'ine bağla — HTTP ile aynı store kullanılıyor.
io.engine.use((req, res, next) => sessionMiddleware(req, res, next));

io.on('connection', (socket) => {
  const sess = socket.request && socket.request.session;
  let uid = sess && sess.userId ? sess.userId : null;
  // Organizatör/yönetici olmayan giriş yapmış kullanıcı (ör. online kayıt olan oyuncu)
  // kendi turnuvası olmadığı için izleyicide boş ekran görüyordu → herkese açık görünüm.
  if (uid) {
    try {
      const u = db.userById(uid);
      const owns = db.db.prepare('SELECT 1 FROM tournaments WHERE user_id = ? LIMIT 1').get(uid);
      if (!u || (u.role !== 'admin' && u.organizer_status !== 'approved' && !owns)) uid = null;
    } catch (_) { uid = null; }
  }
  socket.data = socket.data || {};
  socket.data.userId = uid;

  socket.emit('state', connectSnapshot(uid));

  socket.on('board:subscribe', (boardId) => {
    socket.join(`board:${boardId}`);
    // Bu socket bir tablet: bundan sonra genel yayında hafif snapshot alsın.
    socket.data = socket.data || {};
    socket.data.boardId = +boardId;
    const board = db.boardById(+boardId);
    if (board) socket.emit('board:state', {
      board,
      match: board.current_match_id ? db.matchById(board.current_match_id) : null,
    });
  });
});

// ─── Team Events ────────────────────────────────────────────────────────────

// Tüm takım maçlarını listele
app.get('/api/team-events', auth.requireAuth, (req, res) => {
  const events = db.allTeamEvents(req.session.userId);
  // her event için aşama özetini ekle
  const out = events.map(ev => {
    const phases = db.phasesForEvent(ev.id).map(ph => ({
      ...ph,
      matches: db.matchesForPhase(ph.id),
    }));
    return { ...ev, phases };
  });
  res.json(out);
});

// Yeni takım maçı oluştur
app.post('/api/team-events', auth.requireOrganizer, (req, res) => {
  const { name, team1_name, team2_name, phases } = req.body;
  if (!name || !team1_name || !team2_name) {
    return res.status(400).json({ error: 'name, team1_name, team2_name zorunlu' });
  }
  const ev = db.createTeamEvent({ user_id: req.session.userId, name, team1_name, team2_name });

  // Varsayılan 3 aşamayı oluştur (disabled=0 ile gelebilir)
  const defaultPhases = phases || [
    { phase_type: 'singles', phase_order: 1, enabled: 1, point_value: 1,
      match_count: 0, legs_to_win: 3, sets_to_win: 1, game_mode: '501' },
    { phase_type: 'beer', phase_order: 2, enabled: 1, point_value: 1,
      match_count: 1, legs_to_win: 1, sets_to_win: 1, game_mode: '1001' },
    { phase_type: 'doubles', phase_order: 3, enabled: 0, point_value: 1,
      match_count: 0, legs_to_win: 3, sets_to_win: 1, game_mode: '501' },
  ];
  for (const ph of defaultPhases) {
    db.createTeamPhase({ ...ph, team_event_id: ev.id, user_id: req.session.userId });
  }

  const full = { ...ev, phases: db.phasesForEvent(ev.id).map(ph => ({ ...ph, matches: [] })) };
  io.emit('team:update', full);
  res.json(full);
});

// Tek takım maçı getir
app.get('/api/team-events/:id', auth.requireAuth, (req, res) => {
  const ev = db.teamEventById(+req.params.id);
  if (!ev || ev.user_id !== req.session.userId) return res.status(404).json({ error: 'bulunamadı' });
  const phases = db.phasesForEvent(ev.id).map(ph => ({ ...ph, matches: db.matchesForPhase(ph.id) }));
  res.json({ ...ev, phases });
});

// Takım maçı güncelle (isim, statü vb.)
app.patch('/api/team-events/:id', auth.requireAuth, (req, res) => {
  const ev = db.teamEventById(+req.params.id);
  if (!ev || ev.user_id !== req.session.userId) return res.status(404).json({ error: 'bulunamadı' });
  db.updateTeamEvent(ev.id, req.body);
  const updated = db.teamEventById(ev.id);
  const phases = db.phasesForEvent(ev.id).map(ph => ({ ...ph, matches: db.matchesForPhase(ph.id) }));
  io.emit('team:update', { ...updated, phases });
  res.json({ ...updated, phases });
});

// Takım maçı sil
app.delete('/api/team-events/:id', auth.requireOrganizer, (req, res) => {
  const ev = db.teamEventById(+req.params.id);
  if (!ev || ev.user_id !== req.session.userId) return res.status(404).json({ error: 'bulunamadı' });
  db.deleteTeamEvent(ev.id);
  io.emit('team:deleted', { id: ev.id });
  res.json({ ok: true });
});

// Aşama güncelle (etkin/devre dışı, puan değeri, oyun modu vb.)
app.patch('/api/team-phases/:id', auth.requireAuth, (req, res) => {
  const ph = db.teamPhaseById(+req.params.id);
  if (!ph) return res.status(404).json({ error: 'bulunamadı' });
  const ev = db.teamEventById(ph.team_event_id);
  if (!ev || ev.user_id !== req.session.userId) return res.status(403).json({ error: 'yetkisiz' });
  db.updateTeamPhase(ph.id, req.body);
  const updated = db.teamPhaseById(ph.id);
  const phases = db.phasesForEvent(ev.id).map(p => ({ ...p, matches: db.matchesForPhase(p.id) }));
  io.emit('team:update', { ...ev, phases });
  res.json({ ...ev, phases });
});

// Aşamaya maç ekle
app.post('/api/team-phases/:id/matches', auth.requireOrganizer, (req, res) => {
  const ph = db.teamPhaseById(+req.params.id);
  if (!ph) return res.status(404).json({ error: 'bulunamadı' });
  const ev = db.teamEventById(ph.team_event_id);
  if (!ev || ev.user_id !== req.session.userId) return res.status(403).json({ error: 'yetkisiz' });

  const existing = db.matchesForPhase(ph.id);
  const nextOrder = existing.length + 1;
  const pm = db.createTeamPhaseMatch({
    ...req.body,
    team_phase_id: ph.id,
    user_id: req.session.userId,
    match_order: nextOrder,
  });
  // match_count güncelle
  db.updateTeamPhase(ph.id, { match_count: nextOrder });

  const phases = db.phasesForEvent(ev.id).map(p => ({ ...p, matches: db.matchesForPhase(p.id) }));
  io.emit('team:update', { ...ev, phases });
  res.json(pm);
});

// Toplu maç ekleme (liste ile)
app.post('/api/team-phases/:id/matches/bulk', auth.requireOrganizer, (req, res) => {
  const ph = db.teamPhaseById(+req.params.id);
  if (!ph) return res.status(404).json({ error: 'bulunamadı' });
  const ev = db.teamEventById(ph.team_event_id);
  if (!ev || ev.user_id !== req.session.userId) return res.status(403).json({ error: 'yetkisiz' });

  // Önce mevcut maçları sil, sonra yeniden ekle
  const existing = db.matchesForPhase(ph.id);
  for (const m of existing) db.deleteTeamPhaseMatch(m.id);

  const matchList = req.body.matches || [];
  for (let i = 0; i < matchList.length; i++) {
    db.createTeamPhaseMatch({
      ...matchList[i],
      team_phase_id: ph.id,
      user_id: req.session.userId,
      match_order: i + 1,
    });
  }
  db.updateTeamPhase(ph.id, { match_count: matchList.length });

  const phases = db.phasesForEvent(ev.id).map(p => ({ ...p, matches: db.matchesForPhase(p.id) }));
  io.emit('team:update', { ...ev, phases });
  res.json({ ok: true, count: matchList.length });
});

// Bireysel maç sonucu güncelle
app.patch('/api/team-phase-matches/:id', auth.requireAuth, (req, res) => {
  const pm = db.teamPhaseMatchById(+req.params.id);
  if (!pm) return res.status(404).json({ error: 'bulunamadı' });
  const ph = db.teamPhaseById(pm.team_phase_id);
  const ev = db.teamEventById(ph.team_event_id);
  if (!ev || ev.user_id !== req.session.userId) return res.status(403).json({ error: 'yetkisiz' });

  db.updateTeamPhaseMatch(pm.id, req.body);

  // Sonuç girildiyse maç biter
  if (req.body.winner_slot !== undefined) {
    const status = req.body.winner_slot ? 'finished' : 'pending';
    db.updateTeamPhaseMatch(pm.id, { status });
  }

  // Takım puanlarını yeniden hesapla
  db.recalcTeamScores(ev.id);
  const updatedEv = db.teamEventById(ev.id);
  const phases = db.phasesForEvent(ev.id).map(p => ({ ...p, matches: db.matchesForPhase(p.id) }));
  io.emit('team:update', { ...updatedEv, phases });
  res.json({ ok: true });
});

// Bireysel maç sil
app.delete('/api/team-phase-matches/:id', auth.requireOrganizer, (req, res) => {
  const pm = db.teamPhaseMatchById(+req.params.id);
  if (!pm) return res.status(404).json({ error: 'bulunamadı' });
  const ph = db.teamPhaseById(pm.team_phase_id);
  const ev = db.teamEventById(ph.team_event_id);
  if (!ev || ev.user_id !== req.session.userId) return res.status(403).json({ error: 'yetkisiz' });
  db.deleteTeamPhaseMatch(pm.id);
  db.recalcTeamScores(ev.id);
  const updatedEv = db.teamEventById(ev.id);
  const phases = db.phasesForEvent(ev.id).map(p => ({ ...p, matches: db.matchesForPhase(p.id) }));
  io.emit('team:update', { ...updatedEv, phases });
  res.json({ ok: true });
});

// ── Takım maçını board'a gönder ───────────────────────────────────────────────
app.post('/api/team-phase-matches/:id/send-to-board', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const pm = db.teamPhaseMatchById(+req.params.id);
    if (!pm) return res.status(404).json({ error: 'Maç bulunamadı' });
    const ph = db.teamPhaseById(pm.team_phase_id);
    const ev = db.teamEventById(ph?.team_event_id);
    if (!ev || ev.user_id !== userId) return res.status(403).json({ error: 'Yetkisiz' });
    if (pm.status === 'finished') return res.status(400).json({ error: 'Maç zaten bitti' });

    const { boardId } = req.body;
    const board = boardId ? db.boardById(+boardId) : null;
    if (boardId && !board) return res.status(404).json({ error: 'Board bulunamadı' });

    const gameMode = ph.game_mode || '501';
    const legsToWin = ph.legs_to_win || 3;

    // Havuz turnuvası / stage
    const { tournamentId, stageId } = db.getOrCreateTeamPool(userId, gameMode);

    // Oyuncuları bul/oluştur
    const p1Id = db.getOrCreatePlayerByName(userId, pm.team1_player);
    const p2Id = db.getOrCreatePlayerByName(userId, pm.team2_player);
    if (!p1Id || !p2Id) return res.status(400).json({ error: 'Geçerli oyuncu adları gerekli' });

    // Entry slot
    const nextSlot = (db.db.prepare(
      'SELECT COALESCE(MAX(slot),0) FROM entries WHERE tournament_id = ?'
    ).pluck().get(tournamentId) || 0) + 1;
    const e1 = db.addEntry(tournamentId, nextSlot,     p1Id);
    const e2 = db.addEntry(tournamentId, nextSlot + 1, p2Id);

    // Start score (cricket için null)
    const startScores = { '501': 501, '701': 701, '1001': 1001 };
    const startScore  = startScores[gameMode] || null;

    // Maç oluştur
    const match = db.createMatch({
      tournament_id: tournamentId,
      stage_id:      stageId,
      bracket:       'team',
      round:         0,
      match_index:   0,
      entry1_id:     e1.id,
      entry2_id:     e2.id,
      status:        board ? 'ready' : 'pending',
      legs_to_win:   legsToWin,
      start_score:   startScore,
    });
    // team_phase_match ile ilişkilendir
    db.updateMatch(match.id, { team_phase_match_id: pm.id });

    // Board'a ata (varsa)
    if (board) {
      db.updateMatch(match.id, { board_id: board.id });
      db.setBoardMatch(board.id, match.id);
      io.to(`board:${board.id}`).emit('board:state', {
        board: db.boardById(board.id),
        match: db.matchById(match.id),
      });
    }

    // Team phase match güncelle
    db.updateTeamPhaseMatch(pm.id, { match_id: match.id, status: board ? 'live' : 'pending' });

    // Team event emit
    const updatedEv = db.teamEventById(ev.id);
    const phases    = db.phasesForEvent(ev.id).map(p => ({ ...p, matches: db.matchesForPhase(p.id) }));
    io.emit('team:update', { ...updatedEv, phases });

    res.json({ matchId: match.id, boardUrl: board ? `/board.html?id=${board.id}` : null });
  } catch (e) {
    console.error('send-to-board hatası:', e);
    res.status(500).json({ error: e.message });
  }
});

// Takım maçı bitiş işleyici (internal)
function onTeamMatchFinished(matchId, m) {
  try {
    const tpm = db.teamPhaseMatchByMatchId(matchId);
    if (!tpm) return;
    const winnerSlot = m.winner_entry_id === m.entry1_id ? 1 : 2;
    db.updateTeamPhaseMatch(tpm.id, {
      winner_slot: winnerSlot,
      team1_legs:  m.p1_legs || 0,
      team2_legs:  m.p2_legs || 0,
      status:      'finished',
    });
    db.recalcTeamScores(tpm.event_id);
    // Board serbest bırak
    if (m.board_id) {
      db.setBoardMatch(m.board_id, null);
      io.to(`board:${m.board_id}`).emit('board:state', {
        board: { ...db.boardById(m.board_id), current_match_id: null, status: 'idle' },
        match: null,
      });
      scheduler.assignPendingMatches(io, tpm.team_user_id || null);
    }
    // Team update emit
    const teamEv = db.teamEventById(tpm.event_id);
    const phases  = db.phasesForEvent(tpm.event_id).map(p => ({ ...p, matches: db.matchesForPhase(p.id) }));
    io.emit('team:update', { ...teamEv, phases });
  } catch (e) {
    console.error('onTeamMatchFinished hatası:', e);
  }
}

// =========================================================
//  LIG & SEZON API'leri (Dilim 1: CRUD + listele)
//  Tum endpoint'ler requireAuth ile korumali, userId scope'lu.
// =========================================================

// Liste — kullanicinin tum competition'lari (sezon + lig birlikte)
app.get('/api/competitions', auth.requireAuth, (req, res) => {
  try {
    const rows = db.allCompetitions(req.session.userId);
    // points_json/config_json'i parse ederek frontend'e kolaylik
    res.json(rows.map(c => ({
      ...c,
      points_json: c.points_json ? safeParse(c.points_json) : null,
      config_json: c.config_json ? safeParse(c.config_json) : null,
      sessions_count: db.sessionsForCompetition(c.id).length,
      players_count: db.competitionPlayers(c.id).length,
    })));
  } catch (e) {
    console.error('GET /api/competitions:', e);
    res.status(500).json({ error: e.message });
  }
});

// Tek competition — detay (sessions + players)
app.get('/api/competitions/:id', auth.requireAuth, (req, res) => {
  try {
    const c = db.competitionById(+req.params.id, req.session.userId);
    if (!c) return res.status(404).json({ error: 'Bulunamadi' });
    res.json({
      ...c,
      points_json: c.points_json ? safeParse(c.points_json) : null,
      config_json: c.config_json ? safeParse(c.config_json) : null,
      sessions: db.sessionsForCompetition(c.id),
      players: db.competitionPlayers(c.id),
    });
  } catch (e) {
    console.error('GET /api/competitions/:id:', e);
    res.status(500).json({ error: e.message });
  }
});

// --- Izleyici paylasim linki (gizli token) ---
// Token uret/yenile — sahip organizator. Mevcut token varsa onu dondurur (idempotent).
app.post('/api/competitions/:id/share', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const c = db.competitionById(+req.params.id, userId);
    if (!c) return res.status(404).json({ error: 'Bulunamadi' });
    let token = c.public_token;
    if (!token) {
      token = require('crypto').randomBytes(9).toString('base64url'); // ~12 karakter, tahmin edilemez
      db.setCompetitionPublicToken(c.id, userId, token);
    }
    res.json({ token });
  } catch (e) {
    console.error('POST /api/competitions/:id/share:', e);
    res.status(500).json({ error: e.message });
  }
});

// Paylasimi kapat — token'i sil. Eski link artik calismaz.
app.delete('/api/competitions/:id/share', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const c = db.competitionById(+req.params.id, userId);
    if (!c) return res.status(404).json({ error: 'Bulunamadi' });
    db.clearCompetitionPublicToken(c.id, userId);
    res.json({ ok: true });
  } catch (e) {
    console.error('DELETE /api/competitions/:id/share:', e);
    res.status(500).json({ error: e.message });
  }
});

// --- Turnuva izleyici paylasim linki (gizli token) ---
// Lig/sezondaki competition share ile ayni mantik. Token uret/yenile — sahip organizator.
app.post('/api/tournaments/:id/share', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const t = db.tournamentById(+req.params.id);
    if (!t) return res.status(404).json({ error: 'Bulunamadi' });
    if (t.user_id != null && t.user_id !== userId) return res.status(403).json({ error: 'Yetkiniz yok' });
    let token = db.tournamentShareToken(t.id, userId);
    if (!token) {
      token = require('crypto').randomBytes(9).toString('base64url'); // ~12 karakter
      db.setTournamentPublicToken(t.id, userId, token);
    }
    res.json({ token });
  } catch (e) {
    console.error('POST /api/tournaments/:id/share:', e);
    res.status(500).json({ error: e.message });
  }
});

// Paylasimi kapat — token'i sil. Eski link artik calismaz.
app.delete('/api/tournaments/:id/share', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const t = db.tournamentById(+req.params.id);
    if (!t) return res.status(404).json({ error: 'Bulunamadi' });
    if (t.user_id != null && t.user_id !== userId) return res.status(403).json({ error: 'Yetkiniz yok' });
    db.clearTournamentPublicToken(t.id, userId);
    res.json({ ok: true });
  } catch (e) {
    console.error('DELETE /api/tournaments/:id/share:', e);
    res.status(500).json({ error: e.message });
  }
});

// Sahibin/admin'in tam turnuva verisi (hafif gelen eski turnuvayı açmak için).
app.get('/api/tournaments/:id/full', auth.requireAuth, (req, res) => {
  try {
    const t = db.tournamentById(+req.params.id);
    if (!t) return res.status(404).json({ error: 'Turnuva bulunamadı' });
    const isAdmin = req.user && req.user.role === 'admin';
    if (!isAdmin && t.user_id !== req.user.id) return res.status(403).json({ error: 'Erişim yok' });
    res.json({ tournament: fullTournament(t) });
  } catch (e) {
    console.error('GET /api/tournaments/:id/full:', e);
    res.status(500).json({ error: e.message });
  }
});

// --- PUBLIC (auth'suz) izleyici endpoint'leri ---
// Token ile turnuva verisi (braket + maclar + klasman). Login GEREKMEZ.
// Bitmis turnuva da bu uctan gorunur (socket'te yalniz running oldugu icin).
app.get('/api/public/tournament/:token', (req, res) => {
  try {
    const t = db.tournamentByPublicToken(req.params.token);
    if (!t) return res.status(404).json({ error: 'Paylasim bulunamadi' });
    if (t.status === 'draft') return res.status(404).json({ error: 'Henuz baslamadi' });
    res.json({ id: t.id, tournament: fullTournament(t) });
  } catch (e) {
    console.error('GET /api/public/tournament/:token:', e);
    res.status(500).json({ error: e.message });
  }
});

// Sayısal id ile girişten bağımsız public turnuva verisi.
// Paylaşılan ?t=<id> linki, giriş yapmış (farklı) bir kullanıcının socket
// snapshot'ı kendi user_id'sine kilitli olduğu için çalışmıyordu — bu uç,
// running/finished (gizlenmemiş) turnuvaları herkese açık döndürür. Salt-okuma.
app.get('/api/public/tournament-by-id/:id', (req, res) => {
  try {
    const t = db.tournamentById(+req.params.id);
    if (!t) return res.status(404).json({ error: 'Turnuva bulunamadi' });
    if (t.status === 'draft') return res.status(404).json({ error: 'Henuz baslamadi' });
    if (t.hidden_from_public) return res.status(404).json({ error: 'Gizli' });
    if (/^__team_pool_/.test(t.name || '')) return res.status(404).json({ error: 'Bulunamadi' });
    res.json({ id: t.id, tournament: fullTournament(t) });
  } catch (e) {
    console.error('GET /api/public/tournament-by-id/:id:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── Katılımcı erişimi (Ekim 2026): ligin/sezonun oyuncusu olan kullanıcı, paylaşım
// linki olmadan da klasmanı görebilir. Üyelik = competition_players.player_id'nin
// players.account_user_id'si bu kullanıcı (online kayıtla bağlanan oyuncular).
// Organizatör (sahibi) de görebilir.
function memberCompetition(req, res) {
  const c = db.db.prepare('SELECT * FROM competitions WHERE id = ?').get(+req.params.id);
  if (!c) { res.status(404).json({ error: 'Bulunamadi' }); return null; }
  const uid = req.user.id;
  const member = c.user_id === uid || db.db.prepare(
    `SELECT 1 FROM competition_players cp JOIN players p ON p.id = cp.player_id
      WHERE cp.competition_id = ? AND p.account_user_id = ? LIMIT 1`).get(c.id, uid);
  if (!member) { res.status(403).json({ error: 'Bu lig/sezonun katılımcısı değilsiniz' }); return null; }
  return c;
}
function competitionPublicPayload(c) {
  const sessions = db.sessionsForCompetition(c.id).map(s => {
    let tournament_status = null;
    if (s.tournament_id) { const t = db.tournamentById(s.tournament_id); if (t) tournament_status = t.status; }
    return { ...s, tournament_status };
  });
  return {
    competition: { id: c.id, name: c.name, type: c.type, category: c.category, status: c.status, game_mode: c.game_mode,
      points_json: c.points_json ? safeParse(c.points_json) : null },
    standings: db.competitionPlayers(c.id),
    sessions,
    schedule: c.type === 'league' ? db.leagueSchedule(c.id) : [],
  };
}
// Kullanıcının oyuncu olduğu lig/sezonlar + kendi sırası/puanı
app.get('/api/my-competitions', auth.requireAuth, (req, res) => {
  try {
    const rows = db.db.prepare(
      `SELECT DISTINCT c.* FROM competitions c
         JOIN competition_players cp ON cp.competition_id = c.id
         JOIN players p ON p.id = cp.player_id
        WHERE p.account_user_id = ? AND c.status != 'draft'
        ORDER BY CASE c.status WHEN 'running' THEN 0 ELSE 1 END, c.id DESC`).all(req.user.id);
    const out = rows.map(c => {
      const st = db.competitionPlayers(c.id);
      const idx = st.findIndex(x => db.db.prepare('SELECT account_user_id FROM players WHERE id = ?').get(x.player_id)?.account_user_id === req.user.id);
      const me = idx >= 0 ? st[idx] : null;
      return { id: c.id, name: c.name, type: c.type, status: c.status, players: st.length,
        position: idx >= 0 ? idx + 1 : null, points: me ? me.total_points : null };
    });
    res.json({ competitions: out });
  } catch (e) {
    console.error('GET /api/my-competitions:', e);
    res.status(500).json({ error: e.message });
  }
});
app.get('/api/member/competition/:id', auth.requireAuth, (req, res) => {
  try {
    const c = memberCompetition(req, res); if (!c) return;
    res.json(competitionPublicPayload(c));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/member/competition/:id/tournament/:tid/matches', auth.requireAuth, (req, res) => {
  try {
    const c = memberCompetition(req, res); if (!c) return;
    const tid = +req.params.tid;
    const allowed = new Set();
    for (const s of db.sessionsForCompetition(c.id)) if (s.tournament_id) allowed.add(s.tournament_id);
    for (const r of db.leagueSchedule(c.id)) if (r.tournament_id) allowed.add(r.tournament_id);
    if (!allowed.has(tid)) return res.status(403).json({ error: 'Bu turnuva bu lig/sezona ait değil' });
    res.json(enrichTournamentMatches(tid));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Turnuva bir lig/sezon oturumuna (ya da lig round'una) aitse, o lig/sezonun bilgisi +
// genel klasman linki (izleyici sayfası "Sezon Genel Klasmanı" bağlantısı için). Login gerekmez.
app.get('/api/public/tournament-competition/:tid', (req, res) => {
  try {
    const tid = +req.params.tid;
    let cid = db.db.prepare('SELECT competition_id FROM competition_sessions WHERE tournament_id = ? LIMIT 1').get(tid)?.competition_id;
    if (!cid) cid = db.db.prepare('SELECT competition_id FROM league_schedule WHERE tournament_id = ? LIMIT 1').get(tid)?.competition_id;
    if (!cid) return res.json({ competition: null });
    const c = db.db.prepare('SELECT id, name, type, public_token FROM competitions WHERE id = ?').get(cid);
    if (!c) return res.json({ competition: null });
    res.json({ competition: { id: c.id, name: c.name, type: c.type,
      url: c.public_token ? `/sezon.html?t=${encodeURIComponent(c.public_token)}` : `/sezon.html?c=${c.id}` } });
  } catch (e) { res.json({ competition: null }); }
});

// Token ile competition klasman + oturum/round listesi. Login GEREKMEZ.
app.get('/api/public/competition/:token', (req, res) => {
  try {
    const c = db.competitionByPublicToken(req.params.token);
    if (!c) return res.status(404).json({ error: 'Paylasim bulunamadi' });
    if (c.status === 'draft') return res.status(404).json({ error: 'Henuz baslamadi' });
    const sessions = db.sessionsForCompetition(c.id).map(s => {
      let tournament_status = null;
      if (s.tournament_id) {
        const t = db.tournamentById(s.tournament_id);
        if (t) tournament_status = t.status;
      }
      return { ...s, tournament_status };
    });
    const schedule = c.type === 'league' ? db.leagueSchedule(c.id) : [];
    res.json({
      competition: {
        id: c.id, name: c.name, type: c.type, category: c.category,
        status: c.status, game_mode: c.game_mode,
        points_json: c.points_json ? safeParse(c.points_json) : null,
      },
      standings: db.competitionPlayers(c.id),
      sessions,
      schedule,
    });
  } catch (e) {
    console.error('GET /api/public/competition/:token:', e);
    res.status(500).json({ error: e.message });
  }
});

// Token + tournament_id ile o turnuvanin (oturum/round) maclari — braket icin.
// tid'in bu competition'a ait oldugu dogrulanir (baska turnuvalar sizmaz).
app.get('/api/public/competition/:token/tournament/:tid/matches', (req, res) => {
  try {
    const c = db.competitionByPublicToken(req.params.token);
    if (!c) return res.status(404).json({ error: 'Paylasim bulunamadi' });
    if (c.status === 'draft') return res.status(404).json({ error: 'Henuz baslamadi' });
    const tid = +req.params.tid;
    // Izin verilen turnuva id'leri: oturumlardan + lig planindan
    const allowed = new Set();
    for (const s of db.sessionsForCompetition(c.id)) {
      if (s.tournament_id) allowed.add(s.tournament_id);
    }
    for (const r of db.leagueSchedule(c.id)) {
      if (r.tournament_id) allowed.add(r.tournament_id);
    }
    if (!allowed.has(tid)) return res.status(403).json({ error: 'Bu turnuva paylasimda degil' });
    res.json(enrichTournamentMatches(tid));
  } catch (e) {
    console.error('GET /api/public/competition/:token/tournament/:tid/matches:', e);
    res.status(500).json({ error: e.message });
  }
});

// Olustur
app.post('/api/competitions', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const b = req.body || {};
    if (!b.name || !b.name.trim()) {
      return res.status(400).json({ error: 'Ad zorunlu' });
    }
    const type = b.type === 'league' ? 'league' : 'season';

    // Puan sistemi: ya obje ya string olarak gelebilir.
    let pointsJson = b.points_json;
    if (typeof pointsJson === 'string') {
      try { pointsJson = JSON.parse(pointsJson); } catch { pointsJson = null; }
    }
    if (!pointsJson || typeof pointsJson !== 'object') {
      // Varsayilan: 1.=10, 2.=7, 3.=5, digerleri=1
      pointsJson = { '1': 10, '2': 7, '3': 5, 'default': 1 };
    }

    const plannedSessions = Math.max(1, parseInt(b.planned_sessions, 10) || 1);
    const meetCount = Math.max(1, parseInt(b.meet_count, 10) || 1);

    const c = db.createCompetition({
      user_id: userId,
      name: b.name.trim(),
      type,
      category: (b.category || '').trim() || null,
      planned_sessions: plannedSessions,
      meet_count: type === 'league' ? meetCount : 1,
      game_mode: b.game_mode || '501',
      team_mode: b.team_mode === 'doubles' ? 'doubles' : 'singles',
      legs_to_win: Math.max(1, parseInt(b.legs_to_win, 10) || 2),
      sets_to_win: Math.max(1, parseInt(b.sets_to_win, 10) || 1),
      points_json: pointsJson,
    });
    res.json({ ...c, points_json: safeParse(c.points_json) });
  } catch (e) {
    console.error('POST /api/competitions:', e);
    res.status(500).json({ error: e.message });
  }
});

// Guncelle (sadece draft veya temel alanlar)
app.put('/api/competitions/:id', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const id = +req.params.id;
    const existing = db.competitionById(id, userId);
    if (!existing) return res.status(404).json({ error: 'Bulunamadi' });

    const allowedFields = ['name', 'category', 'planned_sessions', 'meet_count',
                           'game_mode', 'team_mode', 'legs_to_win', 'sets_to_win',
                           'points_json', 'status'];
    const fields = {};
    for (const k of allowedFields) {
      if (req.body[k] !== undefined) fields[k] = req.body[k];
    }
    const updated = db.updateCompetition(id, userId, fields);
    res.json({
      ...updated,
      points_json: updated.points_json ? safeParse(updated.points_json) : null,
    });
  } catch (e) {
    console.error('PUT /api/competitions/:id:', e);
    res.status(500).json({ error: e.message });
  }
});

// Sil
app.delete('/api/competitions/:id', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const id = +req.params.id;
    const existing = db.competitionById(id, userId);
    if (!existing) return res.status(404).json({ error: 'Bulunamadi' });
    db.deleteCompetition(id, userId);
    res.json({ ok: true });
  } catch (e) {
    console.error('DELETE /api/competitions/:id:', e);
    res.status(500).json({ error: e.message });
  }
});

// --- Competition Players (oyuncu havuzu) ---
// Lig: kapali kadro, sadece status='draft' iken eklenip cikarilabilir
// Sezon: acik katilim, status='draft' veya 'running' iken eklenebilir

// Listele
// Oyuncuyu bir kullanıcı hesabına bağla / bağlantıyı kaldır (Ekim 2026).
// body: { email } — boş e-posta bağlantıyı kaldırır. Bağlanan oyuncu, hesabıyla giriş
// yapınca lig/sezon klasmanını ve kariyer istatistiklerini görür.
app.post('/api/competitions/:id/players/:playerId/link', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.user.id;
    const comp = db.competitionById(+req.params.id, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    const pid = +req.params.playerId;
    const inComp = db.db.prepare('SELECT 1 FROM competition_players WHERE competition_id = ? AND player_id = ?').get(comp.id, pid);
    const pl = db.db.prepare('SELECT * FROM players WHERE id = ?').get(pid);
    if (!inComp || !pl || (pl.user_id && pl.user_id !== userId)) return res.status(404).json({ error: 'Oyuncu bulunamadı' });
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (!email) {
      db.db.prepare('UPDATE players SET account_user_id = NULL WHERE id = ?').run(pid);
      return res.json({ ok: true, unlinked: true });
    }
    const u = db.userByEmail(email);
    if (!u) return res.status(404).json({ error: 'Bu e-posta ile kayıtlı bir hesap yok. Oyuncunun önce siteye üye olması gerekiyor.' });
    // Aynı organizatör havuzunda bu hesaba zaten bağlı BAŞKA bir oyuncu var mı?
    const other = db.db.prepare('SELECT id, name FROM players WHERE account_user_id = ? AND user_id = ? AND id != ?').get(u.id, userId, pid);
    db.db.prepare('UPDATE players SET account_user_id = ? WHERE id = ?').run(u.id, pid);
    res.json({ ok: true, account_name: u.name || u.email,
      warning: other ? `Bu hesap havuzundaki "${other.name}" oyuncusuna da bağlı. Aynı kişiyse sorun yok; istatistikler hesapta birleşir.` : null });
  } catch (e) {
    console.error('POST link player:', e);
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/competitions/:id/players', auth.requireAuth, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    const acc = db.db.prepare('SELECT p.account_user_id, u.email, u.name FROM players p LEFT JOIN users u ON u.id = p.account_user_id WHERE p.id = ?');
    const players = db.competitionPlayers(compId).map(p => {
      const a = acc.get(p.player_id) || {};
      return {
        ...p,
        stats_json: p.stats_json ? safeParse(p.stats_json) : null,
        // Yalnız organizatöre: oyuncunun bağlı olduğu hesap (Ekim 2026)
        account_user_id: a.account_user_id || null,
        account_email: a.account_user_id ? a.email : null,
      };
    });
    res.json(players);
  } catch (e) {
    console.error('GET /api/competitions/:id/players:', e);
    res.status(500).json({ error: e.message });
  }
});

// Ekle — body: { name: "Ali", nickname?: "..." } veya { player_id: 42 }
app.post('/api/competitions/:id/players', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });

    // Status kontrolu
    if (comp.type === 'league' && comp.status !== 'draft') {
      return res.status(400).json({
        error: 'Lig taslak asamasindayken oyuncu eklenebilir (kapali kadro kurali).'
      });
    }
    if (comp.type === 'season' && comp.status === 'finished') {
      return res.status(400).json({
        error: 'Bitmis sezona oyuncu eklenemez.'
      });
    }

    // Oyuncuyu bul ya da olustur
    let playerId = +req.body.player_id;
    let player = null;
    if (playerId) {
      player = db.playerById(playerId);
      // Multi-tenant: sadece kendi oyuncusu olabilir
      if (!player || (player.user_id != null && player.user_id !== userId)) {
        return res.status(400).json({ error: 'Oyuncu bulunamadi' });
      }
    } else {
      const name = (req.body.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Oyuncu adi zorunlu' });
      const nickname = (req.body.nickname || '').trim() || null;
      // Ayni isimde mevcut oyuncu varsa onu kullan (UX: cift kayit olusturma)
      const existing = db.allPlayers(userId).find(p =>
        p.name.trim().toLowerCase() === name.toLowerCase()
      );
      if (existing) {
        player = existing;
      } else {
        player = db.createPlayer(name, nickname, userId);
      }
      playerId = player.id;
    }

    // Hangi oturumda katildigini belirle (mevcut oturum sayisi + 1)
    const sessionsCount = db.sessionsForCompetition(compId).length;
    const joinedSession = Math.max(1, sessionsCount + (comp.status === 'draft' ? 0 : 1));

    const cp = db.addCompetitionPlayer(compId, playerId, joinedSession);

    // Cevap: birlesik kayit (cp + player adi)
    res.json({
      ...cp,
      player_name: player.name,
      player_nickname: player.nickname || null,
    });
  } catch (e) {
    console.error('POST /api/competitions/:id/players:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── Taslak sezon oturumuna katılımcı ekle/listele (Ekim 2026) ──
// Taslağa dönmüş (ya da henüz kurulmamış) oturumda, sezon havuzundan veya dışarıdan
// (yeni isim) oyuncu eklemek için. Yeni oyuncu sezon havuzuna da eklenir.
function _draftSession(req, res) {
  const userId = req.session.userId;
  const comp = db.competitionById(+req.params.id, userId);
  if (!comp) { res.status(404).json({ error: 'Bulunamadi' }); return null; }
  const s = db.sessionById(+req.params.sid);
  if (!s || s.competition_id !== comp.id) { res.status(404).json({ error: 'Oturum bulunamadi' }); return null; }
  const t = s.tournament_id ? db.tournamentById(s.tournament_id) : null;
  if (!t) { res.status(400).json({ error: 'Bu oturuma bağlı turnuva yok' }); return null; }
  return { userId, comp, s, t };
}
app.get('/api/competitions/:id/sessions/:sid/participants', auth.requireOrganizer, (req, res) => {
  try {
    const r = _draftSession(req, res); if (!r) return;
    const entries = db.entriesForTournament(r.t.id).map(e => ({ entry_id: e.id, player_id: e.player1_id,
      name: e.player1 ? e.player1.name : '?', nickname: e.player1 ? e.player1.nickname : null, seed: e.seed }));
    const inT = new Set(entries.map(e => e.player_id));
    const pool = db.competitionPlayers(r.comp.id).filter(p => !inT.has(p.player_id))
      .map(p => ({ player_id: p.player_id, name: p.player_name, nickname: p.player_nickname }));
    const st0 = db.stagesForTournament(r.t.id)[0];
    let cfg = {}; try { cfg = st0 && st0.config_json ? JSON.parse(st0.config_json) : {}; } catch (_) {}
    res.json({ tournament_id: r.t.id, status: r.t.status, entries, pool,
      format: st0 ? st0.format : 'single_elim', legs_to_win: r.t.legs_to_win, sets_to_win: r.t.sets_to_win || 1,
      round_overrides: cfg.round_overrides || {} });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Taslak oturum ayarlarını tek seferde kaydet: sıra (kura), seri başı, format, leg/set, tur bazında leg.
// body: { order:[entryId...], seeds:{entryId:n|null}, format, legs_to_win, sets_to_win, round_overrides:{key:{legs,sets}} }
app.put('/api/competitions/:id/sessions/:sid/draft', auth.requireOrganizer, (req, res) => {
  try {
    const r = _draftSession(req, res); if (!r) return;
    if (r.t.status !== 'draft') return res.status(400).json({ error: 'Oturum taslakta değil — önce "Taslağa Geri Dön"' });
    const b = req.body || {};
    const st0 = db.stagesForTournament(r.t.id)[0];
    const tx = db.db.transaction(() => {
      if (Array.isArray(b.order) && b.order.length) db.updateEntrySlots(r.t.id, b.order.map(Number), b.seeds || null);
      const legs = Math.floor(+b.legs_to_win), sets = Math.floor(+b.sets_to_win);
      const upd = {};
      if (legs >= 1) upd.legs_to_win = legs;
      if (sets >= 1) upd.sets_to_win = sets;
      if (Object.keys(upd).length) db.updateTournament(r.t.id, upd);
      if (st0) {
        if (['single_elim', 'double_elim', 'round_robin'].includes(b.format) && b.format !== st0.format) {
          db.db.prepare('UPDATE stages SET format = ? WHERE id = ?').run(b.format, st0.id);
        }
        if (b.round_overrides && typeof b.round_overrides === 'object') {
          const clean = {};
          for (const [k, v] of Object.entries(b.round_overrides)) {
            if (!/^((winners|losers|final)-\d+|rr)$/.test(k) || !v) continue;
            const o = {};
            if (+v.legs >= 1) o.legs = Math.floor(+v.legs);
            if (+v.sets >= 1) o.sets = Math.floor(+v.sets);
            if (Object.keys(o).length) clean[k] = o;
          }
          let cfg = {}; try { cfg = st0.config_json ? JSON.parse(st0.config_json) : {}; } catch (_) {}
          cfg.round_overrides = clean;
          db.setStageConfig(st0.id, cfg);
        }
      }
    });
    tx();
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    console.error('PUT session draft:', e);
    res.status(400).json({ error: e.message });
  }
});
app.post('/api/competitions/:id/sessions/:sid/participants', auth.requireOrganizer, (req, res) => {
  try {
    const r = _draftSession(req, res); if (!r) return;
    if (r.t.status !== 'draft') return res.status(400).json({ error: 'Oturum taslakta değil — önce "Taslağa Geri Dön"' });
    if (r.t.team_mode && r.t.team_mode !== 'singles') return res.status(400).json({ error: 'Eşli oturumda bu ekleme desteklenmiyor' });
    let player = null;
    const pid = +req.body.player_id;
    if (pid) {
      player = db.playerById(pid);
      if (!player || (player.user_id != null && player.user_id !== r.userId)) return res.status(400).json({ error: 'Oyuncu bulunamadi' });
    } else {
      const name = String(req.body.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Oyuncu adı gerekli' });
      player = db.allPlayers(r.userId).find(p => p.name.trim().toLowerCase() === name.toLowerCase())
        || db.createPlayer(name, null, r.userId);
    }
    const entries = db.entriesForTournament(r.t.id);
    if (entries.some(e => e.player1_id === player.id || e.player2_id === player.id))
      return res.status(400).json({ error: `${player.name} zaten bu oturumda` });
    // Sezon havuzunda yoksa ekle (bu oturumdan itibaren katılmış sayılır)
    const inPool = db.competitionPlayers(r.comp.id).some(p => p.player_id === player.id);
    if (!inPool) db.addCompetitionPlayer(r.comp.id, player.id, r.s.session_number || 1);
    const slot = entries.reduce((m, e) => Math.max(m, e.slot || 0), 0) + 1;
    db.addEntry(r.t.id, slot, player.id);
    scheduleBroadcast();
    res.json({ ok: true, name: player.name, added_to_pool: !inPool });
  } catch (e) {
    console.error('POST session participants:', e);
    res.status(400).json({ error: e.message });
  }
});

// Cikar
app.delete('/api/competitions/:id/players/:playerId', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const playerId = +req.params.playerId;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });

    // Lig: sadece draft'ta cikar
    if (comp.type === 'league' && comp.status !== 'draft') {
      return res.status(400).json({
        error: 'Lig basladiktan sonra oyuncu cikarilamaz.'
      });
    }
    // Sezon: bitmemis ise cikar (ama oturum oynadiysa istatistik kaybolur — uyari frontend'de)
    if (comp.status === 'finished') {
      return res.status(400).json({ error: 'Bitmis competition\'dan oyuncu cikarilamaz.' });
    }

    db.removeCompetitionPlayer(compId, playerId);
    res.json({ ok: true });
  } catch (e) {
    console.error('DELETE /api/competitions/:id/players/:playerId:', e);
    res.status(500).json({ error: e.message });
  }
});

// --- Competition Sessions (oturumlar) ---
// Bir oturum, mevcut tournaments altyapisi uzerinde bir turnuva yaratir
// ve competition_sessions tablosunda ona bir referans tutar.

// Listele
app.get('/api/competitions/:id/sessions', auth.requireAuth, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });

    const sessions = db.sessionsForCompetition(compId);
    // Her oturum icin tournament durumu + kazanani + sonuclarin klasmana
    // islenip islenmedigi (results_recorded) bayragini da getir
    const enriched = sessions.map(s => {
      let tournament_status = null;
      let entries_count = 0;
      if (s.tournament_id) {
        const t = db.tournamentById(s.tournament_id);
        if (t) {
          tournament_status = t.status;
          try {
            const entries = db.entriesForTournament(s.tournament_id) || [];
            entries_count = entries.length;
          } catch (_) { entries_count = 0; }
        }
      }
      const results_recorded = db.sessionHasResults(s.id);
      let reg_active = 0, reg_waitlist = 0;
      if (s.reg_enabled) {
        reg_active = db.countSessionRegistrations(s.id, ['registered', 'checked_in', 'confirmed']);
        reg_waitlist = db.countSessionRegistrations(s.id, ['waitlisted']);
      }
      return { ...s, tournament_status, entries_count, results_recorded, reg_active, reg_waitlist };
    });
    res.json(enriched);
  } catch (e) {
    console.error('GET /api/competitions/:id/sessions:', e);
    res.status(500).json({ error: e.message });
  }
});

// Sezon oturumu için stage config'i kurar.
// - Çift elemede body.lb_legs varsa loser braket maçları için round_overrides (losers-*) üretir.
// - body.round_overrides verilmişse (çeyrek/yarı/final vb. tur bazında özel leg/set),
//   sanitize edilip config'e yedirilir. Tur bazında verilen değer toplu lb_legs'i ezer.
// Anahtar formatı: `winners-1`, `final-3`, `losers-2`, `rr` (tournament.js ile aynı).
function buildSessionStageConfig(format, body) {
  const config = {};
  const ovs = {};

  // Çift eleme: loser braket için toplu leg override (eski davranış, geriye dönük uyumlu)
  if (format === 'double_elim') {
    const lb = +(body && body.lb_legs);
    if (Number.isInteger(lb) && lb >= 1) {
      for (let r = 1; r <= 40; r++) ovs[`losers-${r}`] = { legs: lb };
    }
  }

  // Tur bazında özel leg/set override (çeyrek/yarı/final vb.)
  const raw = body && body.round_overrides;
  if (raw && typeof raw === 'object') {
    for (const [key, val] of Object.entries(raw)) {
      if (!val || typeof val !== 'object') continue;
      if (key !== 'rr' && !/^(winners|losers|final)-\d+$/.test(key)) continue;
      const entry = {};
      const legs = +val.legs;
      const sets = +val.sets;
      if (Number.isInteger(legs) && legs >= 1) entry.legs = legs;
      if (Number.isInteger(sets) && sets >= 1) entry.sets = sets;
      if (Object.keys(entry).length) ovs[key] = { ...(ovs[key] || {}), ...entry };
    }
  }

  if (Object.keys(ovs).length) config.round_overrides = ovs;
  return config;
}

// player_id listesinden sezon turnuvasi kurar + bos board'lari atar.
// Kayit-onay (confirm) akisi bunu kullanir; opsiyonel `body.entries` (seed) onurlandirilir.
// Mevcut POST /sessions akisindaki entries+createTournament+board-claim mantiginin aynisi.
// Kayıt-açık oturum: katılımcı sayısı bilinmeden girilen "finalden geriye" tur leg'leri
// (r0=Final/WB Final, r1=Yarı, r2=Çeyrek, ... , gf=Grand Final) → gerçek round anahtarları.
function relRoundOverridesToAbs(format, count, rel) {
  const out = {};
  if (!rel || format === 'round_robin' || count < 2) return out;
  let size = 1; while (size < count) size *= 2;
  const W = Math.log2(size);
  const LB = W === 1 ? 0 : 2 * (W - 1);
  for (const [k, v] of Object.entries(rel)) {
    if (!v || typeof v !== 'object') continue;
    const val = {};
    if (+v.legs >= 1) val.legs = Math.floor(+v.legs);
    if (+v.sets >= 1) val.sets = Math.floor(+v.sets);
    if (!Object.keys(val).length) continue;
    if (k === 'gf') { if (format === 'double_elim') out[`final-${W + LB + 1}`] = val; continue; }
    const m = /^r(\d)$/.exec(k); if (!m) continue;
    const r = W - (+m[1]);
    if (r < 1) continue;
    const key = (format === 'single_elim' && r === W) ? `final-${r}` : `winners-${r}`;
    out[key] = val;
  }
  return out;
}

function buildSeasonTournament(userId, comp, tName, ids, body) {
  let entries;
  const rawEntries = Array.isArray(body.entries) ? body.entries : null;
  if (rawEntries && rawEntries.length) {
    const idSet = new Set(ids);
    const seen = new Set();
    const ordered = [];
    for (const e of rawEntries) {
      const pid = Number(e && e.player_id);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      if (!idSet.has(pid) || seen.has(pid)) continue;
      seen.add(pid);
      const seedNum = Number(e.seed);
      const seed = (Number.isInteger(seedNum) && seedNum >= 1) ? seedNum : null;
      ordered.push({ player1_id: pid, player2_id: null, seed });
    }
    if (ordered.length === ids.length) entries = ordered;
  }
  if (!entries) entries = ids.map(pid => ({ player1_id: pid, player2_id: null, seed: null }));

  const format = body.format || 'single_elim';
  const t = tournament.createTournament({
    user_id: userId, name: tName,
    game_mode: comp.game_mode || '501',
    team_mode: comp.team_mode || 'singles',
    legs_to_win: comp.legs_to_win || 2,
    sets_to_win: comp.sets_to_win || 1,
    entries,
    stages: [{ format, qualifier_count: null, config: buildSessionStageConfig(format, body) }],
  });

  let claimedBoards = 0;
  try {
    for (const b of db.allBoards(userId)) {
      if (!b.tournament_id) { db.setBoardTournament(b.id, t.id); claimedBoards++; }
      else { const bt = db.tournamentById(b.tournament_id); if (!bt || bt.status === 'finished') { db.setBoardTournament(b.id, t.id); claimedBoards++; } }
    }
  } catch (_) {}

  return { t, entries, claimedBoards };
}

// Olustur
// body: { name?, session_date?, format, participant_player_ids: number[], lb_legs? }
app.post('/api/competitions/:id/sessions', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    if (comp.status === 'finished') return res.status(400).json({ error: 'Bitmis competition\'a yeni oturum eklenemez.' });
    if (comp.team_mode === 'doubles') return res.status(400).json({ error: 'Esli (doubles) format icin oturum olusturma henuz desteklenmiyor.' });

    const existing = db.sessionsForCompetition(compId);
    const sessionNumber = existing.length + 1;
    const sessionName = (req.body.name && req.body.name.trim()) || `${sessionNumber}. Oturum`;

    // LİG: sadece container oturum yarat (katılımcı/format yok — roundlar ayrıca başlatılır)
    if (comp.type === 'league') {
      if (!comp.plan_generated) return res.status(400).json({ error: 'Once lig planini olustur (Oyuncular sekmesi).' });
      const sessionRow = db.createSession({
        competition_id: compId,
        user_id: userId,
        session_number: sessionNumber,
        name: sessionName,
        session_date: req.body.session_date || null,
        session_type: 'league_day',
        status: 'pending',
      });
      scheduleBroadcast();
      return res.json({ ...sessionRow, tournament_status: null, entries_count: 0 });
    }

    // SEZON — KAYITLI OTURUM: bracket henüz yok, online kayıt toplanır.
    // reg_enabled true ise katılımcı/format istemeden boş bir oturum aç (tournament_id NULL).
    // Bracket sonradan "Katılımcıları Onayla" (confirm) ile kurulur.
    if (req.body.reg_enabled) {
      const cap = (req.body.capacity != null && req.body.capacity !== '' && +req.body.capacity > 0)
        ? +req.body.capacity : null;
      const sessionRow = db.createSession({
        competition_id: compId, user_id: userId,
        session_number: sessionNumber, name: sessionName,
        session_date: req.body.session_date || null, status: 'pending',
        reg_enabled: 1, reg_status: 'open',
        capacity: cap, checkin_enabled: req.body.checkin_enabled ? 1 : 0,
        reg_setup_json: (() => {
          const b = req.body;
          const fmt = ['single_elim', 'double_elim', 'round_robin'].includes(b.format) ? b.format : 'single_elim';
          const setup = { format: fmt, draw: b.draw === 'order' ? 'order' : 'random' };
          if (fmt === 'double_elim' && +b.lb_legs >= 1) setup.lb_legs = Math.floor(+b.lb_legs);
          if (b.round_overrides_rel && typeof b.round_overrides_rel === 'object') setup.round_overrides_rel = b.round_overrides_rel;
          return setup;
        })(),
      });
      if (comp.status === 'draft') db.updateCompetition(compId, userId, { status: 'running' });
      scheduleBroadcast();
      return res.json({ ...sessionRow, tournament_status: null, entries_count: 0, reg_open: true });
    }

    // SEZON: eski akış (format + katılımcı seçimi)
    const format = req.body.format || 'single_elim';
    if (!['single_elim', 'double_elim', 'round_robin'].includes(format)) {
      return res.status(400).json({ error: 'Gecersiz bracket formati' });
    }
    const ids = Array.isArray(req.body.participant_player_ids)
      ? req.body.participant_player_ids.map(Number).filter(n => Number.isInteger(n) && n > 0)
      : [];
    if (ids.length < 2) return res.status(400).json({ error: 'En az 2 katilimci secilmeli' });

    // Dilim 5c-1: Ustalar (Masters) oturumu mu?
    // is_masters=true ise points_override_json zorunlu, aksi halde 400.
    const isMasters = !!req.body.is_masters;
    let pointsOverride = null;
    if (isMasters) {
      const raw = req.body.points_override_json;
      if (!raw || (typeof raw === 'object' && Object.keys(raw).length === 0)) {
        return res.status(400).json({ error: 'Ustalar oturumu icin ozel puan tablosu girilmeli' });
      }
      try {
        pointsOverride = (typeof raw === 'string') ? JSON.parse(raw) : raw;
      } catch (_) {
        return res.status(400).json({ error: 'Puan tablosu gecersiz JSON' });
      }
      // En az bir pozisyon puani veya default olmali
      const keys = Object.keys(pointsOverride);
      if (!keys.length) return res.status(400).json({ error: 'Puan tablosu bos' });
    }

    const pool = db.competitionPlayers(compId);
    const poolIds = new Set(pool.map(p => p.player_id));
    const invalid = ids.filter(id => !poolIds.has(id));
    if (invalid.length) return res.status(400).json({ error: `Bazi katilimcilar havuzda degil: ${invalid.join(', ')}` });

    // Online kayıtlı oturumun braketi: yeni oturum açmak yerine mevcut kayıt oturumuna bağlanır.
    // Akış normal oturum formuyla birebir aynı (kura, seri başı, tur leg'leri, Ustalar).
    let attachSession = null;
    if (req.body.attach_session_id) {
      attachSession = db.sessionById(+req.body.attach_session_id);
      if (!attachSession || attachSession.competition_id !== compId || !attachSession.reg_enabled) {
        return res.status(400).json({ error: 'Kayıt oturumu bulunamadı' });
      }
      if (attachSession.tournament_id) return res.status(400).json({ error: 'Bu oturumun braketi zaten kuruldu' });
    }
    const tName = attachSession ? ((req.body.name && req.body.name.trim()) || attachSession.name || sessionName) : sessionName;
    // Kura & Seri Başı: frontend opsiyonel `entries: [{player_id, seed}]` gönderebilir.
    // Gelirse sıra + seri başı uygulanır; gelmezse eski davranış (havuz sırası, seed yok).
    // Geriye dönük uyumlu — entries yoksa hiçbir şey değişmez.
    let entries;
    const rawEntries = Array.isArray(req.body.entries) ? req.body.entries : null;
    if (rawEntries && rawEntries.length) {
      const idSet = new Set(ids);
      const seen = new Set();
      const ordered = [];
      for (const e of rawEntries) {
        const pid = Number(e && e.player_id);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        if (!idSet.has(pid) || seen.has(pid)) continue; // havuz dışı / tekrar → atla
        seen.add(pid);
        const seedNum = Number(e.seed);
        const seed = (Number.isInteger(seedNum) && seedNum >= 1) ? seedNum : null;
        ordered.push({ player1_id: pid, player2_id: null, seed });
      }
      // Sadece tüm seçili katılımcıları kapsıyorsa kullan; eksikse eskiye düş.
      if (ordered.length === ids.length) entries = ordered;
    }
    if (!entries) {
      entries = ids.map(pid => ({ player1_id: pid, player2_id: null, seed: null }));
    }
    const t = tournament.createTournament({
      user_id: userId, name: tName,
      game_mode: comp.game_mode || '501',
      team_mode: comp.team_mode || 'singles',
      legs_to_win: comp.legs_to_win || 2,
      sets_to_win: comp.sets_to_win || 1,
      entries,
      stages: [{ format, qualifier_count: null, config: buildSessionStageConfig(format, req.body) }],
    });

    let sessionRow;
    if (attachSession) {
      db.updateSession(attachSession.id, {
        tournament_id: t.id, name: tName,
        session_date: req.body.session_date || attachSession.session_date || null,
        status: 'pending', reg_status: 'confirmed',
        is_masters: isMasters, points_override_json: pointsOverride,
      });
      sessionRow = db.sessionById(attachSession.id);
    } else {
      sessionRow = db.createSession({
        competition_id: compId, user_id: userId,
        session_number: sessionNumber, tournament_id: t.id,
        name: tName, session_date: req.body.session_date || null, status: 'pending',
        is_masters: isMasters,
        points_override_json: pointsOverride,
      });
    }

    if (comp.status === 'draft') db.updateCompetition(compId, userId, { status: 'running' });

    let claimedBoards = 0;
    try {
      for (const b of db.allBoards(userId)) {
        if (!b.tournament_id) { db.setBoardTournament(b.id, t.id); claimedBoards++; }
        else { const bt = db.tournamentById(b.tournament_id); if (!bt || bt.status === 'finished') { db.setBoardTournament(b.id, t.id); claimedBoards++; } }
      }
    } catch (_) {}

    scheduleBroadcast();
    res.json({ ...sessionRow, tournament_status: t.status, entries_count: entries.length, claimed_boards: claimedBoards });
  } catch (e) {
    console.error('POST /api/competitions/:id/sessions:', e);
    res.status(400).json({ error: e.message });
  }
});

// --- Sezon oturumu online kaydı: organizatör tarafı (Dilim 2) ---

// Kayıt listesi (asıl/yedek/iptal + durum) — organizatör
app.get('/api/competitions/:id/sessions/:sid/registrations', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const comp = db.competitionById(+req.params.id, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    const s = db.sessionById(+req.params.sid);
    if (!s || s.competition_id !== comp.id) return res.status(404).json({ error: 'Oturum bulunamadi' });
    res.json({
      session: { id: s.id, name: s.name, reg_enabled: s.reg_enabled, reg_status: s.reg_status,
                 capacity: s.capacity, checkin_enabled: s.checkin_enabled, tournament_id: s.tournament_id },
      registrations: db.sessionRegistrations(s.id),
    });
  } catch (e) { console.error('GET .../registrations:', e); res.status(400).json({ error: e.message }); }
});

// Kayıt durumu değiştir (check-in / gelmedi / geri al) — organizatör
app.post('/api/competitions/:id/sessions/:sid/registrations/:regId/status', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const comp = db.competitionById(+req.params.id, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    const s = db.sessionById(+req.params.sid);
    if (!s || s.competition_id !== comp.id) return res.status(404).json({ error: 'Oturum bulunamadi' });
    const reg = db.sessionRegistrationById(+req.params.regId);
    if (!reg || reg.session_id !== s.id) return res.status(404).json({ error: 'Kayit bulunamadi' });
    const allowed = ['registered', 'waitlisted', 'checked_in', 'no_show', 'withdrawn'];
    if (!allowed.includes(req.body.status)) return res.status(400).json({ error: 'Gecersiz durum' });
    res.json(db.setSessionRegistrationStatus(reg.id, req.body.status));
  } catch (e) { console.error('POST .../registrations/status:', e); res.status(400).json({ error: e.message }); }
});

// Katılımcıları Onayla → kayıtlardan bracket kur (mevcut oturum-kurma yolu)
// body: { format?, lb_legs?, round_overrides?, entries? }
app.post('/api/competitions/:id/sessions/:sid/confirm', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    const s = db.sessionById(+req.params.sid);
    if (!s || s.competition_id !== comp.id) return res.status(404).json({ error: 'Oturum bulunamadi' });
    if (!s.reg_enabled) return res.status(400).json({ error: 'Bu oturum bir kayıt oturumu değil' });
    if (s.reg_status === 'confirmed' || s.tournament_id) {
      return res.status(400).json({ error: 'Bu oturum zaten onaylandı (bracket kuruldu)' });
    }
    // Oturum oluşturulurken kaydedilen ayarlar esas; body'de gelen alan varsa onu ezer
    let setup = {}; try { setup = s.reg_setup_json ? JSON.parse(s.reg_setup_json) : {}; } catch (_) {}
    const body = { ...setup, ...req.body };
    const format = body.format || 'single_elim';
    if (!['single_elim', 'double_elim', 'round_robin'].includes(format)) {
      return res.status(400).json({ error: 'Gecersiz bracket formati' });
    }

    const { player_ids } = db.confirmSessionRegistrations(
      s.id, compId, userId, !!s.checkin_enabled, s.session_number);
    if (player_ids.length < 2) {
      return res.status(400).json({ error: s.checkin_enabled
        ? 'Bracket için en az 2 check-in olmuş katılımcı gerekli.'
        : 'Bracket için en az 2 kayıtlı katılımcı gerekli.' });
    }

    // Kura: varsayılan rastgele (kayıt sırası ancak açıkça seçildiyse)
    if (body.draw !== 'order' && !(Array.isArray(body.entries) && body.entries.length)) {
      for (let i = player_ids.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [player_ids[i], player_ids[j]] = [player_ids[j], player_ids[i]];
      }
    }
    // Tur bazında leg'ler: artık katılımcı sayısı belli → gerçek anahtarlara çevir
    if (body.round_overrides_rel && !body.round_overrides) {
      const abs = relRoundOverridesToAbs(format, player_ids.length, body.round_overrides_rel);
      if (Object.keys(abs).length) body.round_overrides = abs;
    }
    const { t, entries, claimedBoards } = buildSeasonTournament(userId, comp, s.name, player_ids, body);
    db.updateSession(s.id, { tournament_id: t.id, reg_status: 'confirmed', status: 'pending' });
    if (comp.status === 'draft') db.updateCompetition(compId, userId, { status: 'running' });
    scheduleBroadcast();
    res.json({ tournament_id: t.id, tournament_status: t.status,
               entries_count: entries.length, claimed_boards: claimedBoards });
  } catch (e) { console.error('POST .../confirm:', e); res.status(400).json({ error: e.message }); }
});

// Kayıtları onayla (braket KURMADAN): kayıtlı oyuncular sezon havuzuna eklenir, kayıt kapanır.
// Braket ardından normal "Yeni Oturum" formuyla (kura/seri başı/tur leg'leri) kurulur.
app.post('/api/competitions/:id/sessions/:sid/confirm-players', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    const s = db.sessionById(+req.params.sid);
    if (!s || s.competition_id !== comp.id) return res.status(404).json({ error: 'Oturum bulunamadi' });
    if (!s.reg_enabled) return res.status(400).json({ error: 'Bu oturum bir kayıt oturumu değil' });
    if (s.tournament_id) return res.status(400).json({ error: 'Bu oturumun braketi zaten kuruldu' });
    const { player_ids } = db.confirmSessionRegistrations(
      s.id, compId, userId, !!s.checkin_enabled, s.session_number);
    if (player_ids.length < 2) {
      return res.status(400).json({ error: s.checkin_enabled
        ? 'En az 2 check-in olmuş katılımcı gerekli.'
        : 'En az 2 kayıtlı katılımcı gerekli.' });
    }
    db.updateSession(s.id, { reg_status: 'players_confirmed' });
    if (comp.status === 'draft') db.updateCompetition(compId, userId, { status: 'running' });
    scheduleBroadcast();
    let setup = {}; try { setup = s.reg_setup_json ? JSON.parse(s.reg_setup_json) : {}; } catch (_) {}
    res.json({ ok: true, player_ids, setup });
  } catch (e) { console.error('POST .../confirm-players:', e); res.status(400).json({ error: e.message }); }
});

// Sonuc onizleme — finalize etmeden once standings + dagilan puanlari hesaplar
// (frontend modal'i bunu cagirir, kullanici onaylayinca asagidaki POST finalize'i tetiklenir)
app.get('/api/competitions/:id/sessions/:sid/preview', auth.requireAuth, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const sid = +req.params.sid;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    const s = db.sessionById(sid);
    if (!s || s.competition_id !== compId) return res.status(404).json({ error: 'Oturum bulunamadi' });
    if (!s.tournament_id) return res.status(400).json({ error: 'Bu oturumun bracketi yok' });

    const t = db.tournamentById(s.tournament_id);
    if (!t) return res.status(404).json({ error: 'Turnuva bulunamadi' });
    if (t.status !== 'finished') {
      return res.status(400).json({ error: 'Turnuva henuz bitmedi. Once tum maclari tamamla.' });
    }

    const standings = tournament.computeFinalStandings(s.tournament_id);
    // Dilim 5c-1: Ustalar oturumu ise points_override_json kullan, yoksa comp.points_json
    const sessionPoints = s.points_override_json ? safeParse(s.points_override_json) : null;
    const points = (s.is_masters && sessionPoints) ? sessionPoints : (safeParse(comp.points_json) || {});
    const defaultPts = points['default'] != null ? +points['default'] : 0;

    // Pozisyon → puan
    const enriched = standings.map(row => {
      const pts = pointsForRow(points, row.position, defaultPts);
      const player = row.player_id ? db.playerById(row.player_id) : null;
      const p2 = row.p2_player_id ? db.playerById(row.p2_player_id) : null;
      return {
        ...row,
        points: pts,
        player_name: player ? player.name : `Oyuncu #${row.player_id}`,
        p2_player_name: p2 ? p2.name : null,
      };
    });

    res.json({
      already_recorded: db.sessionHasResults(sid),
      is_masters: !!s.is_masters,
      standings: enriched,
    });
  } catch (e) {
    console.error('GET preview:', e);
    res.status(500).json({ error: e.message });
  }
});

// Finalize — standings'i hesaplayip session_results'a + competition_players birikimli istatistige isle
// Idempotent: zaten islenmisse 'already_recorded' donar, tekrar isleme yapmaz (cift sayim onlenir)
app.post('/api/competitions/:id/sessions/:sid/finalize', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const sid = +req.params.sid;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    const s = db.sessionById(sid);
    if (!s || s.competition_id !== compId) return res.status(404).json({ error: 'Oturum bulunamadi' });
    if (!s.tournament_id) return res.status(400).json({ error: 'Bu oturumun bracketi yok' });

    const t = db.tournamentById(s.tournament_id);
    if (!t) return res.status(404).json({ error: 'Turnuva bulunamadi' });
    if (t.status !== 'finished') {
      return res.status(400).json({ error: 'Turnuva henuz bitmedi. Once tum maclari tamamla.' });
    }

    if (db.sessionHasResults(sid)) {
      return res.status(400).json({
        error: 'Bu oturumun sonuclari zaten klasmana islendi. Cift sayim yapilmaz.'
      });
    }

    const standings = tournament.computeFinalStandings(s.tournament_id);
    // Dilim 5c-1: Ustalar oturumu ise points_override_json kullan
    const sessionPoints = s.points_override_json ? safeParse(s.points_override_json) : null;
    const points = (s.is_masters && sessionPoints) ? sessionPoints : (safeParse(comp.points_json) || {});
    const defaultPts = points['default'] != null ? +points['default'] : 0;

    // Atis istatistiklerini tournamentPlayerReport'tan al, player_id -> shotStats
    // Doubles entry'lerinde ayni rapor satiri iki oyuncuya da yazilir.
    const shotByPlayer = {};
    try {
      const report = db.tournamentPlayerReport(s.tournament_id);
      for (const r of report) {
        const m3da = (r.darts_thrown > 0)
          ? (r.total_score / r.darts_thrown) * 3
          : 0;
        const sStats = {
          total_score:   r.total_score   || 0,
          darts_thrown:  r.darts_thrown  || 0,
          tons:          r.tons          || 0,
          ton_plus:      r.ton_plus      || 0,
          one_eighty:    r.one_eighty    || 0,
          high_outs:     r.high_outs     || 0,
          best_checkout: r.best_checkout || 0,
          match_3da:     m3da,
        };
        const p1id = r.entry?.player1?.id;
        const p2id = r.entry?.player2?.id;
        if (p1id) shotByPlayer[p1id] = sStats;
        if (p2id) shotByPlayer[p2id] = sStats;
      }
    } catch (err) {
      console.warn('[finalize] shot stats warning:', err.message);
    }

    // Tek transaction icinde yaz (cift sayim/yarim yazim risksiz)
    const tx = db.db.transaction(() => {
      for (const row of standings) {
        const pid = row.player_id;
        if (!pid) continue;
        const pts = pointsForRow(points, row.position, defaultPts);

        // session_results
        db.recordSessionResult(sid, compId, pid, row.position, pts);

        // Birikimli istatistik
        const isPodium = {
          first_place:  row.position === 1 ? 1 : 0,
          second_place: row.position === 2 ? 1 : 0,
          third_place:  row.position === 3 ? 1 : 0,
        };
        db.addToCompetitionPlayerStats(compId, pid, {
          total_points: pts,
          sessions_played: 1,
          matches_won:  row.wins || 0,
          matches_lost: row.losses || 0,
          legs_won:     row.legs_won || 0,
          legs_lost:    row.legs_lost || 0,
          ...isPodium,
        });
        if (shotByPlayer[pid]) {
          db.addShotStatsToCompetitionPlayer(compId, pid, shotByPlayer[pid]);
        }

        // Doubles: ikinci oyuncuya da ayni katki (eger varsa)
        if (row.p2_player_id) {
          db.recordSessionResult(sid, compId, row.p2_player_id, row.position, pts);
          db.addToCompetitionPlayerStats(compId, row.p2_player_id, {
            total_points: pts,
            sessions_played: 1,
            matches_won:  row.wins || 0,
            matches_lost: row.losses || 0,
            legs_won:     row.legs_won || 0,
            legs_lost:    row.legs_lost || 0,
            ...isPodium,
          });
          if (shotByPlayer[row.p2_player_id]) {
            db.addShotStatsToCompetitionPlayer(compId, row.p2_player_id, shotByPlayer[row.p2_player_id]);
          }
        }
      }
      // Session'i finished isaretle
      db.updateSession(sid, { status: 'finished', finished_at: new Date().toISOString() });
    });
    tx();

    scheduleBroadcast();
    res.json({ ok: true, recorded: standings.length });
  } catch (e) {
    console.error('POST finalize:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── Excel raporu indir (Dilim 5a) ──────────────────────────────────
// GET /api/competitions/:id/report.xlsx
// 4 sekmeli rapor: Özet, Klasman, Oturum Sonuçları, Maç İstatistikleri
app.get('/api/competitions/:id/report.xlsx', auth.requireAuth, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Yarışma bulunamadı' });

    const buf = competitionReport.buildCompetitionWorkbook(compId, userId);
    const fname = competitionReport.safeFilename(`${comp.name || 'yarisma'}-${compId}`) + '.xlsx';

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    // RFC 5987 — Türkçe karakterli dosya adlarını UTF-8 ile gönder
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${fname.replace(/[^\x20-\x7E]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(fname)}`
    );
    res.setHeader('Content-Length', buf.length);
    res.end(buf);
  } catch (e) {
    console.error('GET /api/competitions/:id/report.xlsx:', e);
    if (e.code === 'XLSX_NOT_INSTALLED') {
      return res.status(503).json({ error: e.message });
    }
    res.status(500).json({ error: e.message || 'Rapor üretilemedi' });
  }
});

// Sil — sadece pending (turnuva henuz baslamamis) oturumlar silinebilir
app.delete('/api/competitions/:id/sessions/:sid', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const sid = +req.params.sid;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    const s = db.sessionById(sid);
    if (!s || s.competition_id !== compId) return res.status(404).json({ error: 'Oturum bulunamadi' });

    // Turnuva durumu kontrol et
    // Kural: finished turnuva silinemez (klasmana islenmis veri kaybolmasin).
    // draft + running silinebilir — running maclar varsa onlar da temizlenir.
    if (s.tournament_id) {
      const t = db.tournamentById(s.tournament_id);
      if (t && t.status === 'finished') {
        if (db.sessionHasResults(sid)) {
          return res.status(400).json({
            error: 'Bu oturumun sonuclari klasmana islenmis. Once klasmandan geri al.'
          });
        }
        // Finished ama henuz finalize edilmemis — silmeye izin ver
      }
      // Turnuva varsa onu da temizle
      db.deleteTournament(s.tournament_id);
    }

    // league_day: bağlı round başlatılmışsa silme — kullanıcı yanlışlıkla veri kaybetmesin.
    // Henüz başlatılmamış round'lar otomatik "free" olur (FK ON DELETE SET NULL).
    if (s.session_type === 'league_day') {
      const schedule = db.leagueSchedule(compId);
      const startedHere = schedule.filter(r => r.session_id === sid && r.tournament_id);
      if (startedHere.length > 0) {
        return res.status(400).json({
          error: `Bu güne baglı ${startedHere.length} round zaten baslatılmis. Önce round'ları başka güne taşı veya bitir.`
        });
      }
    }

    db.deleteSession(sid);
    scheduleBroadcast();
    res.json({ ok: true });
  } catch (e) {
    console.error('DELETE /api/competitions/:id/sessions/:sid:', e);
    res.status(500).json({ error: e.message });
  }
});

// Oturum detay (session.html için)
app.get('/api/competitions/:compId/sessions/:sid/detail', auth.requireAuth, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.compId;
    const sid = +req.params.sid;
    // compId = 0 ise session_id ile comp bul
    const s = db.sessionById(sid);
    if (!s) return res.status(404).json({ error: 'Oturum bulunamadı' });
    const comp = db.competitionById(s.competition_id, userId);
    if (!comp) return res.status(403).json({ error: 'Erişim yok' });
    let tournament_status = null;
    if (s.tournament_id) {
      const t = db.tournamentById(s.tournament_id);
      if (t) tournament_status = t.status;
    }
    const results_recorded = db.sessionHasResults(sid);
    res.json({ ...s, tournament_status, results_recorded });
  } catch (e) {
    console.error('GET /api/competitions/:compId/sessions/:sid/detail:', e);
    res.status(500).json({ error: e.message });
  }
});

// Turnuva maçları (oyuncu isimleriyle) — session.html için
app.get('/api/matches/for-tournament/:tid', auth.requireAuth, (req, res) => {
  try {
    const tid = +req.params.tid;
    const t = db.tournamentById(tid);
    if (!t || t.user_id !== req.session.userId) return res.status(403).json({ error: 'Erişim yok' });
    res.json(enrichTournamentMatches(tid));
  } catch (e) {
    console.error('GET /api/matches/for-tournament:', e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Lig Planı Endpoint'leri ----

// Lig planını getir (round + eşleşmeler + session durumları)
app.get('/api/competitions/:id/schedule', auth.requireAuth, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    const schedule = db.leagueSchedule(compId);
    res.json({ plan_generated: !!comp.plan_generated, schedule });
  } catch (e) {
    console.error('GET /api/competitions/:id/schedule:', e);
    res.status(500).json({ error: e.message });
  }
});

// Lig planını oluştur (Berger). Henüz oturum yoksa otomatik "1. Gün" açar
// ve tüm round'ları o güne bağlar — organizatör roundları o gün altında istediği
// sırada başlatabilsin diye.
app.post('/api/competitions/:id/plan', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    if (comp.type !== 'league') return res.status(400).json({ error: 'Sadece lig formatinda plan uretilir' });
    if (comp.status === 'finished') return res.status(400).json({ error: 'Bitmis lig planlanamaz' });

    const result = db.generateLeaguePlan(compId, userId);

    // Plan ürettikten sonra: hiç oturum yoksa otomatik bir "1. Gün" yarat.
    // Plan yenilenirken zaten oturum varsa, mevcut yapıyı koru — sadece
    // henüz hiçbir güne bağlanmamış yeni round'ları en eski (ilk) güne bağla.
    let autoCreatedSession = null;
    const existingSessions = db.sessionsForCompetition(compId);
    let targetSessionId = null;

    if (existingSessions.length === 0) {
      autoCreatedSession = db.createSession({
        competition_id: compId,
        user_id: userId,
        session_number: 1,
        name: '1. Gün',
        session_date: new Date().toISOString().slice(0, 10),
        session_type: 'league_day',
        status: 'pending',
      });
      targetSessionId = autoCreatedSession.id;
    } else {
      // İlk gün (en küçük session_number) — yeni başlatılmamış round'ları oraya bağlayalım
      const firstSession = existingSessions[0];
      if (firstSession && firstSession.session_type === 'league_day') {
        targetSessionId = firstSession.id;
      }
    }

    if (targetSessionId) {
      const schedule = db.leagueSchedule(compId);
      for (const r of schedule) {
        if (!r.session_id) {
          db.linkRoundToSession(compId, r.round_number, targetSessionId, null);
        }
      }
    }

    scheduleBroadcast();
    res.json({ ok: true, ...result, auto_session: autoCreatedSession, target_session_id: targetSessionId });
  } catch (e) {
    console.error('POST /api/competitions/:id/plan:', e);
    res.status(400).json({ error: e.message });
  }
});

// Lig round'unu oturum içinde başlat
// body: { round_number, game_mode?, legs_to_win?, sets_to_win? }
app.post('/api/competitions/:id/sessions/:sid/start-round', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const sid = +req.params.sid;
    const roundNumber = +req.body.round_number;
    if (!roundNumber) return res.status(400).json({ error: 'round_number gerekli' });

    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    const s = db.sessionById(sid);
    if (!s || s.competition_id !== compId) return res.status(404).json({ error: 'Oturum bulunamadi' });

    // Round zaten başlatılmış mı?
    const schedule = db.leagueSchedule(compId);
    const roundData = schedule.find(r => r.round_number === roundNumber);
    if (!roundData) return res.status(404).json({ error: `Round ${roundNumber} plan'da bulunamadi` });
    if (roundData.tournament_id) return res.status(400).json({ error: `Round ${roundNumber} zaten baslatildi` });
    if (!roundData.pairs || roundData.pairs.length === 0) {
      return res.status(400).json({ error: 'Bu round icin eslesmeler bulunamadi' });
    }

    const gameMode = req.body.game_mode || comp.game_mode || '501';
    const legsToWin = req.body.legs_to_win || comp.legs_to_win || 2;
    const setsToWin = req.body.sets_to_win || comp.sets_to_win || 1;
    const tName = `${comp.name} — ${roundNumber}. Round`;

    const t = tournament.createLeagueRoundTournament({
      user_id: userId,
      name: tName,
      game_mode: gameMode,
      team_mode: comp.team_mode || 'singles',
      legs_to_win: legsToWin,
      sets_to_win: setsToWin,
      pairs: roundData.pairs,
    });

    // Round'u bu oturuma ve turnuvaya bağla
    db.linkRoundToSession(compId, roundNumber, sid, t.id);

    // Oturumu running yap
    if (s.status === 'pending' || s.status === 'planned') {
      db.updateSession(sid, { status: 'running' });
    }
    if (comp.status === 'draft') {
      db.updateCompetition(compId, userId, { status: 'running' });
    }

    // Board atama kuralları:
    //   1) Atanmamış board → bu round'a al
    //   2) Bağlı turnuva finished → bu round'a al
    //   3) Aynı ligin BAŞKA round'una bağlı + şu an boşta (current_match_id yok) → bu round'a al
    //      Federasyon: farklı bir lig/turnuvanın board'una dokunma.
    let claimedBoards = 0;
    const claimLog = [];
    try {
      // Bu lige ait tüm tournament_id'leri çıkar (mevcut + bu yeni)
      const myLeagueTids = new Set(
        (db.leagueSchedule(compId) || [])
          .map(r => r.tournament_id)
          .filter(Boolean)
      );
      myLeagueTids.add(t.id);

      const myBoards = db.allBoards(userId);
      console.log(`[start-round] comp=${compId} round=${roundNumber} new_tid=${t.id} my_boards=${myBoards.length} league_tids=[${[...myLeagueTids].join(',')}]`);
      for (const b of myBoards) {
        const before = b.tournament_id;
        const cur = b.current_match_id;
        if (!b.tournament_id) {
          db.setBoardTournament(b.id, t.id); claimedBoards++;
          claimLog.push(`B${b.id}(${b.name}): tid=NULL → ${t.id} ✓`);
          continue;
        }
        const bt = db.tournamentById(b.tournament_id);
        if (!bt || bt.status === 'finished') {
          db.setBoardTournament(b.id, t.id); claimedBoards++;
          claimLog.push(`B${b.id}(${b.name}): tid=${before} (bitmiş) → ${t.id} ✓`);
          continue;
        }
        // Aynı ligin başka round'una bağlı + boşta?
        const sameLeague = myLeagueTids.has(b.tournament_id);
        const idle = !b.current_match_id || b.status === 'idle';
        if (sameLeague && idle) {
          db.setBoardTournament(b.id, t.id); claimedBoards++;
          claimLog.push(`B${b.id}(${b.name}): tid=${before} (aynı lig, boş) → ${t.id} ✓`);
        } else {
          claimLog.push(`B${b.id}(${b.name}): tid=${before} cur_match=${cur} status=${b.status} sameLeague=${sameLeague} idle=${idle} → atlanıyor`);
        }
      }
      for (const line of claimLog) console.log('  ' + line);
    } catch (e) { console.warn('[start-round] board claim:', e.message); }

    // Maçları board'lara dağıt (eksikti — turnuva oluştu ama scheduler tetiklenmemişti)
    try {
      const readyBefore = db.pendingReadyMatches(userId).filter(m => m.tournament_id === t.id);
      console.log(`[start-round] scheduler öncesi: round_t=${t.id} ready_matches=${readyBefore.length} (board_id'leri: ${readyBefore.map(m => m.board_id).join(',')})`);
      scheduler.assignPendingMatches(io, userId);
      const readyAfter = db.pendingReadyMatches(userId).filter(m => m.tournament_id === t.id);
      const assigned = readyAfter.filter(m => m.board_id != null).length;
      const stillReady = readyAfter.filter(m => !m.board_id).length;
      console.log(`[start-round] scheduler sonrası: atandı=${assigned}, hâlâ_bekleyen=${stillReady}`);
    } catch (e) { console.warn('[start-round] scheduler:', e.message); }

    scheduleBroadcast();
    res.json({ ok: true, tournament_id: t.id, round_number: roundNumber, claimed_boards: claimedBoards });
  } catch (e) {
    console.error('POST /api/competitions/:id/sessions/:sid/start-round:', e);
    res.status(400).json({ error: e.message });
  }
});

// Lig round'unu başka bir güne taşı (henüz başlatılmamış olmalı).
// body: { session_id }
app.post('/api/competitions/:id/rounds/:roundNumber/move', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const roundNumber = +req.params.roundNumber;
    const targetSid = +req.body.session_id;
    if (!targetSid) return res.status(400).json({ error: 'session_id gerekli' });

    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    if (comp.type !== 'league') return res.status(400).json({ error: 'Sadece lig roundu tasinabilir' });

    const target = db.sessionById(targetSid);
    if (!target || target.competition_id !== compId) return res.status(404).json({ error: 'Hedef oturum bulunamadi' });
    if (target.session_type !== 'league_day') return res.status(400).json({ error: 'Hedef bir lig gunu olmali' });

    const schedule = db.leagueSchedule(compId);
    const round = schedule.find(r => r.round_number === roundNumber);
    if (!round) return res.status(404).json({ error: `Round ${roundNumber} planda yok` });
    if (round.tournament_id) return res.status(400).json({ error: `Round ${roundNumber} zaten baslatildi, tasinamaz` });

    db.linkRoundToSession(compId, roundNumber, targetSid, null);
    scheduleBroadcast();
    res.json({ ok: true, round_number: roundNumber, session_id: targetSid });
  } catch (e) {
    console.error('POST /api/competitions/:id/rounds/:roundNumber/move:', e);
    res.status(400).json({ error: e.message });
  }
});

// Atış istatistiklerini geriye dönük yaz (eski finalize edilmiş round'lar için).
// Bug fix sonrası mevcut data için tek seferlik bir kurtarma.
app.post('/api/competitions/:id/backfill-shot-stats', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const result = db.backfillShotStatsForCompetition(compId, userId);
    scheduleBroadcast();
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('POST /api/competitions/:id/backfill-shot-stats:', e);
    res.status(400).json({ error: e.message });
  }
});

// Lig round'unu finalize et — round'un mini turnuvası bittiyse oyuncu istatistiklerini
// klasmana yansıtır. Idempotent.
app.post('/api/competitions/:id/rounds/:roundNumber/finalize', auth.requireOrganizer, (req, res) => {
  try {
    const userId = req.session.userId;
    const compId = +req.params.id;
    const roundNumber = +req.params.roundNumber;
    const comp = db.competitionById(compId, userId);
    if (!comp) return res.status(404).json({ error: 'Bulunamadi' });
    if (comp.type !== 'league') return res.status(400).json({ error: 'Sadece lig formatinda round finalize edilebilir' });

    const result = db.recordLeagueRoundResults(compId, roundNumber, userId);
    if (result && result.already) {
      return res.status(400).json({ error: 'Bu round zaten klasmana islendi (cift sayim yapilmaz).' });
    }
    scheduleBroadcast();
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('POST /api/competitions/:id/rounds/:roundNumber/finalize:', e);
    res.status(400).json({ error: e.message });
  }
});

// Yardimci: JSON parse hatasi atmasin
function safeParse(s) {
  if (!s) return null;
  if (typeof s !== 'string') return s;
  try { return JSON.parse(s); } catch { return null; }
}

// Turnuva maclarini oyuncu isimleriyle zenginlestir (braket render icin) — session.html
// ve public izleyici sayfasi ayni veriyi kullanir.
function enrichTournamentMatches(tid) {
  const matches = db.matchesForTournament(tid);
  const entries = db.entriesForTournament(tid);
  const entryMap = {};
  for (const e of entries) {
    const p1 = e.player1_id ? db.playerById(e.player1_id) : null;
    entryMap[e.id] = { player_id: e.player1_id, name: p1 ? p1.name : `#${e.player1_id}` };
  }
  return matches.map(m => ({
    ...m,
    p1_name: m.entry1_id ? (entryMap[m.entry1_id]?.name || '?') : null,
    p2_name: m.entry2_id ? (entryMap[m.entry2_id]?.name || '?') : null,
  }));
}

// Pozisyon → ulasilan tur (stage) anahtari.
// computeFinalStandings esit pozisyonlar uretir (1, 2, 3, 5, 9, 17, ...).
// Birinci=1, Final(ikinci/runner-up)=2, Yari final=3-4, Ceyrek final=5-8,
// Son 16=9-16, Son 32=17-32, Son 64=33-64, Son 128=65-128, Son 256=129-256, Diger=257+.
function positionToStage(pos) {
  const p = +pos;
  if (!(p >= 1)) return 'diger';
  if (p === 1) return 'birinci';
  if (p === 2) return 'final';
  if (p <= 4) return 'yari_final';
  if (p <= 8) return 'ceyrek_final';
  if (p <= 16) return 'son_16';
  if (p <= 32) return 'son_32';
  if (p <= 64) return 'son_64';
  if (p <= 128) return 'son_128';
  if (p <= 256) return 'son_256';
  return 'diger';
}

// Bir standings satiri icin puani coz: once tur (stage) anahtari, yoksa
// geriye donuk uyumluluk icin eski pozisyon anahtari ("1","2"...), yoksa default.
function pointsForRow(points, position, defaultPts) {
  const stageKey = positionToStage(position);
  if (points[stageKey] != null) return +points[stageKey];
  const posKey = String(position);
  if (points[posKey] != null) return +points[posKey];
  return defaultPts;
}

// Test/require modunda yardımcıları dışa aç ve sunucuyu BAŞLATMA.
// (Top-level return CommonJS modülünde geçerlidir — Node modülü fonksiyonla sarar.)
module.exports = { positionToStage, pointsForRow };
if (require.main !== module) return;

// --- Start ---
const PORT = process.env.PORT || 3000;
db.init();

// Açılış özet log'u — her deploy sonrası DB sağlam mı görmek için.
// Eğer kullanıcı sayısı sıfıra düşerse (önceki deploy'da > 0 idi), kalıcı disk
// devre dışı kalmış demektir. Logları izleyerek erken yakalanır.
try {
  const userCount  = db.db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const tourCount  = db.db.prepare('SELECT COUNT(*) AS n FROM tournaments').get().n;
  const playerCount = db.db.prepare('SELECT COUNT(*) AS n FROM players').get().n;
  console.log(`[db] Snapshot — users: ${userCount}, tournaments: ${tourCount}, players: ${playerCount}`);
} catch (e) {
  console.error('[db] Snapshot log hatası:', e.message);
}

scheduler.init(io);

// Startup'ta scheduler'i bir kez çalıştır: önceki çalışmada askıda kalan
// (board'a atanmamış ready maç + boş board) durumları toparlasın.
// Aksi halde restart sonrası kullanıcı bir tetikleyici (board patch, round bitti vs.)
// olana kadar maçlar gelmez.
// Startup onarımı: bitmiş ama kazananı/kaybedeni sonraki maça aktarılmamış maçları
// yeniden işle (Kas 2026 — cricket modlarında aktarım yapılmıyordu). Idempotent.
try {
  const rows = db.db.prepare(`
    SELECT m.id FROM matches m
    JOIN tournaments t ON t.id = m.tournament_id
    LEFT JOIN matches nw ON nw.id = m.next_winner_match_id
    LEFT JOIN matches nl ON nl.id = m.next_loser_match_id
    WHERE t.status = 'running' AND m.status = 'finished' AND m.winner_entry_id IS NOT NULL
      AND m.team_phase_match_id IS NULL
      AND (
        (nw.id IS NOT NULL AND (CASE m.next_winner_slot WHEN 1 THEN nw.entry1_id ELSE nw.entry2_id END) IS NULL)
        OR (nl.id IS NOT NULL AND m.entry1_id IS NOT NULL AND m.entry2_id IS NOT NULL
            AND (CASE m.next_loser_slot WHEN 1 THEN nl.entry1_id ELSE nl.entry2_id END) IS NULL)
      )
    ORDER BY m.id`).all();
  for (const r of rows) { try { tournament.onMatchFinished(r.id); } catch (e) { console.warn('[startup] onarım', r.id, e.message); } }
  if (rows.length) console.log('[startup] braket onarımı:', rows.length, 'maç yeniden işlendi');
} catch (e) { console.warn('[startup] braket onarım hatası:', e.message); }

try {
  scheduler.assignPendingMatches(io, null);
  console.log('[startup] scheduler bir kez çalıştırıldı.');
} catch (e) {
  console.warn('[startup] scheduler hatası:', e.message);
}

function getLanAddresses() {
  const os = require('os');
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const ni of ifs[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push({ iface: name, addr: ni.address });
    }
  }
  return out;
}

server.listen(PORT, '0.0.0.0', () => {
  const lan = getLanAddresses();
  console.log(`\n🎯 Dart Tournament sunucusu çalışıyor`);
  console.log(`   Yerel:        http://localhost:${PORT}`);
  console.log(`   Organizatör:  http://localhost:${PORT}/organizer.html`);
  console.log(`   Board:        http://localhost:${PORT}/board.html`);
  console.log(`   İzleyici:     http://localhost:${PORT}/viewer.html`);
  console.log(`   TV modu:      http://localhost:${PORT}/tv.html`);
  if (lan.length) {
    console.log(`\n📱 Tabletlerden bağlanmak için (aynı Wi-Fi'da olmalı):`);
    for (const { iface, addr } of lan) {
      console.log(`   ${iface.padEnd(12)} http://${addr}:${PORT}`);
    }
    console.log(`   Tablet → Board:  http://${lan[0].addr}:${PORT}/board.html`);
    console.log(`   TV/salon ekranı: http://${lan[0].addr}:${PORT}/tv.html`);
  } else {
    console.log(`\n⚠️  Aktif LAN arayüzü bulunamadı — kabloya/Wi-Fi'a bağlı mısın?`);
  }
  console.log('');
  // Bulut yedekleme zamanlayıcısı — env var'lar set ise periyodik yedek alır,
  // değilse sessizce kapalı kalır (davranış değişmez).
  try {
    backup.startSchedule();
  } catch (e) {
    console.warn('[backup] zamanlayıcı başlatılamadı:', e.message);
  }
});
