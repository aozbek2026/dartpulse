// SQLite veritabanı katmanı - better-sqlite3 ile senkron erişim
const path = require('path');
const Database = require('better-sqlite3');

// Güvenlik: production'da DB_PATH AÇIK olmak zorunda. Yoksa kalıcı diske değil
// geçici filesystem'e yazardık — her deploy'da kullanıcılar/turnuvalar uçar.
// Bu kontrol o regresyonu kalıcı olarak engeller (eski sürüm canlı kalır).
if (process.env.NODE_ENV === 'production' && !process.env.DB_PATH) {
  console.error('[FATAL] DB_PATH env var production\'da set değil. Geçici filesystem kullanılırsa kullanıcı/turnuva kayıtları uçar.');
  console.error('[FATAL] Render: render.yaml -> envVars.DB_PATH = /data/data.db olmalı ve disk mount /data duruyor olmalı.');
  process.exit(1);
}

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data.db');

// Açılışta yolu logla — Render Logs'unda her deploy sonrası DB nerede görünür.
console.log(`[db] DB_PATH = ${DB_PATH}`);

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function init() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      name TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS players (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      name TEXT NOT NULL,
      nickname TEXT,
      account_user_id INTEGER,  -- online kayıttan gelen oyuncunun hesabı (elle eklenende NULL)
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS boards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      tournament_id INTEGER,        -- null = "Genel" (her turnuvaya atanabilir)
      name TEXT NOT NULL,
      status TEXT DEFAULT 'idle',  -- idle | busy
      current_match_id INTEGER,
      last_winner_entry_id INTEGER,  -- "kazanan hakemlik" için: bu board'da son biten maçın galibi
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(tournament_id) REFERENCES tournaments(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS tournaments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      name TEXT NOT NULL,
      game_mode TEXT NOT NULL,        -- '501' | '701' | '1001' | 'cricket'
      team_mode TEXT NOT NULL,        -- 'singles' | 'doubles'
      legs_to_win INTEGER DEFAULT 2,  -- best of (2*legs_to_win - 1)
      sets_to_win INTEGER DEFAULT 1,  -- 1 = legs only, >1 = sets mode
      status TEXT DEFAULT 'draft',    -- draft | running | finished
      config_json TEXT,               -- extra config
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tournament_id INTEGER NOT NULL,
      slot INTEGER NOT NULL,
      player1_id INTEGER NOT NULL,
      player2_id INTEGER,  -- doubles
      seed INTEGER,        -- seri başı (null = kurayla yerleşen)
      FOREIGN KEY(tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
    );

    -- Turnuva etkinlik / kayıt ayarları (Turnuva Kayıt Sistemi — Dilim D)
    -- 'tournaments' tablosuna dokunmadan, ayrı tabloda saklanır (1:1, opsiyonel).
    -- Kayıt yoksa turnuva eski "elle ekleme" akışıyla aynen çalışır.
    CREATE TABLE IF NOT EXISTS tournament_event_settings (
      tournament_id INTEGER PRIMARY KEY,
      reg_enabled INTEGER DEFAULT 0,       -- online kayıt açık
      checkin_enabled INTEGER DEFAULT 0,   -- gün-içi check-in
      stats_to_profile INTEGER DEFAULT 0,  -- istatistik katılımcı profiline işlensin
      category TEXT,                       -- kategori (Erkekler, Kadınlar, Veteran…)
      capacity INTEGER,                    -- kontenjan (NULL = sınırsız)
      reg_deadline TEXT,                   -- son kayıt tarihi
      checkin_time TEXT,                   -- check-in saati
      event_date TEXT,                     -- etkinlik tarihi
      description TEXT,                    -- açıklama
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
    );

    -- İzleyici paylaşım token'i (gizli link) — 'tournaments' şemasına dokunmadan
    -- ayrı tabloda saklanır (1:1, opsiyonel). Kayıt yoksa paylaşım kapalı demektir.
    -- Lig/sezondaki competitions.public_token ile aynı mantık.
    CREATE TABLE IF NOT EXISTS tournament_share (
      tournament_id INTEGER PRIMARY KEY,
      public_token TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
    );

    -- Online kayıt / yedek liste (Turnuva Kayıt Sistemi — Dilim E)
    -- status: registered | waitlisted | checked_in | confirmed | withdrawn | no_show
    -- player_id: Confirm (Dilim F) anında players tablosuna bağlanır, başta NULL.
    CREATE TABLE IF NOT EXISTS registrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tournament_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'registered',
      reg_order INTEGER NOT NULL DEFAULT 0,
      player_id INTEGER,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(tournament_id, user_id),
      FOREIGN KEY(tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS stages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tournament_id INTEGER NOT NULL,
      stage_index INTEGER NOT NULL,
      format TEXT NOT NULL,           -- 'single_elim' | 'double_elim' | 'round_robin'
      status TEXT DEFAULT 'pending',  -- pending | running | finished
      qualifier_count INTEGER,        -- RR stage için kaç kişi bir sonraki stage'e geçer
      config_json TEXT,
      FOREIGN KEY(tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tournament_id INTEGER NOT NULL,
      stage_id INTEGER NOT NULL,
      bracket TEXT,                   -- winners | losers | final | group | rr
      round INTEGER,
      match_index INTEGER,
      entry1_id INTEGER,
      entry2_id INTEGER,
      winner_entry_id INTEGER,
      status TEXT DEFAULT 'pending',  -- pending | ready | live | finished
      board_id INTEGER,
      current_leg INTEGER DEFAULT 1,
      current_set INTEGER DEFAULT 1,
      p1_sets INTEGER DEFAULT 0,
      p2_sets INTEGER DEFAULT 0,
      p1_legs INTEGER DEFAULT 0,
      p2_legs INTEGER DEFAULT 0,
      p1_leg_score INTEGER,           -- remaining score (for 501/701/1001)
      p2_leg_score INTEGER,
      starter_slot INTEGER DEFAULT 1, -- which player throws first this leg
      current_turn INTEGER DEFAULT 1, -- 1 | 2
      cricket_state_json TEXT,        -- Cricket için marks durumu
      cricket_undo_json TEXT,         -- Son visit öncesi snapshot (GERİ AL için)
      next_winner_match_id INTEGER,   -- bracket ilerletme
      next_winner_slot INTEGER,
      next_loser_match_id INTEGER,    -- double-elim
      next_loser_slot INTEGER,
      scorer_entry_id INTEGER,        -- yazıcı-hakem olarak atanan entry
      legs_to_win INTEGER,            -- null → turnuva varsayılanı; round başına override
      sets_to_win INTEGER,            -- null → turnuva varsayılanı; round başına override
      is_reset_final INTEGER DEFAULT 0, -- çift elemede 2. grand final (reset match)
      is_walkover INTEGER DEFAULT 0,   -- 1 = rakip gelmedi, istatistiklere sayılmaz
      team_phase_match_id INTEGER,     -- takım maçına bağlıysa
      finished_at TEXT,
      FOREIGN KEY(tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE,
      FOREIGN KEY(stage_id) REFERENCES stages(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS throws (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id INTEGER NOT NULL,
      leg_index INTEGER NOT NULL,
      set_index INTEGER NOT NULL,
      player_slot INTEGER NOT NULL,   -- 1 | 2
      score INTEGER NOT NULL,         -- 0..180 (3-dart toplamı)
      remaining_after INTEGER,
      bust INTEGER DEFAULT 0,
      is_finish INTEGER DEFAULT 0,
      darts_used INTEGER DEFAULT 3,   -- visit'te kullanılan ok sayısı (1/2/3); checkout'ta < 3 olabilir
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(match_id) REFERENCES matches(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS _migrations (
      key TEXT PRIMARY KEY,
      applied_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS team_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      name TEXT NOT NULL,
      team1_name TEXT NOT NULL,
      team2_name TEXT NOT NULL,
      status TEXT DEFAULT 'draft',     -- draft | running | finished
      team1_score REAL DEFAULT 0,
      team2_score REAL DEFAULT 0,
      teams_json TEXT,                 -- {"team1":["Ali","Mehmet"], "team2":["Fatma",...]}
      bracket_json TEXT,               -- opsiyonel playoff bracket
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS team_phases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_event_id INTEGER NOT NULL,
      user_id INTEGER,
      phase_type TEXT NOT NULL,         -- 'singles' | 'beer' | 'doubles'
      phase_order INTEGER NOT NULL,     -- 1, 2, 3
      enabled INTEGER DEFAULT 1,
      point_value REAL DEFAULT 1,       -- her maç galibi kazanır (beer'de toplam)
      match_count INTEGER DEFAULT 0,    -- kaç 1v1 / çift eşleşmesi
      legs_to_win INTEGER DEFAULT 3,
      sets_to_win INTEGER DEFAULT 1,
      game_mode TEXT DEFAULT '501',
      game_config_json TEXT,
      status TEXT DEFAULT 'pending',    -- pending | running | finished
      FOREIGN KEY(team_event_id) REFERENCES team_events(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS team_phase_matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_phase_id INTEGER NOT NULL,
      user_id INTEGER,
      match_order INTEGER NOT NULL,
      team1_player TEXT,                -- serbest metin (oyuncu adı)
      team2_player TEXT,
      game_mode TEXT DEFAULT '501',
      legs_to_win INTEGER DEFAULT 3,
      sets_to_win INTEGER DEFAULT 1,
      game_config_json TEXT,
      winner_slot INTEGER,              -- 1 | 2 | null
      team1_legs INTEGER DEFAULT 0,
      team2_legs INTEGER DEFAULT 0,
      walkover INTEGER DEFAULT 0,       -- 1 = hükmen
      status TEXT DEFAULT 'pending',    -- pending | live | finished
      match_id INTEGER,                 -- board maçına bağlı ise FK
      FOREIGN KEY(team_phase_id) REFERENCES team_phases(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS match_stats (
      match_id INTEGER NOT NULL,
      player_slot INTEGER NOT NULL,
      total_score INTEGER DEFAULT 0,   -- toplanan tüm puan (atılan)
      darts_thrown INTEGER DEFAULT 0,  -- her el 3 dart varsayılır
      turns INTEGER DEFAULT 0,
      legs_won INTEGER DEFAULT 0,
      sets_won INTEGER DEFAULT 0,
      best_checkout INTEGER DEFAULT 0,
      tons INTEGER DEFAULT 0,          -- 100-139 atışlar
      ton_plus INTEGER DEFAULT 0,      -- 140-179
      one_eighty INTEGER DEFAULT 0,    -- 180
      high_outs INTEGER DEFAULT 0,     -- 100+ checkout sayısı
      darts_in_finished_legs INTEGER DEFAULT 0, -- kazanılan legler için toplam dart
      PRIMARY KEY(match_id, player_slot),
      FOREIGN KEY(match_id) REFERENCES matches(id) ON DELETE CASCADE
    );

    -- Tablet offline kuyruğu için idempotency: her atışın tablet tarafında ürettiği
    -- benzersiz client_id burada tutulur. Bağlantı koptuğunda yeniden gönderilen aynı
    -- atış (cevap dönerken kopmuş olabilir) çift işlenmesin diye endpoint önce buraya
    -- bakar. Yeni tablo — mevcut şemaya dokunmaz (bkz. Kod konvansiyonu #8).
    CREATE TABLE IF NOT EXISTS applied_client_throws (
      client_id TEXT PRIMARY KEY,
      match_id INTEGER,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    -- Biten turnuvanın hazır kopyası (arşiv). Yeni tablo — mevcut şemaya dokunmaz.
    -- fingerprint: maç sayısı + son bitiş + kazananlar + oyuncu adları; veri
    -- değişirse (maç yeniden açıldı, isim düzeltildi) kopya kendiliğinden yenilenir.
    CREATE TABLE IF NOT EXISTS tournament_archives (
      tournament_id INTEGER PRIMARY KEY,
      fingerprint TEXT,
      summary_json TEXT,
      payload_json TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    -- =========================================================
    --  LIG & SEZON SISTEMI (Dilim 1: temel tablolar)
    -- =========================================================
    -- Bir competition: ya bir sezon (acik katilim) ya da bir lig (kapali kadro).
    -- Birden fazla oturum (session) icerir. Her oturum mevcut tournaments tablosuna baglanir.
    CREATE TABLE IF NOT EXISTS competitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'season',     -- 'season' | 'league'
      category TEXT,                           -- 'Erkekler' | 'Kadinlar' | 'Genc Erkekler' | ... (federasyon)
      planned_sessions INTEGER DEFAULT 1,      -- kac oturum yapilacak
      meet_count INTEGER DEFAULT 1,            -- (sadece lig) herkes birbiriyle kac kez
      game_mode TEXT DEFAULT '501',            -- varsayilan oyun modu (her oturumda override edilebilir)
      team_mode TEXT DEFAULT 'singles',        -- 'singles' | 'doubles'
      legs_to_win INTEGER DEFAULT 2,           -- varsayilan
      sets_to_win INTEGER DEFAULT 1,
      points_json TEXT,                        -- {"1":10,"2":7,"3":5,"default":1}
      status TEXT DEFAULT 'draft',             -- draft | running | finished
      config_json TEXT,                        -- ek opsiyonel ayarlar
      public_token TEXT,                       -- izleyici paylasim token'i (gizli link); NULL = paylasim kapali
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Bu competition'a kayitli oyuncu havuzu. Sezonda dinamik (oturumda eklenir),
    -- ligde bastan sabit. Birikimli puan & istatistikler burada tutulur.
    CREATE TABLE IF NOT EXISTS competition_players (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      competition_id INTEGER NOT NULL,
      player_id INTEGER NOT NULL,
      joined_session INTEGER DEFAULT 1,        -- ilk katildigi oturum numarasi
      total_points REAL DEFAULT 0,
      sessions_played INTEGER DEFAULT 0,
      matches_won INTEGER DEFAULT 0,
      matches_lost INTEGER DEFAULT 0,
      legs_won INTEGER DEFAULT 0,
      legs_lost INTEGER DEFAULT 0,
      first_place INTEGER DEFAULT 0,
      second_place INTEGER DEFAULT 0,
      third_place INTEGER DEFAULT 0,
      stats_json TEXT,                         -- atis istatistikleri (3DA, 180, vs)
      UNIQUE(competition_id, player_id),
      FOREIGN KEY(competition_id) REFERENCES competitions(id) ON DELETE CASCADE,
      FOREIGN KEY(player_id) REFERENCES players(id) ON DELETE CASCADE
    );

    -- Bir oturum: bir competition icindeki tek bir gun/hafta.
    -- NOT: Tablo adi 'competition_sessions' (kasitli) - express-session'in
    --      kendi 'sessions' tablosu ile cakismamasi icin.
    -- Bracket mevcut tournaments tablosunda yasar; biz sadece referans tutariz.
    CREATE TABLE IF NOT EXISTS competition_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      competition_id INTEGER NOT NULL,
      user_id INTEGER,
      session_number INTEGER NOT NULL,
      tournament_id INTEGER,                   -- bu oturumun bracket'inin oldugu turnuva
      name TEXT,                               -- "1. Oturum", "Hafta 2", vs
      session_date TEXT,                       -- planlanan tarih (TEXT YYYY-MM-DD)
      status TEXT DEFAULT 'pending',           -- pending | running | finished
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      finished_at TEXT,
      points_override_json TEXT,               -- Dilim 5c-1: Ustalar oturumu icin ozel puan tablosu (null ise comp.points_json)
      is_masters INTEGER DEFAULT 0,            -- 1 ise rozet ve "Ustalar" etiketi gosterilir
      reg_enabled INTEGER DEFAULT 0,           -- Sezon online kayit: 1 ise bu oturum kayit topluyor
      reg_status TEXT DEFAULT 'open',          -- open (kayit acik) | confirmed (bracket kuruldu)
      capacity INTEGER,                        -- kontenjan (NULL = sinirsiz)
      checkin_enabled INTEGER DEFAULT 0,       -- 1 ise gun-ici check-in gerekli (sadece checked_in bracket'e girer)
      FOREIGN KEY(competition_id) REFERENCES competitions(id) ON DELETE CASCADE,
      FOREIGN KEY(tournament_id) REFERENCES tournaments(id) ON DELETE SET NULL
    );

    -- Sezon oturumu online kaydi (Sezon Kayit Sistemi — Dilim 1).
    -- Bagimsiz turnuvalardaki 'registrations' tablosunun sezon esdegeri; ama
    -- competition_sessions.id'ye bagli (bracket henuz yokken kayit toplanabilsin).
    -- status: registered | waitlisted | checked_in | confirmed | withdrawn | no_show
    -- player_id: "Katilimcilari Onayla" aninda baglanir, basta NULL.
    CREATE TABLE IF NOT EXISTS session_registrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,             -- competition_sessions.id
      competition_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'registered',
      reg_order INTEGER NOT NULL DEFAULT 0,
      player_id INTEGER,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(session_id, user_id),
      FOREIGN KEY(session_id) REFERENCES competition_sessions(id) ON DELETE CASCADE,
      FOREIGN KEY(competition_id) REFERENCES competitions(id) ON DELETE CASCADE,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Oturum bitince her oyuncunun aldigi pozisyon ve puan.
    CREATE TABLE IF NOT EXISTS session_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,             -- competition_sessions.id
      competition_id INTEGER NOT NULL,
      player_id INTEGER NOT NULL,
      position INTEGER,                        -- 1, 2, 3, ...
      points REAL DEFAULT 0,
      UNIQUE(session_id, player_id),
      FOREIGN KEY(session_id) REFERENCES competition_sessions(id) ON DELETE CASCADE,
      FOREIGN KEY(competition_id) REFERENCES competitions(id) ON DELETE CASCADE,
      FOREIGN KEY(player_id) REFERENCES players(id) ON DELETE CASCADE
    );

    -- Sadece lig formatinda ozet: kimin kiminle kac kez oynadi (istatistik).
    CREATE TABLE IF NOT EXISTS league_matchups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      competition_id INTEGER NOT NULL,
      player1_id INTEGER NOT NULL,
      player2_id INTEGER NOT NULL,
      meetings_played INTEGER DEFAULT 0,
      meetings_planned INTEGER DEFAULT 0,
      UNIQUE(competition_id, player1_id, player2_id),
      FOREIGN KEY(competition_id) REFERENCES competitions(id) ON DELETE CASCADE
    );

    -- Lig planinin detayi: Berger ile uretilen her eslesme.
    -- session_id: round hangi competition_session'da oynatildi (baslayinca dolar).
    -- tournament_id: round'un matchlerinin oldugu turnuva (baslayinca dolar).
    CREATE TABLE IF NOT EXISTS league_schedule (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      competition_id INTEGER NOT NULL,
      round_number INTEGER NOT NULL,
      meeting_number INTEGER DEFAULT 1,
      player1_id INTEGER NOT NULL,
      player2_id INTEGER NOT NULL,
      session_id INTEGER,
      tournament_id INTEGER,
      results_recorded INTEGER DEFAULT 0,
      shot_stats_recorded INTEGER DEFAULT 0,
      FOREIGN KEY(competition_id) REFERENCES competitions(id) ON DELETE CASCADE,
      FOREIGN KEY(session_id) REFERENCES competition_sessions(id) ON DELETE SET NULL,
      FOREIGN KEY(tournament_id) REFERENCES tournaments(id) ON DELETE SET NULL
    );

    -- Sezon/lig sonu playoff veya Ustalar etkinligi.
    CREATE TABLE IF NOT EXISTS playoffs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      name TEXT NOT NULL,
      playoff_type TEXT DEFAULT 'standard',    -- 'standard' | 'masters'
      source_competition_id INTEGER,           -- standart playoff: kaynak sezon/lig
      source_competitions_json TEXT,           -- masters: birden fazla competition birlesimi
      participants_json TEXT,                  -- manuel secilen oyuncu ID'leri
      points_json TEXT,                        -- bu playoff'a ozel puan tablosu
      tournament_id INTEGER,                   -- bracket'in oldugu turnuva
      status TEXT DEFAULT 'draft',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(tournament_id) REFERENCES tournaments(id) ON DELETE SET NULL
    );
  `);

  // Mevcut DB'ler için kolon ekle (yeni install'lar CREATE TABLE'dan alır)
  const entryCols = db.prepare("PRAGMA table_info(entries)").all().map(c => c.name);
  if (!entryCols.includes('seed')) {
    try { db.exec('ALTER TABLE entries ADD COLUMN seed INTEGER'); } catch {}
  }
  const statCols = db.prepare("PRAGMA table_info(match_stats)").all().map(c => c.name);
  if (!statCols.includes('high_outs')) {
    try { db.exec('ALTER TABLE match_stats ADD COLUMN high_outs INTEGER DEFAULT 0'); } catch {}
  }
  if (!statCols.includes('darts_in_finished_legs')) {
    try { db.exec('ALTER TABLE match_stats ADD COLUMN darts_in_finished_legs INTEGER DEFAULT 0'); } catch {}
  }
  const matchCols = db.prepare("PRAGMA table_info(matches)").all().map(c => c.name);
  if (!matchCols.includes('scorer_entry_id')) {
    try { db.exec('ALTER TABLE matches ADD COLUMN scorer_entry_id INTEGER'); } catch {}
  }
  // Round başına farklı leg/set sayısı için: nullable kolonlar.
  // Null → turnuvanın varsayılan değeri kullanılır (geriye dönük uyum).
  if (!matchCols.includes('legs_to_win')) {
    try { db.exec('ALTER TABLE matches ADD COLUMN legs_to_win INTEGER'); } catch {}
  }
  if (!matchCols.includes('sets_to_win')) {
    try { db.exec('ALTER TABLE matches ADD COLUMN sets_to_win INTEGER'); } catch {}
  }
  if (!matchCols.includes('is_reset_final')) {
    try { db.exec('ALTER TABLE matches ADD COLUMN is_reset_final INTEGER DEFAULT 0'); } catch {}
  }
  if (!matchCols.includes('is_walkover')) {
    try { db.exec('ALTER TABLE matches ADD COLUMN is_walkover INTEGER DEFAULT 0'); } catch {}
  }
  if (!matchCols.includes('team_phase_match_id')) {
    try { db.exec('ALTER TABLE matches ADD COLUMN team_phase_match_id INTEGER'); } catch {}
  }
  if (!matchCols.includes('group_index')) {
    try { db.exec('ALTER TABLE matches ADD COLUMN group_index INTEGER DEFAULT NULL'); } catch {}
  }
  if (!matchCols.includes('p1_sub_turn')) {
    try { db.exec('ALTER TABLE matches ADD COLUMN p1_sub_turn INTEGER DEFAULT 1'); } catch {}
  }
  if (!matchCols.includes('p2_sub_turn')) {
    try { db.exec('ALTER TABLE matches ADD COLUMN p2_sub_turn INTEGER DEFAULT 1'); } catch {}
  }
  // Cricket/FB/Karambol GERİ AL: son visit öncesi snapshot
  if (!matchCols.includes('cricket_undo_json')) {
    try { db.exec('ALTER TABLE matches ADD COLUMN cricket_undo_json TEXT'); } catch {}
  }
  // Board turnuvaya bağlama (boş = genel)
  const boardCols0 = db.prepare("PRAGMA table_info(boards)").all().map(c => c.name);
  if (!boardCols0.includes('tournament_id')) {
    try { db.exec('ALTER TABLE boards ADD COLUMN tournament_id INTEGER'); } catch {}
  }

  // Visit başına dart sayısı: bitiren visit için 1/2/3 olabilir; eski kayıtlar için varsayılan 3.
  const throwCols = db.prepare("PRAGMA table_info(throws)").all().map(c => c.name);
  if (!throwCols.includes('darts_used')) {
    try { db.exec('ALTER TABLE throws ADD COLUMN darts_used INTEGER DEFAULT 3'); } catch {}
  }

  // Multi-organizer: user_id FK'lerini ekle (mevcut DB için migration)
  const playerCols = db.prepare("PRAGMA table_info(players)").all().map(c => c.name);
  if (!playerCols.includes('user_id')) {
    try { db.exec('ALTER TABLE players ADD COLUMN user_id INTEGER'); } catch {}
  }
  const boardCols = db.prepare("PRAGMA table_info(boards)").all().map(c => c.name);
  if (!boardCols.includes('user_id')) {
    try { db.exec('ALTER TABLE boards ADD COLUMN user_id INTEGER'); } catch {}
  }
  if (!boardCols.includes('last_winner_entry_id')) {
    try { db.exec('ALTER TABLE boards ADD COLUMN last_winner_entry_id INTEGER'); } catch {}
  }
  const tournCols = db.prepare("PRAGMA table_info(tournaments)").all().map(c => c.name);
  if (!tournCols.includes('user_id')) {
    try { db.exec('ALTER TABLE tournaments ADD COLUMN user_id INTEGER'); } catch {}
  }
  if (!tournCols.includes('hidden_from_public')) {
    try { db.exec('ALTER TABLE tournaments ADD COLUMN hidden_from_public INTEGER DEFAULT 0'); } catch {}
  }
  // Takım maçı kolon migrasyonları
  const teamEvCols = db.prepare("PRAGMA table_info(team_events)").all().map(c => c.name);
  if (!teamEvCols.includes('bracket_json')) {
    try { db.exec('ALTER TABLE team_events ADD COLUMN bracket_json TEXT'); } catch {}
  }
  if (!teamEvCols.includes('teams_json')) {
    try { db.exec('ALTER TABLE team_events ADD COLUMN teams_json TEXT'); } catch {}
  }

  // Users: e-posta doğrulama + şifre sıfırlama
  const userCols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
  if (!userCols.includes('email_verified')) {
    try { db.exec("ALTER TABLE users ADD COLUMN email_verified INTEGER DEFAULT 0"); } catch {}
  }
  if (!userCols.includes('verify_token')) {
    try { db.exec("ALTER TABLE users ADD COLUMN verify_token TEXT"); } catch {}
  }
  if (!userCols.includes('reset_token')) {
    try { db.exec("ALTER TABLE users ADD COLUMN reset_token TEXT"); } catch {}
  }
  if (!userCols.includes('reset_token_expires')) {
    try { db.exec("ALTER TABLE users ADD COLUMN reset_token_expires INTEGER"); } catch {}
  }
  // Rol & organizatör başvuru altyapısı (Turnuva Kayıt Sistemi — Dilim A)
  if (!userCols.includes('role')) {
    try { db.exec("ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'player'"); } catch {}
  }
  if (!userCols.includes('organizer_status')) {
    // none | pending | approved | rejected
    try { db.exec("ALTER TABLE users ADD COLUMN organizer_status TEXT DEFAULT 'none'"); } catch {}
  }
  if (!userCols.includes('organizer_note')) {
    try { db.exec("ALTER TABLE users ADD COLUMN organizer_note TEXT"); } catch {}
  }
  // Players: online kayıt hesap bağı (Dilim F)
  const playerCols2 = db.prepare("PRAGMA table_info(players)").all().map(c => c.name);
  if (!playerCols2.includes('account_user_id')) {
    try { db.exec("ALTER TABLE players ADD COLUMN account_user_id INTEGER"); } catch {}
  }

  // --- Lig & Sezon migrasyonlari ---
  //
  // ONEMLI HOTFIX (Mayis 2026): 'sessions' tablosu, express-session middleware
  // tarafindan oturum cookie depolama icin kullanilir. Bu tablonun semasi
  // BetterSQLiteStore (server.js icinde) tarafindan tanimlanan tam set olmali:
  //    sid TEXT PRIMARY KEY, sess TEXT NOT NULL, expired_at INTEGER NOT NULL
  //
  // Mevcut DB'de eski bir session library'sinden kalma yanlis semayla tablo
  // olabilir (ornek: 'sid, expired, sess' - connect-sqlite3 stili).
  // Bu durumda DROP edip yeniden yaratiyoruz.
  // Yan etki: aktif oturum cookie'leri gecersiz olur, kullanicilar yeniden giris yapar.
  try {
    const sessRows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").all();
    if (sessRows.length > 0) {
      const sessCols = db.prepare("PRAGMA table_info(sessions)").all().map(c => c.name);
      const isCorrect = sessCols.includes('sid')
                     && sessCols.includes('sess')
                     && sessCols.includes('expired_at');
      if (!isCorrect) {
        console.warn(`[db] HOTFIX: "sessions" tablosu yanlis sema (kolonlar: ${sessCols.join(', ')}). DROP + yeniden yarat.`);
        db.exec('DROP TABLE sessions');
        db.exec(`CREATE TABLE sessions (
          sid TEXT PRIMARY KEY,
          sess TEXT NOT NULL,
          expired_at INTEGER NOT NULL
        )`);
        console.warn('[db] HOTFIX: "sessions" tablosu express-session semasiyla yeniden yaratildi. Eski cookie\'ler gecersiz - tekrar giris yapilmali.');
      }
    }
  } catch (e) {
    console.error('[db] sessions tablo hotfix hatasi:', e.message);
  }

  // HOTFIX-2: session_results tablosu, ilk surumde 'sessions(id)' tablosuna
  // FK ile bagliydi. Sonra 'sessions' tablosu express-session semasiyla yeniden
  // yaratildi (id kolonu yok, sid var). Bu yuzden session_results'in FK
  // tanimi gecersiz — express-session INSERT'lerinde "foreign key mismatch"
  // hatasi atiyor. session_results bos oldugu icin DROP + yeniden yarat.
  try {
    const srRows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_results'").all();
    if (srRows.length > 0) {
      const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='session_results'").pluck().get() || '';
      const referencesOldSessions = /REFERENCES\s+sessions\s*\(/i.test(sql)
                                  && !/REFERENCES\s+competition_sessions\s*\(/i.test(sql);
      if (referencesOldSessions) {
        console.warn('[db] HOTFIX-2: session_results tablosu eski sessions(id) FK ile yaratilmis. Yeniden yaratiliyor.');
        db.exec('DROP TABLE session_results');
        db.exec(`
          CREATE TABLE session_results (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id INTEGER NOT NULL,
            competition_id INTEGER NOT NULL,
            player_id INTEGER NOT NULL,
            position INTEGER,
            points REAL DEFAULT 0,
            UNIQUE(session_id, player_id),
            FOREIGN KEY(session_id) REFERENCES competition_sessions(id) ON DELETE CASCADE,
            FOREIGN KEY(competition_id) REFERENCES competitions(id) ON DELETE CASCADE,
            FOREIGN KEY(player_id) REFERENCES players(id) ON DELETE CASCADE
          )
        `);
        console.warn('[db] HOTFIX-2: session_results yeniden yaratildi, FK artik competition_sessions(id) gosteriyor.');
      }
    }
  } catch (e) {
    console.error('[db] session_results FK hotfix hatasi:', e.message);
  }

  // Lig & Sezon: competition_sessions'a yeni kolonlar (round_number, session_type)
  const compSessCols = db.prepare("PRAGMA table_info(competition_sessions)").all().map(c => c.name);
  if (!compSessCols.includes('round_number')) {
    try { db.exec('ALTER TABLE competition_sessions ADD COLUMN round_number INTEGER'); } catch {}
  }
  if (!compSessCols.includes('session_type')) {
    try { db.exec("ALTER TABLE competition_sessions ADD COLUMN session_type TEXT DEFAULT 'bracket'"); } catch {}
  }
  // Dilim 5c-1 — Ustalar (Masters) oturumlari: bu oturuma ozel puan tablosu (override)
  // + Ustalar isaretleyici flag'i. is_masters=1 ise frontend rozet gosterir, finalize
  // points_override_json'i kullanir; yoksa competition.points_json'a duser.
  if (!compSessCols.includes('points_override_json')) {
    try { db.exec('ALTER TABLE competition_sessions ADD COLUMN points_override_json TEXT'); } catch {}
  }
  if (!compSessCols.includes('is_masters')) {
    try { db.exec('ALTER TABLE competition_sessions ADD COLUMN is_masters INTEGER DEFAULT 0'); } catch {}
  }
  // Sezon online kayit (Dilim 1): kayit acik/kapali + durum + kontenjan + check-in
  // Kayıt-açık oturumun braket ayarları (format, loser leg, tur leg'leri, kura) — onayda uygulanır
  if (!compSessCols.includes('reg_setup_json')) {
    try { db.exec('ALTER TABLE competition_sessions ADD COLUMN reg_setup_json TEXT'); } catch {}
  }
  if (!compSessCols.includes('reg_enabled')) {
    try { db.exec('ALTER TABLE competition_sessions ADD COLUMN reg_enabled INTEGER DEFAULT 0'); } catch {}
  }
  if (!compSessCols.includes('reg_status')) {
    try { db.exec("ALTER TABLE competition_sessions ADD COLUMN reg_status TEXT DEFAULT 'open'"); } catch {}
  }
  if (!compSessCols.includes('capacity')) {
    try { db.exec('ALTER TABLE competition_sessions ADD COLUMN capacity INTEGER'); } catch {}
  }
  if (!compSessCols.includes('checkin_enabled')) {
    try { db.exec('ALTER TABLE competition_sessions ADD COLUMN checkin_enabled INTEGER DEFAULT 0'); } catch {}
  }
  // competitions'a plan_generated kolonu
  const compCols2 = db.prepare("PRAGMA table_info(competitions)").all().map(c => c.name);
  if (!compCols2.includes('plan_generated')) {
    try { db.exec('ALTER TABLE competitions ADD COLUMN plan_generated INTEGER DEFAULT 0'); } catch {}
  }
  if (!compCols2.includes('public_token')) {
    try { db.exec('ALTER TABLE competitions ADD COLUMN public_token TEXT'); } catch {}
  }
  // league_schedule kolonlari: eski DB'lerde session_id/tournament_id/meeting_number
  // hic eklenmemis olabilir. Her birini eksikse ekle (geriye donuk uyumlu).
  const lsCols = db.prepare("PRAGMA table_info(league_schedule)").all().map(c => c.name);
  if (!lsCols.includes('meeting_number')) {
    try { db.exec('ALTER TABLE league_schedule ADD COLUMN meeting_number INTEGER DEFAULT 1'); } catch {}
  }
  if (!lsCols.includes('session_id')) {
    try { db.exec('ALTER TABLE league_schedule ADD COLUMN session_id INTEGER'); } catch {}
  }
  if (!lsCols.includes('tournament_id')) {
    try { db.exec('ALTER TABLE league_schedule ADD COLUMN tournament_id INTEGER'); } catch {}
  }
  if (!lsCols.includes('results_recorded')) {
    try { db.exec('ALTER TABLE league_schedule ADD COLUMN results_recorded INTEGER DEFAULT 0'); } catch {}
  }
  if (!lsCols.includes('shot_stats_recorded')) {
    try { db.exec('ALTER TABLE league_schedule ADD COLUMN shot_stats_recorded INTEGER DEFAULT 0'); } catch {}
  }

  // HOTFIX-3 (Mayis 2026): Orphan board_id temizligi.
  // Onceki deleteBoard() sadece boards satirini siliyor, maclarin board_id'sini
  // temizlemiyordu. Sonuc: silinen board'a atanmis aktif mac, scheduler
  // tarafindan yeniden atanamaz hale geliyordu (pendingReadyMatches !m.board_id
  // istiyor). Bu blok, var olmayan board'lara referans veren tum mac satirlarini
  // NULL'a ceker. deleteBoard() artik bu temizligi inline yapiyor, ama mevcut
  // DB'lerdeki birikmis orphan'lari kurtarmak icin tek seferlik bu migrasyon.
  try {
    const orphanCount = db.prepare(`
      SELECT COUNT(*) AS c FROM matches
      WHERE board_id IS NOT NULL
        AND board_id NOT IN (SELECT id FROM boards)
    `).get().c;
    if (orphanCount > 0) {
      db.prepare(`
        UPDATE matches SET board_id = NULL
        WHERE board_id IS NOT NULL
          AND board_id NOT IN (SELECT id FROM boards)
      `).run();
      console.warn(`[db] HOTFIX-3: ${orphanCount} mac silinen board'a referans veriyordu, board_id NULL'a cekildi. Scheduler bir sonraki tick'te yeniden atayacak.`);
    }
  } catch (e) {
    console.error('[db] HOTFIX-3 orphan board_id temizligi hatasi:', e.message);
  }

  // (Diger lig/sezon tablolari yenidir; CREATE TABLE IF NOT EXISTS bloklari halleder.
  //  Ileride competitions/competition_sessions/competition_players tablolarina
  //  kolon eklenecek olursa buraya geriye donuk uyumlu ALTER TABLE'lar eklenmeli.)
  // Ornek pattern:
  //   const compCols = db.prepare("PRAGMA table_info(competitions)").all().map(c => c.name);
  //   if (!compCols.includes('yeni_kolon')) {
  //     try { db.exec('ALTER TABLE competitions ADD COLUMN yeni_kolon TEXT'); } catch {}
  //   }
}

// --- Users ---
function createUser(email, passwordHash, name) {
  const info = db.prepare(
    'INSERT INTO users (email, password_hash, name) VALUES (?, ?, ?)'
  ).run(email, passwordHash, name || null);
  return db.prepare('SELECT id, email, name, created_at FROM users WHERE id = ?')
    .get(info.lastInsertRowid);
}
function userByEmail(email) {
  return db.prepare('SELECT * FROM users WHERE email = ?').get(email);
}
function userById(id) {
  if (!id) return null;
  return db.prepare('SELECT id, email, name, created_at, role, organizer_status, organizer_note FROM users WHERE id = ?').get(id);
}
function allUsers() {
  return db.prepare('SELECT id, email, name, created_at, role, organizer_status FROM users ORDER BY id').all();
}

// --- Rol & organizatör başvuru (Turnuva Kayıt Sistemi — Dilim A) ---
function setUserRole(userId, role) {
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, userId);
  return userById(userId);
}
function setOrganizerStatus(userId, status, note = null) {
  db.prepare('UPDATE users SET organizer_status = ?, organizer_note = ? WHERE id = ?')
    .run(status, note, userId);
  return userById(userId);
}
function usersByOrganizerStatus(status) {
  return db.prepare(
    'SELECT id, email, name, created_at, role, organizer_status, organizer_note FROM users WHERE organizer_status = ? ORDER BY id'
  ).all(status);
}
function usersByRole(role) {
  return db.prepare(
    'SELECT id, email, name, created_at, role, organizer_status FROM users WHERE role = ? ORDER BY id'
  ).all(role);
}
function countAdmins() {
  return db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n;
}

// --- Player ---
// userId: multi-organizer izolasyonu için opsiyonel (null = legacy)
function createPlayer(name, nickname, userId = null) {
  const info = db.prepare(
    'INSERT INTO players (user_id, name, nickname) VALUES (?, ?, ?)'
  ).run(userId, name, nickname);
  return db.prepare('SELECT * FROM players WHERE id = ?').get(info.lastInsertRowid);
}
function allPlayers(userId = null) {
  if (userId == null) {
    return db.prepare('SELECT * FROM players ORDER BY name').all();
  }
  return db.prepare('SELECT * FROM players WHERE user_id = ? ORDER BY name').all(userId);
}
function playerById(id) {
  return db.prepare('SELECT * FROM players WHERE id = ?').get(id);
}
// Oyuncu bitmemiş (aktif/bekleyen) bir turnuvada yer alıyor mu?
// Yer alıyorsa silmek turnuvayı bozar — silme engellenir.
function playerActiveTournament(id) {
  return db.prepare(`
    SELECT t.name AS tournament_name
    FROM entries e
    JOIN tournaments t ON t.id = e.tournament_id
    WHERE (e.player1_id = ? OR e.player2_id = ?)
      AND t.status != 'finished'
    LIMIT 1
  `).get(id, id);
}
function deletePlayer(id) {
  db.prepare('DELETE FROM players WHERE id = ?').run(id);
}

// --- Board ---
function createBoard(name, userId = null, tournamentId = null) {
  const info = db.prepare(
    'INSERT INTO boards (user_id, name, tournament_id) VALUES (?, ?, ?)'
  ).run(userId, name, tournamentId || null);
  return db.prepare('SELECT * FROM boards WHERE id = ?').get(info.lastInsertRowid);
}
function setBoardTournament(boardId, tournamentId) {
  db.prepare('UPDATE boards SET tournament_id = ? WHERE id = ?')
    .run(tournamentId || null, boardId);
}
function allBoards(userId = null) {
  if (userId == null) {
    return db.prepare('SELECT * FROM boards ORDER BY id').all();
  }
  return db.prepare('SELECT * FROM boards WHERE user_id = ? ORDER BY id').all(userId);
}
function boardById(id) {
  return db.prepare('SELECT * FROM boards WHERE id = ?').get(id);
}
function deleteBoard(id) {
  // Board silmeden once o board'a atanmis maclarin board_id'sini NULL yap.
  // Aksi halde silinen board'a "bagli" gorunen mac, scheduler tarafindan
  // yeniden atanmaz (pendingReadyMatches filtresi !m.board_id istiyor).
  db.prepare('UPDATE matches SET board_id = NULL WHERE board_id = ?').run(id);
  db.prepare('DELETE FROM boards WHERE id = ?').run(id);
}
function setBoardMatch(boardId, matchId) {
  db.prepare('UPDATE boards SET current_match_id = ?, status = ? WHERE id = ?')
    .run(matchId, matchId ? 'busy' : 'idle', boardId);
}
// "Kazanan hakemlik": bu board'da biten maçın galibini board'a yaz (bir sonraki
// maçın scorer'ı olarak scheduler tarafından kullanılır). entryId null → temizle.
function setBoardLastWinner(boardId, entryId) {
  db.prepare('UPDATE boards SET last_winner_entry_id = ? WHERE id = ?')
    .run(entryId || null, boardId);
}

// --- Tournaments ---
function createTournament(data) {
  const info = db.prepare(`
    INSERT INTO tournaments (user_id, name, game_mode, team_mode, legs_to_win, sets_to_win, config_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.user_id || null,
    data.name,
    data.game_mode,
    data.team_mode,
    data.legs_to_win || 2,
    data.sets_to_win || 1,
    data.config_json || null,
  );
  return db.prepare('SELECT * FROM tournaments WHERE id = ?').get(info.lastInsertRowid);
}

// --- Turnuva etkinlik / kayıt ayarları (Dilim D) ---
const EVENT_SETTINGS_FIELDS = [
  'reg_enabled', 'checkin_enabled', 'stats_to_profile',
  'category', 'capacity', 'reg_deadline', 'checkin_time', 'event_date', 'description',
];
function eventSettings(tournamentId) {
  return db.prepare('SELECT * FROM tournament_event_settings WHERE tournament_id = ?').get(tournamentId) || null;
}
function upsertEventSettings(tournamentId, fields) {
  const keys = EVENT_SETTINGS_FIELDS.filter(k => Object.prototype.hasOwnProperty.call(fields, k));
  const exists = !!db.prepare('SELECT 1 FROM tournament_event_settings WHERE tournament_id = ?').get(tournamentId);
  if (!exists) {
    db.prepare('INSERT INTO tournament_event_settings (tournament_id) VALUES (?)').run(tournamentId);
  }
  if (keys.length) {
    const setSql = keys.map(k => `${k} = ?`).join(', ');
    const vals = keys.map(k => fields[k]);
    db.prepare(`UPDATE tournament_event_settings SET ${setSql}, updated_at = CURRENT_TIMESTAMP WHERE tournament_id = ?`)
      .run(...vals, tournamentId);
  }
  return eventSettings(tournamentId);
}

// --- Online kayıt / yedek liste (Dilim E) ---
// Aktif = listede sayılan (iptal/no_show hariç) durumlar.
const ACTIVE_REG_STATUSES = ['registered', 'waitlisted', 'checked_in', 'confirmed'];

function registrationsForTournament(tournamentId) {
  return db.prepare(
    `SELECT r.*, u.email AS user_email, u.name AS user_name
       FROM registrations r
       LEFT JOIN users u ON u.id = r.user_id
      WHERE r.tournament_id = ?
      ORDER BY r.reg_order ASC, r.id ASC`
  ).all(tournamentId);
}
function registrationByUser(tournamentId, userId) {
  return db.prepare('SELECT * FROM registrations WHERE tournament_id = ? AND user_id = ?')
    .get(tournamentId, userId);
}
// Belirli durumdaki kayıt sayısı (status dizisi)
function countRegistrations(tournamentId, statuses) {
  const ph = statuses.map(() => '?').join(',');
  return db.prepare(
    `SELECT COUNT(*) AS n FROM registrations WHERE tournament_id = ? AND status IN (${ph})`
  ).get(tournamentId, ...statuses).n;
}
// Kayıt oluştur — kontenjan doluysa yedek listesine alır.
// Daha önce withdrawn/no_show ise yeniden aktive eder.
function createRegistration(tournamentId, userId, capacity) {
  const existing = registrationByUser(tournamentId, userId);
  const activeCount = countRegistrations(tournamentId, ['registered', 'checked_in', 'confirmed']);
  const full = (capacity != null && capacity > 0 && activeCount >= capacity);
  const status = full ? 'waitlisted' : 'registered';

  if (existing) {
    if (ACTIVE_REG_STATUSES.includes(existing.status)) return existing; // zaten kayıtlı
    // withdrawn/no_show → yeniden kayıt, listenin sonuna
    const maxOrder = db.prepare('SELECT COALESCE(MAX(reg_order),0) AS m FROM registrations WHERE tournament_id = ?').get(tournamentId).m;
    db.prepare('UPDATE registrations SET status = ?, reg_order = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(status, maxOrder + 1, existing.id);
    return db.prepare('SELECT * FROM registrations WHERE id = ?').get(existing.id);
  }
  const maxOrder = db.prepare('SELECT COALESCE(MAX(reg_order),0) AS m FROM registrations WHERE tournament_id = ?').get(tournamentId).m;
  const info = db.prepare(
    'INSERT INTO registrations (tournament_id, user_id, status, reg_order) VALUES (?, ?, ?, ?)'
  ).run(tournamentId, userId, status, maxOrder + 1);
  return db.prepare('SELECT * FROM registrations WHERE id = ?').get(info.lastInsertRowid);
}
// Kayıt iptal — withdrawn yapar, kontenjan açıldıysa ilk yedeği otomatik terfi ettirir.
function withdrawRegistration(tournamentId, userId, capacity) {
  const reg = registrationByUser(tournamentId, userId);
  if (!reg || !ACTIVE_REG_STATUSES.includes(reg.status)) return { ok: false, reason: 'not_active' };
  const wasActive = ['registered', 'checked_in', 'confirmed'].includes(reg.status);
  db.prepare("UPDATE registrations SET status = 'withdrawn', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(reg.id);

  let promoted = null;
  // Asıl listeden biri çıktıysa ve kontenjan varsa, en eski yedeği terfi ettir.
  if (wasActive && capacity != null && capacity > 0) {
    const activeCount = countRegistrations(tournamentId, ['registered', 'checked_in', 'confirmed']);
    if (activeCount < capacity) {
      const next = db.prepare(
        "SELECT * FROM registrations WHERE tournament_id = ? AND status = 'waitlisted' ORDER BY reg_order ASC, id ASC LIMIT 1"
      ).get(tournamentId);
      if (next) {
        db.prepare("UPDATE registrations SET status = 'registered', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(next.id);
        promoted = db.prepare('SELECT * FROM registrations WHERE id = ?').get(next.id);
      }
    }
  }
  return { ok: true, promoted };
}
// Bir kullanıcının kayıtları + turnuva bilgisi (Turnuvalarım)
function registrationsForUser(userId) {
  return db.prepare(
    `SELECT r.*, t.name AS tournament_name, t.status AS tournament_status,
            es.event_date, es.category, es.reg_deadline, es.capacity, es.checkin_time
       FROM registrations r
       JOIN tournaments t ON t.id = r.tournament_id
       LEFT JOIN tournament_event_settings es ON es.tournament_id = t.id
      WHERE r.user_id = ?
      ORDER BY r.id DESC`
  ).all(userId);
}
// "Gelecek Turnuvalar" — online kayıt açık turnuvalar + sayaçlar
function upcomingTournaments() {
  const rows = db.prepare(
    `SELECT t.id, t.name, t.status, t.game_mode, t.team_mode,
            es.event_date, es.category, es.reg_deadline, es.capacity, es.checkin_time, es.description,
            u.name AS owner_name
       FROM tournaments t
       JOIN tournament_event_settings es ON es.tournament_id = t.id
       LEFT JOIN users u ON u.id = t.user_id
      WHERE es.reg_enabled = 1 AND t.status != 'finished'
        AND t.name NOT LIKE '__team_pool_%'
      ORDER BY (es.event_date IS NULL), es.event_date ASC, t.id DESC`
  ).all();
  for (const t of rows) {
    t.active_count = countRegistrations(t.id, ['registered', 'checked_in', 'confirmed']);
    t.waitlist_count = countRegistrations(t.id, ['waitlisted']);
  }
  return rows;
}

function registrationById(id) {
  return db.prepare('SELECT * FROM registrations WHERE id = ?').get(id);
}
function setRegistrationStatus(id, status) {
  db.prepare('UPDATE registrations SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, id);
  return registrationById(id);
}
// Hesaba bağlı tüm oyuncu kayıtlarının adını hesabın güncel adıyla eşitle.
// Kimlik hesaptır (account_user_id); ad sadece görünen etikettir.
function syncAccountPlayerNames(accountUserId, name) {
  if (!name) return;
  db.prepare('UPDATE players SET name = ? WHERE account_user_id = ?').run(name, accountUserId);
}
function setUserName(userId, name) {
  db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, userId);
  syncAccountPlayerNames(userId, name);
}
// Bu kullanıcı için bu organizatörün havuzunda zaten oyuncu var mı (yeniden kullan)
function playerByAccountUser(ownerUserId, accountUserId) {
  return db.prepare('SELECT * FROM players WHERE user_id = ? AND account_user_id = ?')
    .get(ownerUserId, accountUserId) || null;
}
// Confirm: aktif kayıtları motora aktar (player + entry). Idempotent: player_id boş
// olanlar işlenir. checkinEnabled ise sadece checked_in aktarılır, değilse
// registered + checked_in. Aktarılanlar 'confirmed' + player_id ile işaretlenir.
// 'tournaments' / 'entries' ŞEMASINA dokunulmaz — sadece normal addEntry kullanılır.
function confirmRegistrations(tournamentId, ownerUserId, checkinEnabled) {
  const eligible = checkinEnabled ? ['checked_in'] : ['registered', 'checked_in'];
  const ph = eligible.map(() => '?').join(',');
  const regs = db.prepare(
    `SELECT * FROM registrations
      WHERE tournament_id = ? AND player_id IS NULL AND status IN (${ph})
      ORDER BY reg_order ASC, id ASC`
  ).all(tournamentId, ...eligible);

  // Mevcut entry'lerin en yüksek slot'u (elle eklenenlerin üstüne ekle)
  const maxSlotRow = db.prepare('SELECT COALESCE(MAX(slot),0) AS m FROM entries WHERE tournament_id = ?').get(tournamentId);
  let slot = maxSlotRow.m;

  const tx = db.transaction(() => {
    for (const reg of regs) {
      const u = db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(reg.user_id);
      const displayName = (u && (u.name || (u.email || '').split('@')[0])) || ('Oyuncu ' + reg.user_id);
      // Bu hesap için oyuncu var mı? Yoksa yarat (account_user_id bağıyla)
      let player = playerByAccountUser(ownerUserId, reg.user_id);
      if (player && u && u.name && player.name !== displayName) {
        db.prepare('UPDATE players SET name = ? WHERE id = ?').run(displayName, player.id);
      }
      if (!player) {
        const info = db.prepare(
          'INSERT INTO players (user_id, name, nickname, account_user_id) VALUES (?, ?, ?, ?)'
        ).run(ownerUserId, displayName, null, reg.user_id);
        player = db.prepare('SELECT * FROM players WHERE id = ?').get(info.lastInsertRowid);
      }
      slot += 1;
      db.prepare('INSERT INTO entries (tournament_id, slot, player1_id, player2_id, seed) VALUES (?, ?, ?, NULL, NULL)')
        .run(tournamentId, slot, player.id);
      db.prepare("UPDATE registrations SET status = 'confirmed', player_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(player.id, reg.id);
    }
  });
  tx();
  return { transferred: regs.length };
}

// --- Katılımcı kariyer profili (Dilim G) ---
// Ayrı tablo tutmaz; mevcut maç verisinden CANLI hesaplar.
// Koşul: yalnızca online kayıt + istatistik açık (stats_to_profile=1) turnuvalar dahil.
function playerCareerProfile(accountUserId) {
  const players = db.prepare('SELECT id FROM players WHERE account_user_id = ?').all(accountUserId);
  const playerIds = players.map(p => p.id);
  const empty = {
    tournaments: [],
    totals: { tournaments_played: 0, matches_won: 0, matches_lost: 0, total_180: 0, best_checkout: 0, avg_3da: 0 },
  };
  if (!playerIds.length) return empty;

  const ph = playerIds.map(() => '?').join(',');
  // Profile dahil olan turnuvalar (online kayıtla katılınanlar):
  //  (a) organizatör turnuvası: online kayıt açık + istatistik açık
  //  (b) sezon/lig oturumu: kullanıcı oturuma online kayıt olup onaylanmış
  // Tekli + çiftler (player1 veya player2) dahil.
  const entries = db.prepare(
    `SELECT DISTINCT e.id AS entry_id, e.tournament_id, e.player1_id,
            t.name AS tournament_name, t.status AS tournament_status, t.game_mode,
            COALESCE(es.event_date, cs.session_date) AS event_date, es.category
       FROM entries e
       JOIN tournaments t ON t.id = e.tournament_id
       LEFT JOIN tournament_event_settings es ON es.tournament_id = t.id
       LEFT JOIN competition_sessions cs ON cs.tournament_id = t.id
      WHERE (e.player1_id IN (${ph}) OR e.player2_id IN (${ph}))
        AND (
          (es.stats_to_profile = 1 AND es.reg_enabled = 1)
          -- Sezon/lig oturumu: oyuncu kaydı bu hesaba bağlıysa (online kayıt YA DA
          -- organizatörün elle ekleyip "Hesap bağla" ile eşleştirdiği) tüm oturumlar.
          -- (Ekim 2026 düzeltmesi: eskiden yalnız oturuma online kayıt olunanlar görünüyordu.)
          OR cs.id IS NOT NULL
          OR EXISTS (SELECT 1 FROM league_schedule ls WHERE ls.tournament_id = t.id)
        )`
  ).all(...playerIds, ...playerIds);
  if (!entries.length) return empty;

  const tournaments = [];
  const totals = { tournaments_played: 0, matches_won: 0, matches_lost: 0, total_180: 0, best_checkout: 0,
                   _score: 0, _darts: 0 };

  for (const e of entries) {
    const matches = db.prepare(
      `SELECT * FROM matches WHERE tournament_id = ? AND status = 'finished'
         AND (entry1_id = ? OR entry2_id = ?)`
    ).all(e.tournament_id, e.entry_id, e.entry_id);

    let mw = 0, ml = 0, t180 = 0, bestCo = 0, score = 0, darts = 0;
    for (const m of matches) {
      const slot = (m.entry1_id === e.entry_id) ? 1 : 2;
      if (m.winner_entry_id === e.entry_id) mw++; else ml++;
      const st = db.prepare('SELECT * FROM match_stats WHERE match_id = ? AND player_slot = ?').get(m.id, slot);
      if (st) {
        t180 += (st.one_eighty || 0);
        bestCo = Math.max(bestCo, st.best_checkout || 0);
        score += (st.total_score || 0);
        darts += (st.darts_thrown || 0);
      }
    }
    tournaments.push({
      tournament_id: e.tournament_id,
      name: e.tournament_name,
      status: e.tournament_status,
      game_mode: e.game_mode,
      event_date: e.event_date,
      category: e.category,
      matches_won: mw, matches_lost: ml,
      total_180: t180,
      best_checkout: bestCo,
      avg_3da: darts ? +((score / darts) * 3).toFixed(1) : 0,
    });
    totals.tournaments_played += 1;
    totals.matches_won += mw;
    totals.matches_lost += ml;
    totals.total_180 += t180;
    totals.best_checkout = Math.max(totals.best_checkout, bestCo);
    totals._score += score;
    totals._darts += darts;
  }
  totals.avg_3da = totals._darts ? +((totals._score / totals._darts) * 3).toFixed(1) : 0;
  delete totals._score; delete totals._darts;
  // En yeni turnuva üstte
  tournaments.sort((a, b) => (b.tournament_id - a.tournament_id));
  return { tournaments, totals };
}

function allTournaments(userId = null) {
  // __team_pool_*__ turnuvalarını gizle (organizatör listesinden)
  // Giriş yapılmamış izleyici → sadece aktif (running) turnuvalar, draft/bitmişler gizli
  if (userId == null) {
    return db.prepare("SELECT * FROM tournaments WHERE status = 'running' AND name NOT LIKE '__team_pool_%' ORDER BY id DESC").all();
  }
  return db.prepare(
    "SELECT * FROM tournaments WHERE user_id = ? AND name NOT LIKE '__team_pool_%' ORDER BY id DESC"
  ).all(userId);
}
// Herkese açık özet — izleyici seçim ekranı için
// Running: her zaman göster. Finished: bitti + 7 gün içi + gizlenmemiş.
function publicRunningTournaments() {
  // Not: tournaments tablosunda format/finished_at kolonu YOK — format stages'tan,
  // bitiş zamanı maçların en son finished_at'inden türetilir.
  const base = `
    SELECT t.id, t.name, t.game_mode, t.legs_to_win, t.sets_to_win, t.status, t.created_at,
      (SELECT s.format FROM stages s WHERE s.tournament_id = t.id ORDER BY s.id LIMIT 1) AS format,
      (SELECT MAX(m.finished_at) FROM matches m WHERE m.tournament_id = t.id) AS finished_at
    FROM tournaments t
    WHERE t.name NOT LIKE '__team_pool_%'
      AND COALESCE(t.hidden_from_public, 0) = 0`;
  let list = db.prepare(`SELECT * FROM (${base}) x
    WHERE status IN ('running','draft')
       OR (status = 'finished'
           AND (julianday('now') - julianday(COALESCE(finished_at, created_at))) <= 7)
    ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END, id DESC`).all();
  // Liste asla boş kalmasın: hiçbiri yoksa en son biten turnuvalar
  if (!list.length) {
    list = db.prepare(`SELECT * FROM (${base}) x WHERE status = 'finished'
      ORDER BY COALESCE(finished_at, created_at) DESC, id DESC LIMIT 12`).all();
  }
  const countStmt = db.prepare('SELECT COUNT(*) AS c FROM entries WHERE tournament_id = ?');
  const liveStmt  = db.prepare("SELECT COUNT(*) AS c FROM matches WHERE tournament_id = ? AND status = 'live'");
  return list.map(t => ({
    ...t,
    player_count: (countStmt.get(t.id) || {c:0}).c,
    live_match_count: (liveStmt.get(t.id) || {c:0}).c,
  }));
}

// Yedek: yalnız kesin var olan kolonlarla en basit liste (ana sorgu patlarsa)
function publicTournamentsFallback() {
  return db.prepare(`
    SELECT id, name, game_mode, legs_to_win, sets_to_win, status
    FROM tournaments
    WHERE name NOT LIKE '__team_pool_%'
    ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END, id DESC
    LIMIT 30
  `).all();
}

function setTournamentHiddenFromPublic(id, userId) {
  db.prepare('UPDATE tournaments SET hidden_from_public = 1 WHERE id = ? AND user_id = ?').run(id, userId);
}

function tournamentById(id) {
  return db.prepare('SELECT * FROM tournaments WHERE id = ?').get(id);
}
// Admin: tüm kullanıcıların turnuvaları + sahip bilgisi (Turnuva Kayıt Sistemi — Dilim C)
function adminAllTournaments() {
  return db.prepare(
    `SELECT t.*, u.email AS owner_email, u.name AS owner_name
       FROM tournaments t
       LEFT JOIN users u ON u.id = t.user_id
      WHERE t.name NOT LIKE '__team_pool_%'
      ORDER BY t.id DESC`
  ).all();
}
function updateTournamentStatus(id, status) {
  db.prepare('UPDATE tournaments SET status = ? WHERE id = ?').run(status, id);
}
// Turnuva config_json'unda tek anahtar yaz/sil (şema değişmez). value===undefined → sil.
function setTournamentConfigKey(id, key, value) {
  const row = db.prepare('SELECT config_json FROM tournaments WHERE id = ?').get(id);
  let cfg = {};
  try { cfg = row && row.config_json ? JSON.parse(row.config_json) : {}; } catch (_) {}
  if (value === undefined) delete cfg[key]; else cfg[key] = value;
  db.prepare('UPDATE tournaments SET config_json = ? WHERE id = ?').run(JSON.stringify(cfg), id);
}
function tournamentDispatchHold(id) {
  const row = db.prepare('SELECT config_json FROM tournaments WHERE id = ?').get(id);
  try { return !!(row && row.config_json && JSON.parse(row.config_json).dispatch_hold); } catch (_) { return false; }
}
// Draft turnuva ayarlarını güncelle (name, game_mode, legs_to_win, sets_to_win)
function updateTournament(id, fields) {
  const allowed = ['name', 'game_mode', 'legs_to_win', 'sets_to_win'];
  const updates = Object.keys(fields).filter(k => allowed.includes(k));
  if (!updates.length) return;
  const sql = `UPDATE tournaments SET ${updates.map(k => `${k} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...updates.map(k => fields[k]), id);
}
function deleteTournament(id) {
  try { db.prepare('DELETE FROM tournament_archives WHERE tournament_id = ?').run(id); } catch (_) {}
  // Bu turnuvanın maçlarına bağlı board'ları temizle (current_match_id NULL, idle)
  // ÖNEMLİ: matches CASCADE ile silinmeden ÖNCE board ID'lerini topla
  const matchIds = db.prepare('SELECT id FROM matches WHERE tournament_id = ?').all(id).map(r => r.id);
  if (matchIds.length) {
    const placeholders = matchIds.map(() => '?').join(',');
    db.prepare(
      `UPDATE boards SET current_match_id = NULL, status = 'idle' WHERE current_match_id IN (${placeholders})`
    ).run(...matchIds);
  }
  // Bu turnuvaya direkt bağlı board'ların tournament_id'sini de NULL'la (FK SET NULL var ama emin olalım)
  db.prepare('UPDATE boards SET tournament_id = NULL WHERE tournament_id = ?').run(id);
  // Şimdi turnuva (ve CASCADE ile maçlar/entries/stages) silinir
  db.prepare('DELETE FROM tournaments WHERE id = ?').run(id);
}

// --- Entries ---
function addEntry(tournamentId, slot, player1Id, player2Id = null, seed = null) {
  const info = db.prepare(
    'INSERT INTO entries (tournament_id, slot, player1_id, player2_id, seed) VALUES (?, ?, ?, ?, ?)'
  ).run(tournamentId, slot, player1Id, player2Id, seed);
  return db.prepare('SELECT * FROM entries WHERE id = ?').get(info.lastInsertRowid);
}
// Draft turnuvadan bir entry'yi sil (dummy/yanlış katılımcı çıkarma).
// Entry online kayıttan geldiyse, o kaydı 'registered'a geri al ki tekrar onaylanabilsin.
function removeEntry(tournamentId, entryId) {
  const e = db.prepare('SELECT * FROM entries WHERE id = ? AND tournament_id = ?').get(entryId, tournamentId);
  if (!e) return { ok: false };
  db.prepare("UPDATE registrations SET status = 'registered', player_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE tournament_id = ? AND player_id = ?")
    .run(tournamentId, e.player1_id);
  db.prepare('DELETE FROM entries WHERE id = ?').run(entryId);
  return { ok: true };
}
// entry sıralamasını güncelle: orderedEntryIds dizisindeki sıra → slot 1, 2, 3, ...
function updateEntrySlots(tournamentId, orderedEntryIds, seeds) {
  const update = db.prepare('UPDATE entries SET slot = ? WHERE id = ? AND tournament_id = ?');
  const upSeed = db.prepare('UPDATE entries SET seed = ? WHERE id = ? AND tournament_id = ?');
  const tx = db.transaction(() => {
    orderedEntryIds.forEach((id, i) => update.run(i + 1, id, tournamentId));
    // Seri başı numaraları (opsiyonel): { entryId: seed|null }
    if (seeds && typeof seeds === 'object') {
      for (const [id, v] of Object.entries(seeds)) {
        const n = Number(v);
        upSeed.run(Number.isInteger(n) && n >= 1 ? n : null, +id, tournamentId);
      }
    }
  });
  tx();
}

function entriesForTournament(tournamentId) {
  const rows = db.prepare('SELECT * FROM entries WHERE tournament_id = ? ORDER BY slot').all(tournamentId);
  return rows.map(r => ({
    ...r,
    player1: playerById(r.player1_id),
    player2: r.player2_id ? playerById(r.player2_id) : null,
  }));
}
function entryById(id) {
  if (!id) return null;
  const r = db.prepare('SELECT * FROM entries WHERE id = ?').get(id);
  if (!r) return null;
  return {
    ...r,
    player1: playerById(r.player1_id),
    player2: r.player2_id ? playerById(r.player2_id) : null,
  };
}

// --- Stages ---
function createStage(tournamentId, stageIndex, format, qualifierCount = null, configJson = null) {
  const info = db.prepare(`
    INSERT INTO stages (tournament_id, stage_index, format, qualifier_count, config_json)
    VALUES (?, ?, ?, ?, ?)
  `).run(tournamentId, stageIndex, format, qualifierCount, configJson);
  return db.prepare('SELECT * FROM stages WHERE id = ?').get(info.lastInsertRowid);
}
function stagesForTournament(tournamentId) {
  return db.prepare('SELECT * FROM stages WHERE tournament_id = ? ORDER BY stage_index').all(tournamentId);
}
// Aşama config_json'unu güncelle (yalnız veri; şema değişmez)
function setStageConfig(stageId, cfg) {
  db.prepare('UPDATE stages SET config_json = ? WHERE id = ?').run(JSON.stringify(cfg || {}), stageId);
}
function stageById(id) {
  return db.prepare('SELECT * FROM stages WHERE id = ?').get(id);
}
function updateStageStatus(id, status) {
  db.prepare('UPDATE stages SET status = ? WHERE id = ?').run(status, id);
}

// --- Matches ---
function createMatch(m) {
  const info = db.prepare(`
    INSERT INTO matches
    (tournament_id, stage_id, bracket, round, match_index, entry1_id, entry2_id, status,
     next_winner_match_id, next_winner_slot, next_loser_match_id, next_loser_slot,
     p1_leg_score, p2_leg_score, legs_to_win, sets_to_win, group_index,
     p1_sub_turn, p2_sub_turn, is_reset_final)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    m.tournament_id, m.stage_id, m.bracket, m.round, m.match_index,
    m.entry1_id || null, m.entry2_id || null, m.status || 'pending',
    m.next_winner_match_id || null, m.next_winner_slot || null,
    m.next_loser_match_id || null, m.next_loser_slot || null,
    m.start_score || null, m.start_score || null,
    m.legs_to_win || null, m.sets_to_win || null,
    m.group_index ?? null,
    1, 1,
    m.is_reset_final ? 1 : 0,
  );
  const id = info.lastInsertRowid;
  // Match stats init
  db.prepare('INSERT INTO match_stats (match_id, player_slot) VALUES (?, 1), (?, 2)').run(id, id);
  return db.prepare('SELECT * FROM matches WHERE id = ?').get(id);
}
function matchById(id) {
  const m = db.prepare('SELECT * FROM matches WHERE id = ?').get(id);
  if (!m) return null;
  return {
    ...m,
    entry1: entryById(m.entry1_id),
    entry2: entryById(m.entry2_id),
    scorer: m.scorer_entry_id ? entryById(m.scorer_entry_id) : null,
  };
}
function matchesForTournament(tournamentId) {
  return db.prepare(
    'SELECT * FROM matches WHERE tournament_id = ? ORDER BY stage_id, round, match_index'
  ).all(tournamentId).map(m => ({
    ...m,
    entry1: entryById(m.entry1_id),
    entry2: entryById(m.entry2_id),
    scorer: m.scorer_entry_id ? entryById(m.scorer_entry_id) : null,
  }));
}
function matchesForStage(stageId) {
  return db.prepare(
    'SELECT * FROM matches WHERE stage_id = ? ORDER BY round, match_index'
  ).all(stageId);
}
function activeMatches(userId = null) {
  const rows = userId == null
    ? db.prepare(`
        SELECT * FROM matches WHERE status IN ('ready','live') AND board_id IS NOT NULL ORDER BY id
      `).all()
    : db.prepare(`
        SELECT m.* FROM matches m
        JOIN tournaments t ON t.id = m.tournament_id
        WHERE m.status IN ('ready','live') AND m.board_id IS NOT NULL AND t.user_id = ?
        ORDER BY m.id
      `).all(userId);
  return rows.map(m => ({
    ...m,
    entry1: entryById(m.entry1_id),
    entry2: entryById(m.entry2_id),
    scorer: m.scorer_entry_id ? entryById(m.scorer_entry_id) : null,
    stats: statsForMatch(m.id),
  }));
}
function pendingReadyMatches(userId = null) {
  if (userId == null) {
    return db.prepare(`
      SELECT * FROM matches WHERE status = 'ready' ORDER BY stage_id, round, match_index
    `).all();
  }
  return db.prepare(`
    SELECT m.* FROM matches m
    JOIN tournaments t ON t.id = m.tournament_id
    WHERE m.status = 'ready' AND t.user_id = ?
    ORDER BY m.stage_id, m.round, m.match_index
  `).all(userId);
}
function updateMatch(id, fields) {
  const keys = Object.keys(fields);
  if (keys.length === 0) return;
  const sql = 'UPDATE matches SET ' + keys.map(k => `${k} = ?`).join(', ') + ' WHERE id = ?';
  db.prepare(sql).run(...keys.map(k => fields[k]), id);
}
function setMatchEntry(id, slot, entryId) {
  const col = slot === 1 ? 'entry1_id' : 'entry2_id';
  db.prepare(`UPDATE matches SET ${col} = ? WHERE id = ?`).run(entryId, id);
  // if both slots filled and status was pending -> ready
  const m = db.prepare('SELECT * FROM matches WHERE id = ?').get(id);
  if (m.entry1_id && m.entry2_id && m.status === 'pending') {
    db.prepare("UPDATE matches SET status = 'ready' WHERE id = ?").run(id);
  }
}
// Hükmen (walkover) sonucu geri al: maç tekrar 'ready' olur, kazananın ilerlediği
// sonraki maçtan (henüz başlamamışsa) çıkarılır. Başlamış/bitmiş sonraki maç varsa reddeder.
function reopenWalkoverMatch(matchId) {
  const m = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!m) throw new Error('Maç bulunamadı');
  if (m.status !== 'finished') throw new Error('Maç bitmiş değil');
  if (!m.is_walkover) throw new Error('Sadece hükmen (gelmedi) sonuçları geri alınabilir');
  const blockers = [];
  const checkNext = (nid, slot, entryId) => {
    if (!nid || !entryId) return null;
    const n = db.prepare('SELECT * FROM matches WHERE id = ?').get(nid);
    if (!n) return null;
    const col = slot === 1 ? 'entry1_id' : 'entry2_id';
    if (n[col] !== entryId) return null;
    const thrown = db.prepare('SELECT 1 FROM throws WHERE match_id = ? LIMIT 1').get(nid);
    if (n.status === 'live' || n.status === 'finished' || thrown) blockers.push(nid);
    return { n, col };
  };
  const loser = m.entry1_id === m.winner_entry_id ? m.entry2_id : m.entry1_id;
  const w = checkNext(m.next_winner_match_id, m.next_winner_slot, m.winner_entry_id);
  const l = checkNext(m.next_loser_match_id, m.next_loser_slot, loser);
  if (blockers.length) throw new Error('Sonraki maç başlamış — hükmen sonuç geri alınamaz');
  const tx = db.transaction(() => {
    for (const x of [w, l]) {
      if (!x) continue;
      db.prepare(`UPDATE matches SET ${x.col} = NULL,
                   status = CASE WHEN status = 'ready' THEN 'pending' ELSE status END,
                   board_id = NULL WHERE id = ?`).run(x.n.id);
      db.prepare("UPDATE boards SET current_match_id = NULL, status = 'idle' WHERE current_match_id = ?").run(x.n.id);
    }
    db.prepare("UPDATE boards SET current_match_id = NULL, status = 'idle' WHERE current_match_id = ?").run(m.id);
    db.prepare(`UPDATE matches SET status = 'ready', winner_entry_id = NULL, p1_legs = 0, p2_legs = 0,
                 p1_sets = 0, p2_sets = 0, is_walkover = 0, finished_at = NULL, board_id = NULL
               WHERE id = ?`).run(m.id);
    const st = db.prepare('SELECT * FROM stages WHERE id = ?').get(m.stage_id);
    if (st && st.status === 'finished') db.prepare("UPDATE stages SET status = 'running' WHERE id = ?").run(st.id);
    db.prepare("UPDATE tournaments SET status = 'running' WHERE id = ? AND status = 'finished'").run(m.tournament_id);
  });
  tx();
  return db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
}
// Biten (gerçek) maçın sonucunu düzelt / maçı yeniden aç (Ekim 2026, dashboard).
// Atışlar silinir, istatistik sıfırlanır, maç 'ready' olur; kazananın/kaybedenin ilerlediği
// sonraki maçlardan (başlamamışsa) çıkarılır. Sonraki maç başlamışsa, sonraki aşama
// kurulmuşsa, reset final varsa ya da sonuç klasmana işlenmişse reddeder.
function reopenFinishedMatch(matchId) {
  const m = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!m) throw new Error('Maç bulunamadı');
  if (m.status !== 'finished') throw new Error('Maç bitmiş değil');
  if (!m.entry1_id || !m.entry2_id) throw new Error('BYE maçı yeniden açılamaz');
  const rec1 = db.prepare(`SELECT 1 FROM session_results sr JOIN competition_sessions cs ON cs.id = sr.session_id
                            WHERE cs.tournament_id = ? LIMIT 1`).get(m.tournament_id);
  const rec2 = db.prepare('SELECT 1 FROM league_schedule WHERE tournament_id = ? AND results_recorded = 1 LIMIT 1').get(m.tournament_id);
  if (rec1 || rec2) throw new Error('Sonuçlar klasmana işlenmiş — maç yeniden açılamaz');
  const st = db.prepare('SELECT * FROM stages WHERE id = ?').get(m.stage_id);
  const later = db.prepare(`SELECT 1 FROM matches mm JOIN stages s2 ON s2.id = mm.stage_id
                             WHERE s2.tournament_id = ? AND s2.stage_index > ? LIMIT 1`).get(m.tournament_id, st ? st.stage_index : 0);
  if (later) throw new Error('Sonraki aşama kurulmuş — maç yeniden açılamaz');
  if (m.bracket === 'final') {
    const rf = db.prepare("SELECT 1 FROM matches WHERE stage_id = ? AND is_reset_final = 1 LIMIT 1").get(m.stage_id);
    if (rf && !m.is_reset_final) throw new Error('Reset final oluşturulmuş — önce onu silin');
  }
  const blockers = [];
  const checkNext = (nid, slot, entryId) => {
    if (!nid || !entryId) return null;
    const n = db.prepare('SELECT * FROM matches WHERE id = ?').get(nid);
    if (!n) return null;
    const col = slot === 1 ? 'entry1_id' : 'entry2_id';
    if (n[col] !== entryId) return null;
    const thrown = db.prepare('SELECT 1 FROM throws WHERE match_id = ? LIMIT 1').get(nid);
    if (n.status === 'live' || n.status === 'finished' || thrown) blockers.push(nid);
    return { n, col };
  };
  const loser = m.entry1_id === m.winner_entry_id ? m.entry2_id : m.entry1_id;
  const w = checkNext(m.next_winner_match_id, m.next_winner_slot, m.winner_entry_id);
  const l = checkNext(m.next_loser_match_id, m.next_loser_slot, loser);
  if (blockers.length) throw new Error('Sonraki maç başlamış — bu maç yeniden açılamaz');
  const t = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(m.tournament_id);
  const START = { '501': 501, '701': 701, '1001': 1001 };
  const startScore = START[t && t.game_mode] ?? null;
  const tx = db.transaction(() => {
    for (const x of [w, l]) {
      if (!x) continue;
      db.prepare(`UPDATE matches SET ${x.col} = NULL,
                   status = CASE WHEN status = 'ready' THEN 'pending' ELSE status END,
                   board_id = NULL WHERE id = ?`).run(x.n.id);
      db.prepare("UPDATE boards SET current_match_id = NULL, status = 'idle' WHERE current_match_id = ?").run(x.n.id);
    }
    db.prepare("UPDATE boards SET current_match_id = NULL, status = 'idle' WHERE current_match_id = ?").run(m.id);
    db.prepare('DELETE FROM throws WHERE match_id = ?').run(m.id);
    db.prepare(`UPDATE match_stats SET total_score = 0, darts_thrown = 0, turns = 0, legs_won = 0, sets_won = 0,
                 best_checkout = 0, tons = 0, ton_plus = 0, one_eighty = 0, high_outs = 0, darts_in_finished_legs = 0
               WHERE match_id = ?`).run(m.id);
    db.prepare(`UPDATE matches SET status = 'ready', winner_entry_id = NULL, p1_legs = 0, p2_legs = 0,
                 p1_sets = 0, p2_sets = 0, is_walkover = 0, finished_at = NULL, board_id = NULL,
                 current_leg = 1, current_set = 1, current_turn = 1, starter_slot = 1,
                 p1_sub_turn = 1, p2_sub_turn = 1, p1_leg_score = ?, p2_leg_score = ?,
                 cricket_state_json = NULL, cricket_undo_json = NULL
               WHERE id = ?`).run(startScore, startScore, m.id);
    if (st && st.status === 'finished') db.prepare("UPDATE stages SET status = 'running' WHERE id = ?").run(st.id);
    db.prepare("UPDATE tournaments SET status = 'running' WHERE id = ? AND status = 'finished'").run(m.tournament_id);
  });
  tx();
  return db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
}

// Henüz başlamamış maçların leg/set hedefini güncelle (dashboard: tur bazında leg)
function setPendingRoundLegs(tournamentId, stageId, bracket, round, legs, sets) {
  const rows = db.prepare(`SELECT m.id FROM matches m WHERE m.tournament_id = ? AND m.stage_id = ?
      AND m.bracket = ? AND (? IS NULL OR m.round = ?) AND m.status IN ('pending','ready')
      AND NOT EXISTS (SELECT 1 FROM throws t WHERE t.match_id = m.id)`).all(tournamentId, stageId, bracket, round, round);
  const upd = db.prepare('UPDATE matches SET legs_to_win = ?, sets_to_win = ? WHERE id = ?');
  for (const r of rows) upd.run(legs, sets, r.id);
  return rows.length;
}

function renamePlayer(playerId, userId, name) {
  return db.prepare('UPDATE players SET name = ? WHERE id = ? AND user_id = ?').run(name, playerId, userId).changes;
}

// Bir maçı (ve bağlı throws/match_stats satırlarını) tamamen kaldır.
// Çift elemede bye nedeniyle oluşan "ölü" loser-braket kutularını temizlemek için.
function deleteMatch(id) {
  db.prepare('DELETE FROM throws WHERE match_id = ?').run(id);
  db.prepare('DELETE FROM match_stats WHERE match_id = ?').run(id);
  db.prepare('DELETE FROM matches WHERE id = ?').run(id);
}

// --- Throws ---
function addThrow(t) {
  const info = db.prepare(`
    INSERT INTO throws (match_id, leg_index, set_index, player_slot, score, remaining_after, bust, is_finish, darts_used)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    t.match_id, t.leg_index, t.set_index, t.player_slot, t.score, t.remaining_after,
    t.bust ? 1 : 0, t.is_finish ? 1 : 0,
    Number.isInteger(t.darts_used) && t.darts_used >= 1 && t.darts_used <= 3 ? t.darts_used : 3
  );
  return info.lastInsertRowid;
}
function throwsForMatch(matchId) {
  return db.prepare('SELECT * FROM throws WHERE match_id = ? ORDER BY id').all(matchId);
}
function lastThrow(matchId) {
  return db.prepare('SELECT * FROM throws WHERE match_id = ? ORDER BY id DESC LIMIT 1').get(matchId);
}
function deleteThrow(id) {
  db.prepare('DELETE FROM throws WHERE id = ?').run(id);
}

// --- Match stats ---
function getStats(matchId, slot) {
  return db.prepare('SELECT * FROM match_stats WHERE match_id = ? AND player_slot = ?').get(matchId, slot);
}
function updateStats(matchId, slot, delta) {
  const cur = getStats(matchId, slot);
  const next = { ...cur };
  for (const k of Object.keys(delta)) {
    if (k === 'best_checkout') next[k] = Math.max(cur[k] || 0, delta[k]);
    else next[k] = (cur[k] || 0) + delta[k];
  }
  db.prepare(`UPDATE match_stats SET
    total_score = ?, darts_thrown = ?, turns = ?,
    legs_won = ?, sets_won = ?, best_checkout = ?,
    tons = ?, ton_plus = ?, one_eighty = ?,
    high_outs = ?, darts_in_finished_legs = ?
    WHERE match_id = ? AND player_slot = ?`)
    .run(next.total_score, next.darts_thrown, next.turns,
         next.legs_won, next.sets_won, next.best_checkout,
         next.tons, next.ton_plus, next.one_eighty,
         next.high_outs || 0, next.darts_in_finished_legs || 0,
         matchId, slot);
}
function statsForMatch(matchId) {
  return db.prepare('SELECT * FROM match_stats WHERE match_id = ? ORDER BY player_slot').all(matchId);
}
// best_checkout "en yüksek çıkış" değeridir; updateStats onu Math.max ile tuttuğu için
// bir atış geri alınınca DÜŞÜRÜLEMEZ. Geri almadan sonra kalan finish atışlarından
// yeniden hesaplayıp doğrudan yazar (silinen yüksek çıkış hayalet kalmasın).
// Tablet offline kuyruğu için idempotent atış uygulama.
// clientId verilmişse: daha önce işlenmiş mi diye bakar; işlenmişse fn'i ÇALIŞTIRMADAN
// { duplicate: true } döner. Değilse fn'i (engine.recordThrow) çalıştırır, clientId'yi
// işaretler ve fn sonucunu döner — hepsi tek transaction'da (atomik).
// clientId yoksa: eski davranış — sadece fn çalıştırılır (geriye dönük uyumlu).
function applyThrowIdempotent(clientId, matchId, fn) {
  if (!clientId) return fn();
  const tx = db.transaction(() => {
    const seen = db.prepare('SELECT 1 FROM applied_client_throws WHERE client_id = ?').get(clientId);
    if (seen) return { duplicate: true };
    const result = fn();
    db.prepare('INSERT INTO applied_client_throws (client_id, match_id) VALUES (?, ?)')
      .run(clientId, matchId || null);
    return result;
  });
  return tx();
}

function recomputeBestCheckout(matchId, slot) {
  const row = db.prepare(
    'SELECT MAX(score) AS mx FROM throws WHERE match_id = ? AND player_slot = ? AND is_finish = 1'
  ).get(matchId, slot);
  const best = (row && row.mx) ? row.mx : 0;
  db.prepare('UPDATE match_stats SET best_checkout = ? WHERE match_id = ? AND player_slot = ?')
    .run(best, matchId, slot);
  return best;
}

// Turnuva boyunca bir oyuncunun tüm maçlarındaki istatistiklerini topla.
// Doubles modunda entry'ler iki oyuncudan oluşur; istatistikler entry bazlı kalır
// ama rapor oyuncu bazlı istendiğinde entry'yi iki oyuncuya da yayıyoruz.
function tournamentPlayerReport(tournamentId) {
  // Her entry için slot-1/slot-2 istatistiklerini toplar
  // Sonra oyuncu bazında grupla
  const rows = db.prepare(`
    SELECT
      m.id AS match_id,
      CASE WHEN s.player_slot = 1 THEN m.entry1_id ELSE m.entry2_id END AS entry_id,
      s.total_score, s.darts_thrown, s.turns,
      s.legs_won, s.sets_won, s.best_checkout,
      s.tons, s.ton_plus, s.one_eighty,
      s.high_outs, s.darts_in_finished_legs,
      m.status AS match_status,
      m.winner_entry_id,
      CASE WHEN s.player_slot = 1 THEN m.entry1_id ELSE m.entry2_id END = m.winner_entry_id AS is_winner
    FROM matches m
    JOIN match_stats s ON s.match_id = m.id
    WHERE m.tournament_id = ? AND m.is_walkover = 0
  `).all(tournamentId);

  // entry -> aggregated stats
  const byEntry = {};
  for (const r of rows) {
    if (!r.entry_id) continue;
    if (!byEntry[r.entry_id]) {
      byEntry[r.entry_id] = {
        entry_id: r.entry_id,
        matches_played: 0,
        matches_won: 0,
        total_score: 0,
        darts_thrown: 0,
        turns: 0,
        legs_won: 0,
        sets_won: 0,
        best_checkout: 0,
        tons: 0,
        ton_plus: 0,
        one_eighty: 0,
        high_outs: 0,
        darts_in_finished_legs: 0,
      };
    }
    const agg = byEntry[r.entry_id];
    if (r.match_status === 'finished' || r.match_status === 'live') {
      agg.matches_played += (r.match_status === 'finished') ? 1 : 0;
    }
    if (r.is_winner) agg.matches_won += 1;
    agg.total_score += r.total_score || 0;
    agg.darts_thrown += r.darts_thrown || 0;
    agg.turns += r.turns || 0;
    agg.legs_won += r.legs_won || 0;
    agg.sets_won += r.sets_won || 0;
    agg.best_checkout = Math.max(agg.best_checkout, r.best_checkout || 0);
    agg.tons += r.tons || 0;
    agg.ton_plus += r.ton_plus || 0;
    agg.one_eighty += r.one_eighty || 0;
    agg.high_outs += r.high_outs || 0;
    agg.darts_in_finished_legs += r.darts_in_finished_legs || 0;
  }

  // Entry bilgisini ve türetilmiş metrikleri ekle
  const out = [];
  for (const entryId of Object.keys(byEntry)) {
    const agg = byEntry[entryId];
    const entry = entryById(+entryId);
    if (!entry) continue;
    const avg3 = agg.darts_thrown > 0 ? (agg.total_score / agg.darts_thrown) * 3 : 0;
    const dartsPerLeg = agg.legs_won > 0 ? agg.darts_in_finished_legs / agg.legs_won : 0;
    out.push({
      ...agg,
      entry,
      label: entry.player1?.nickname || entry.player1?.name || '?',
      label_full: entry.player2
        ? `${entry.player1?.name || '?'} / ${entry.player2?.name || '?'}`
        : entry.player1?.name || '?',
      average_3dart: +avg3.toFixed(2),
      darts_per_leg: +dartsPerLeg.toFixed(1),
    });
  }
  // Sıralama: kazanılan maç → kazanılan leg → 3-ok ortalaması
  out.sort((a, b) =>
    b.matches_won - a.matches_won ||
    b.legs_won - a.legs_won ||
    b.average_3dart - a.average_3dart
  );
  return out;
}

// --- Reset ---
function resetAll(userId = null) {
  if (userId == null) {
    // Legacy global reset
    db.exec(`
      DELETE FROM throws;
      DELETE FROM match_stats;
      DELETE FROM matches;
      DELETE FROM stages;
      DELETE FROM entries;
      DELETE FROM tournaments;
      UPDATE boards SET current_match_id = NULL, status = 'idle';
    `);
    return;
  }
  // Per-user reset: yalnızca o kullanıcıya ait turnuvaları temizle.
  // tournaments CASCADE ile stages/entries/matches'i düşürür; matches CASCADE throws/match_stats'i düşürür.
  // Kullanıcının board'larını idle'a çek.
  db.prepare(`DELETE FROM tournaments WHERE user_id = ?`).run(userId);
  db.prepare(
    `UPDATE boards SET current_match_id = NULL, status = 'idle' WHERE user_id = ?`
  ).run(userId);
}

// Walkover: rakip gelmedi, winnerSlot (1|2) kazanır — dart atılmaz, istatistik sayılmaz
function walkoverMatch(matchId, winnerSlot) {
  const m = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!m) return null;
  const winnerEntryId = winnerSlot === 1 ? m.entry1_id : m.entry2_id;

  // Hükmen sonucu leg skoru olarak da yaz: kazanan legs_to_win, gelmeyen 0.
  // Böylece round-robin klasmanındaki leg-farkı sıralaması gerçeği yansıtır
  // (gelmeyen oyuncu en sona düşer). is_walkover=1 olduğu için 3DA/atış
  // istatistikleri ETKİLENMEZ — tournamentPlayerReport walkover maçlarını dışlar.
  let legsToWin = m.legs_to_win;
  if (!legsToWin) {
    const t = db.prepare('SELECT legs_to_win FROM tournaments WHERE id = ?').get(m.tournament_id);
    legsToWin = (t && t.legs_to_win) || 1;
  }
  const p1Legs = winnerSlot === 1 ? legsToWin : 0;
  const p2Legs = winnerSlot === 2 ? legsToWin : 0;

  db.prepare(`
    UPDATE matches SET
      status = 'finished',
      winner_entry_id = ?,
      p1_legs = ?,
      p2_legs = ?,
      is_walkover = 1,
      finished_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(winnerEntryId, p1Legs, p2Legs, matchId);
  return db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
}

// ─── Team Pool ───────────────────────────────────────────────────────────────
// Her game_mode için gizli bir havuz turnuvası tutar (board'da oynanacak takım maçları için).
function getOrCreateTeamPool(userId, gameMode) {
  const POOL_NAME = `__team_pool_${gameMode}__`;
  const existing = db.prepare(
    'SELECT * FROM tournaments WHERE user_id = ? AND name = ? LIMIT 1'
  ).get(userId, POOL_NAME);

  if (existing) {
    const stage = db.prepare('SELECT * FROM stages WHERE tournament_id = ? LIMIT 1').get(existing.id);
    if (stage) return { tournamentId: existing.id, stageId: stage.id };
    const ns = createStage(existing.id, 0, 'single_elim');
    return { tournamentId: existing.id, stageId: ns.id };
  }
  const info = db.prepare(
    `INSERT INTO tournaments (user_id, name, game_mode, team_mode, legs_to_win, sets_to_win)
     VALUES (?, ?, ?, 'singles', 2, 1)`
  ).run(userId, POOL_NAME, gameMode);
  const stage = createStage(info.lastInsertRowid, 0, 'single_elim');
  return { tournamentId: info.lastInsertRowid, stageId: stage.id };
}

// Oyuncuyu isimle bul; yoksa oluştur. null → null döner.
function getOrCreatePlayerByName(userId, name) {
  if (!name) return null;
  const existing = db.prepare(
    'SELECT id FROM players WHERE user_id = ? AND (name = ? OR nickname = ?) LIMIT 1'
  ).get(userId, name, name);
  if (existing) return existing.id;
  const info = db.prepare('INSERT INTO players (user_id, name) VALUES (?, ?)').run(userId, name);
  return info.lastInsertRowid;
}

// match_id ile team_phase_match bul (finish hook için).
function teamPhaseMatchByMatchId(matchId) {
  return db.prepare(
    `SELECT tpm.*, te.user_id AS team_user_id, tp.team_event_id AS event_id
     FROM team_phase_matches tpm
     JOIN team_phases tp ON tpm.team_phase_id = tp.id
     JOIN team_events te ON tp.team_event_id = te.id
     WHERE tpm.match_id = ? LIMIT 1`
  ).get(matchId);
}

// --- Team Events ---
function createTeamEvent(data) {
  const info = db.prepare(`
    INSERT INTO team_events (user_id, name, team1_name, team2_name)
    VALUES (?, ?, ?, ?)
  `).run(data.user_id || null, data.name, data.team1_name, data.team2_name);
  return db.prepare('SELECT * FROM team_events WHERE id = ?').get(info.lastInsertRowid);
}
function allTeamEvents(userId = null) {
  if (userId == null) return db.prepare('SELECT * FROM team_events ORDER BY id DESC').all();
  return db.prepare('SELECT * FROM team_events WHERE user_id = ? ORDER BY id DESC').all(userId);
}
function teamEventById(id) {
  return db.prepare('SELECT * FROM team_events WHERE id = ?').get(id);
}
function updateTeamEvent(id, fields) {
  const allowed = ['name', 'team1_name', 'team2_name', 'status', 'team1_score', 'team2_score', 'bracket_json', 'teams_json'];
  const keys = Object.keys(fields).filter(k => allowed.includes(k));
  if (!keys.length) return;
  const sql = `UPDATE team_events SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...keys.map(k => fields[k]), id);
}
function deleteTeamEvent(id) {
  db.prepare('DELETE FROM team_events WHERE id = ?').run(id);
}

// --- Team Phases ---
function createTeamPhase(data) {
  const info = db.prepare(`
    INSERT INTO team_phases
    (team_event_id, user_id, phase_type, phase_order, enabled, point_value,
     match_count, legs_to_win, sets_to_win, game_mode, game_config_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.team_event_id, data.user_id || null,
    data.phase_type, data.phase_order,
    data.enabled !== undefined ? data.enabled : 1,
    data.point_value !== undefined ? data.point_value : 1,
    data.match_count || 0,
    data.legs_to_win || 3,
    data.sets_to_win || 1,
    data.game_mode || '501',
    data.game_config_json || null
  );
  return db.prepare('SELECT * FROM team_phases WHERE id = ?').get(info.lastInsertRowid);
}
function phasesForEvent(teamEventId) {
  return db.prepare('SELECT * FROM team_phases WHERE team_event_id = ? ORDER BY phase_order').all(teamEventId);
}
function teamPhaseById(id) {
  return db.prepare('SELECT * FROM team_phases WHERE id = ?').get(id);
}
function updateTeamPhase(id, fields) {
  const allowed = ['enabled', 'point_value', 'match_count', 'legs_to_win', 'sets_to_win',
                   'game_mode', 'game_config_json', 'status'];
  const keys = Object.keys(fields).filter(k => allowed.includes(k));
  if (!keys.length) return;
  const sql = `UPDATE team_phases SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...keys.map(k => fields[k]), id);
}

// --- Team Phase Matches ---
function createTeamPhaseMatch(data) {
  const info = db.prepare(`
    INSERT INTO team_phase_matches
    (team_phase_id, user_id, match_order, team1_player, team2_player,
     game_mode, legs_to_win, sets_to_win, game_config_json, walkover)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.team_phase_id, data.user_id || null,
    data.match_order, data.team1_player || null, data.team2_player || null,
    data.game_mode || '501',
    data.legs_to_win || 3,
    data.sets_to_win || 1,
    data.game_config_json || null,
    data.walkover ? 1 : 0
  );
  return db.prepare('SELECT * FROM team_phase_matches WHERE id = ?').get(info.lastInsertRowid);
}
function matchesForPhase(teamPhaseId) {
  return db.prepare(
    'SELECT * FROM team_phase_matches WHERE team_phase_id = ? ORDER BY match_order'
  ).all(teamPhaseId);
}
function teamPhaseMatchById(id) {
  return db.prepare('SELECT * FROM team_phase_matches WHERE id = ?').get(id);
}
function updateTeamPhaseMatch(id, fields) {
  const allowed = ['team1_player', 'team2_player', 'game_mode', 'legs_to_win', 'sets_to_win',
                   'game_config_json', 'winner_slot', 'team1_legs', 'team2_legs',
                   'walkover', 'status', 'match_id'];
  const keys = Object.keys(fields).filter(k => allowed.includes(k));
  if (!keys.length) return;
  const sql = `UPDATE team_phase_matches SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...keys.map(k => fields[k]), id);
}
function deleteTeamPhaseMatch(id) {
  db.prepare('DELETE FROM team_phase_matches WHERE id = ?').run(id);
}

// Takım maçı puanlarını yeniden hesapla (tüm bitmiş phase maçlarından)
function recalcTeamScores(teamEventId) {
  const phases = phasesForEvent(teamEventId);
  let t1 = 0, t2 = 0;
  for (const ph of phases) {
    if (!ph.enabled) continue;
    const phMatches = matchesForPhase(ph.id);
    for (const pm of phMatches) {
      if (pm.status === 'finished' && pm.winner_slot) {
        if (pm.winner_slot === 1) t1 += ph.point_value;
        else t2 += ph.point_value;
      }
    }
  }
  updateTeamEvent(teamEventId, { team1_score: t1, team2_score: t2 });
  return { team1_score: t1, team2_score: t2 };
}

// Turnuva bitince board'ları serbest bırak (veri silmeden)
function clearUserBoards(userId) {
  if (!userId) return;
  db.prepare(
    `UPDATE boards SET current_match_id = NULL, status = 'idle' WHERE user_id = ?`
  ).run(userId);
}

// Sadece BELİRLİ bir turnuvaya atanmış board'ları serbest bırakır.
// clearUserBoards'ın aksine, aynı kullanıcının paralel oynayan başka
// turnuvalarının board'larına dokunmaz (federasyon / çok-turnuvalı senaryo).
// Sıfırlanan board'ların listesini döndürür (caller event yayınlasın diye).
function clearTournamentBoards(userId, tournamentId) {
  if (!userId || !tournamentId) return [];
  const boards = db.prepare(
    `SELECT * FROM boards WHERE user_id = ? AND tournament_id = ?`
  ).all(userId, tournamentId);
  db.prepare(
    `UPDATE boards SET current_match_id = NULL, status = 'idle'
       WHERE user_id = ? AND tournament_id = ?`
  ).run(userId, tournamentId);
  return boards;
}

// =========================================================
//  LIG & SEZON helper fonksiyonlari
//  Hepsi multi-tenant: user_id ile scope edilir.
// =========================================================

// --- Competitions ---
function createCompetition(data) {
  const info = db.prepare(`
    INSERT INTO competitions
      (user_id, name, type, category, planned_sessions, meet_count,
       game_mode, team_mode, legs_to_win, sets_to_win, points_json, config_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.user_id || null,
    data.name,
    data.type || 'season',
    data.category || null,
    data.planned_sessions || 1,
    data.meet_count || 1,
    data.game_mode || '501',
    data.team_mode || 'singles',
    data.legs_to_win || 2,
    data.sets_to_win || 1,
    typeof data.points_json === 'string'
      ? data.points_json
      : JSON.stringify(data.points_json || { '1': 10, '2': 7, '3': 5, 'default': 1 }),
    data.config_json || null,
  );
  return db.prepare('SELECT * FROM competitions WHERE id = ?').get(info.lastInsertRowid);
}

function allCompetitions(userId = null) {
  if (userId == null) {
    return db.prepare('SELECT * FROM competitions ORDER BY id DESC').all();
  }
  return db.prepare(
    'SELECT * FROM competitions WHERE user_id = ? ORDER BY id DESC'
  ).all(userId);
}

function competitionById(id, userId = null) {
  if (userId == null) {
    return db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  }
  return db.prepare(
    'SELECT * FROM competitions WHERE id = ? AND user_id = ?'
  ).get(id, userId);
}

// --- Izleyici paylasim token'i (gizli link) ---
// Token uretir (varsa mevcut token'i dondurur), sadece sahibi degistirir.
function setCompetitionPublicToken(id, userId, token) {
  const info = db.prepare(
    'UPDATE competitions SET public_token = ? WHERE id = ? AND user_id = ?'
  ).run(token, id, userId);
  return info.changes > 0;
}
// Token'i kaldirir (paylasimi kapatir).
function clearCompetitionPublicToken(id, userId) {
  const info = db.prepare(
    'UPDATE competitions SET public_token = NULL WHERE id = ? AND user_id = ?'
  ).run(id, userId);
  return info.changes > 0;
}
// Token ile competition bul (auth'suz public erisim). userId scope'u YOK — token'in
// kendisi yetki. draft sezonlar paylasilsa bile token tutuldugu surece erisilir;
// endpoint tarafinda istenirse status filtrelenir.
function competitionByPublicToken(token) {
  if (!token) return null;
  return db.prepare('SELECT * FROM competitions WHERE public_token = ?').get(token);
}

// --- Turnuva izleyici paylasim token'i (gizli link) — ayri tablo (tournament_share) ---
// Mevcut token'i dondurur; yoksa verilen token'i yazar. Sadece sahibi degistirir.
function tournamentShareToken(tournamentId, userId) {
  // Sahiplik kontrolu (userId verilirse): turnuva bu kullaniciya ait mi?
  if (userId != null) {
    const t = db.prepare('SELECT user_id FROM tournaments WHERE id = ?').get(tournamentId);
    if (!t || (t.user_id != null && t.user_id !== userId)) return null;
  }
  const row = db.prepare('SELECT public_token FROM tournament_share WHERE tournament_id = ?').get(tournamentId);
  return row ? row.public_token : null;
}
function setTournamentPublicToken(tournamentId, userId, token) {
  const t = db.prepare('SELECT user_id FROM tournaments WHERE id = ?').get(tournamentId);
  if (!t || (t.user_id != null && t.user_id !== userId)) return false;
  const exists = !!db.prepare('SELECT 1 FROM tournament_share WHERE tournament_id = ?').get(tournamentId);
  if (exists) {
    db.prepare('UPDATE tournament_share SET public_token = ? WHERE tournament_id = ?').run(token, tournamentId);
  } else {
    db.prepare('INSERT INTO tournament_share (tournament_id, public_token) VALUES (?, ?)').run(tournamentId, token);
  }
  return true;
}
function clearTournamentPublicToken(tournamentId, userId) {
  const t = db.prepare('SELECT user_id FROM tournaments WHERE id = ?').get(tournamentId);
  if (!t || (t.user_id != null && t.user_id !== userId)) return false;
  db.prepare('UPDATE tournament_share SET public_token = NULL WHERE tournament_id = ?').run(tournamentId);
  return true;
}
// Token ile turnuva bul (auth'suz public erisim). userId scope'u YOK — token yetki.
function tournamentByPublicToken(token) {
  if (!token) return null;
  const row = db.prepare('SELECT tournament_id FROM tournament_share WHERE public_token = ?').get(token);
  if (!row) return null;
  return db.prepare('SELECT * FROM tournaments WHERE id = ?').get(row.tournament_id);
}

function updateCompetition(id, userId, fields) {
  const allowed = ['name', 'category', 'planned_sessions', 'meet_count',
                   'game_mode', 'team_mode', 'legs_to_win', 'sets_to_win',
                   'points_json', 'status', 'config_json'];
  const keys = Object.keys(fields).filter(k => allowed.includes(k));
  if (!keys.length) return null;
  const vals = keys.map(k => {
    const v = fields[k];
    // points_json/config_json: obje gelirse stringle
    if ((k === 'points_json' || k === 'config_json') && v && typeof v !== 'string') {
      return JSON.stringify(v);
    }
    return v;
  });
  const sql = `UPDATE competitions SET ${keys.map(k => `${k} = ?`).join(', ')}
               WHERE id = ? AND user_id = ?`;
  db.prepare(sql).run(...vals, id, userId);
  return competitionById(id, userId);
}

function deleteCompetition(id, userId) {
  db.prepare('DELETE FROM competitions WHERE id = ? AND user_id = ?').run(id, userId);
}

// --- Competition Players ---
function addCompetitionPlayer(competitionId, playerId, joinedSession = 1) {
  try {
    const info = db.prepare(`
      INSERT INTO competition_players (competition_id, player_id, joined_session)
      VALUES (?, ?, ?)
    `).run(competitionId, playerId, joinedSession);
    return db.prepare('SELECT * FROM competition_players WHERE id = ?').get(info.lastInsertRowid);
  } catch (e) {
    // UNIQUE constraint: zaten eklenmis
    return db.prepare(
      'SELECT * FROM competition_players WHERE competition_id = ? AND player_id = ?'
    ).get(competitionId, playerId);
  }
}

function competitionPlayers(competitionId) {
  return db.prepare(`
    SELECT cp.*, p.name AS player_name, p.nickname AS player_nickname
    FROM competition_players cp
    JOIN players p ON p.id = cp.player_id
    WHERE cp.competition_id = ?
    ORDER BY cp.total_points DESC, p.name ASC
  `).all(competitionId);
}

function removeCompetitionPlayer(competitionId, playerId) {
  db.prepare(
    'DELETE FROM competition_players WHERE competition_id = ? AND player_id = ?'
  ).run(competitionId, playerId);
}

// --- Competition Sessions (oturumlar) ---
// NOT: Tablo adi 'competition_sessions' - express-session'in 'sessions'
//      tablosuyla cakismamasi icin. JS API'leri kisa adda kalir.
// ---- Lig Planı (Berger / circle method) ----

// Circle yöntemiyle tüm round'ları üretir.
// playerIds: oyuncu ID dizisi (en az 2)
// meetCount: herkes birbirleriyle kaç kez oynasın
// Dönüş: [ { roundNumber, meeting, pairs: [{p1,p2}] }, ... ]
function bergerRounds(playerIds, meetCount) {
  const mc = meetCount || 1;
  const base = [...playerIds];
  if (base.length % 2 === 1) base.push(null); // BYE
  const n = base.length;
  const roundsPerMeeting = n - 1;
  const allRounds = [];

  for (let m = 0; m < mc; m++) {
    const players = [...base];
    // 2. karşılaşmada ev/deplasman ters
    const swap = m % 2 === 1;
    const fixed = players[0];
    const rotating = players.slice(1);
    for (let r = 0; r < roundsPerMeeting; r++) {
      const circle = [fixed, ...rotating];
      const pairs = [];
      for (let i = 0; i < n / 2; i++) {
        const a = circle[i];
        const b = circle[n - 1 - i];
        if (a !== null && b !== null) {
          pairs.push(swap ? { p1: b, p2: a } : { p1: a, p2: b });
        }
      }
      allRounds.push({
        roundNumber: m * roundsPerMeeting + r + 1,
        meeting: m + 1,
        pairs,
      });
      // Döndür: son eleman ikinci sıraya girer
      rotating.unshift(rotating.pop());
    }
  }
  return allRounds;
}

// Lig planını üretir: sadece league_schedule doldurur (competition_sessions yaratmaz).
// Varsa eski planı temizler (sadece henüz başlatılmamış — session_id NULL — satırlar silinir).
function generateLeaguePlan(competitionId, userId) {
  const comp = db.prepare('SELECT * FROM competitions WHERE id = ? AND user_id = ?').get(competitionId, userId);
  if (!comp) throw new Error('Competition bulunamadı');
  if (comp.type !== 'league') throw new Error('Sadece lig formatında plan üretilebilir');

  const players = db.prepare(
    'SELECT player_id FROM competition_players WHERE competition_id = ? ORDER BY id ASC'
  ).all(competitionId).map(r => r.player_id);
  if (players.length < 2) throw new Error('Lig planı için en az 2 oyuncu gerekli');

  const meetCount = comp.meet_count || 1;
  const rounds = bergerRounds(players, meetCount);

  // Henüz başlatılmamış (session_id NULL) eski plan satırlarını sil
  db.prepare('DELETE FROM league_schedule WHERE competition_id = ? AND session_id IS NULL').run(competitionId);

  const insertSchedule = db.prepare(
    'INSERT INTO league_schedule (competition_id, round_number, meeting_number, player1_id, player2_id) VALUES (?,?,?,?,?)'
  );
  db.transaction(() => {
    for (const round of rounds) {
      for (const pair of round.pairs) {
        insertSchedule.run(competitionId, round.roundNumber, round.meeting, pair.p1, pair.p2);
      }
    }
  })();

  db.prepare('UPDATE competitions SET plan_generated = 1 WHERE id = ?').run(competitionId);
  return { rounds: rounds.length, matchups: rounds.reduce((s, r) => s + r.pairs.length, 0) };
}

// Lig planını döndürür: her round + eşleşmeleri + session/tournament bilgisi
function leagueSchedule(competitionId) {
  const rows = db.prepare(`
    SELECT ls.*, p1.name AS p1_name, p2.name AS p2_name,
           t.status AS tournament_status
    FROM league_schedule ls
    LEFT JOIN players p1 ON p1.id = ls.player1_id
    LEFT JOIN players p2 ON p2.id = ls.player2_id
    LEFT JOIN tournaments t ON t.id = ls.tournament_id
    WHERE ls.competition_id = ?
    ORDER BY ls.round_number ASC, ls.id ASC
  `).all(competitionId);

  // Round'lara grupla (aynı round_number'daki tüm eşleşmeler bir arada)
  const roundMap = new Map();
  for (const row of rows) {
    if (!roundMap.has(row.round_number)) {
      // session_status: tournament_status'tan türet
      let session_status = 'planned';
      if (row.tournament_status === 'finished') session_status = 'finished';
      else if (row.tournament_status === 'running') session_status = 'running';
      else if (row.session_id) session_status = 'planned'; // oturuma bağlı ama henüz başlamadı

      roundMap.set(row.round_number, {
        round_number: row.round_number,
        meeting_number: row.meeting_number,
        session_id: row.session_id,
        tournament_id: row.tournament_id,
        tournament_status: row.tournament_status,
        session_status,
        results_recorded: !!row.results_recorded,
        pairs: [],
      });
    }
    roundMap.get(row.round_number).pairs.push({
      player1_id: row.player1_id,
      player2_id: row.player2_id,
      p1_name: row.p1_name,
      p2_name: row.p2_name,
    });
  }
  return [...roundMap.values()];
}

// Bir round'u oturuma ve turnuvaya bağlar.
// tournamentId NULL ise sadece session_id güncellenir (henüz başlatılmamış round'u güne taşımak için).
function linkRoundToSession(competitionId, roundNumber, sessionId, tournamentId) {
  if (tournamentId == null) {
    db.prepare(
      'UPDATE league_schedule SET session_id = ? WHERE competition_id = ? AND round_number = ?'
    ).run(sessionId, competitionId, roundNumber);
  } else {
    db.prepare(
      'UPDATE league_schedule SET session_id = ?, tournament_id = ? WHERE competition_id = ? AND round_number = ?'
    ).run(sessionId, tournamentId, competitionId, roundNumber);
  }
}

// Round-bazlı finalize destek: lig için bir round'un mini turnuvasından
// her oyuncunun (wins, losses, legs_won, legs_lost) çıkarıp klasmana yansıtır.
// Idempotent: results_recorded=1 ise hiçbir şey yapmaz, false döner.
// Dönüş: { ok, recorded, perPlayer: [{player_id, wins, losses, legs_won, legs_lost, points}] }
function recordLeagueRoundResults(competitionId, roundNumber, userId, opts = {}) {
  const comp = db.prepare('SELECT * FROM competitions WHERE id = ? AND user_id = ?').get(competitionId, userId);
  if (!comp) throw new Error('Competition bulunamadı');
  if (comp.type !== 'league') throw new Error('Sadece lig formatında round finalize edilebilir');

  const row = db.prepare(
    'SELECT * FROM league_schedule WHERE competition_id = ? AND round_number = ? LIMIT 1'
  ).get(competitionId, roundNumber);
  if (!row) throw new Error(`Round ${roundNumber} planda yok`);
  if (!row.tournament_id) throw new Error(`Round ${roundNumber} henüz başlatılmadı`);
  if (row.results_recorded) {
    return { ok: false, already: true };
  }

  const t = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(row.tournament_id);
  if (!t) throw new Error('Round turnuvası bulunamadı');
  if (t.status !== 'finished') throw new Error('Round henüz bitmedi — önce tüm maçları tamamla');

  // Maçlar + entry → player haritası
  const matches = db.prepare(
    'SELECT * FROM matches WHERE tournament_id = ? AND status = ?'
  ).all(row.tournament_id, 'finished');
  const entries = db.prepare(
    'SELECT * FROM entries WHERE tournament_id = ?'
  ).all(row.tournament_id);
  const entryToPlayer = new Map();
  for (const e of entries) entryToPlayer.set(e.id, e.player1_id);

  // Per-player toplama
  const perPlayer = new Map(); // player_id → { wins, losses, legs_won, legs_lost }
  function ensure(pid) {
    if (!perPlayer.has(pid)) perPlayer.set(pid, { wins: 0, losses: 0, legs_won: 0, legs_lost: 0 });
    return perPlayer.get(pid);
  }
  for (const m of matches) {
    const p1 = entryToPlayer.get(m.entry1_id);
    const p2 = entryToPlayer.get(m.entry2_id);
    if (!p1 || !p2) continue;
    const a = ensure(p1);
    const b = ensure(p2);
    a.legs_won  += m.p1_legs || 0;
    a.legs_lost += m.p2_legs || 0;
    b.legs_won  += m.p2_legs || 0;
    b.legs_lost += m.p1_legs || 0;
    if (m.winner_entry_id === m.entry1_id) { a.wins++; b.losses++; }
    else if (m.winner_entry_id === m.entry2_id) { b.wins++; a.losses++; }
  }

  // Maç başına puan: points_json['match'] varsa onu kullan, yoksa 3 (default)
  let matchPoints = 3;
  try {
    const pj = comp.points_json ? JSON.parse(comp.points_json) : {};
    if (pj && pj.match != null && !isNaN(+pj.match)) matchPoints = +pj.match;
  } catch (_) {}

  // Atış istatistiklerini topla (tournamentPlayerReport entry-bazlı agreggate döner)
  // ve player_id -> shotStats haritası kur.
  const shotByPlayer = {};
  try {
    const report = tournamentPlayerReport(row.tournament_id);
    for (const r of report) {
      const m3da = (r.darts_thrown > 0) ? (r.total_score / r.darts_thrown) * 3 : 0;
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
    console.warn('[recordLeagueRoundResults] shot stats warning:', err.message);
  }

  const result = [];
  const tx = db.transaction(() => {
    for (const [pid, st] of perPlayer.entries()) {
      const pts = (st.wins || 0) * matchPoints;
      addToCompetitionPlayerStats(competitionId, pid, {
        total_points: pts,
        // Bir round = bir "oturum katılımı" sayılmaz; gün/oturum konteyner.
        // Klasmandaki "Oturum" sutununu sezon ile tutarli tutmak icin 0.
        sessions_played: 0,
        matches_won:  st.wins,
        matches_lost: st.losses,
        legs_won:     st.legs_won,
        legs_lost:    st.legs_lost,
      });
      // Atış istatistikleri (sezonda olduğu gibi birikimli)
      if (shotByPlayer[pid]) {
        addShotStatsToCompetitionPlayer(competitionId, pid, shotByPlayer[pid]);
      }
      result.push({ player_id: pid, ...st, points: pts });
    }
    db.prepare(
      'UPDATE league_schedule SET results_recorded = 1, shot_stats_recorded = 1 WHERE competition_id = ? AND round_number = ?'
    ).run(competitionId, roundNumber);
  });
  tx();

  return { ok: true, recorded: result.length, perPlayer: result, match_points: matchPoints };
}

// Eski finalize edilmiş round'ların atış istatistiklerini geriye dönük yazar.
// results_recorded=1 + shot_stats_recorded=0 satırları işler. Idempotent.
// Maç G/M ve leg G/M YAZILMAZ (zaten yazıldı, double sayım olmaz).
function backfillShotStatsForCompetition(competitionId, userId) {
  const comp = db.prepare('SELECT * FROM competitions WHERE id = ? AND user_id = ?').get(competitionId, userId);
  if (!comp) throw new Error('Competition bulunamadı');
  if (comp.type !== 'league') throw new Error('Sadece lig için backfill');

  const rows = db.prepare(
    'SELECT * FROM league_schedule WHERE competition_id = ? AND results_recorded = 1 AND shot_stats_recorded = 0 AND tournament_id IS NOT NULL'
  ).all(competitionId);

  let totalRoundsBackfilled = 0;
  let totalPlayersTouched = 0;

  for (const row of rows) {
    let report;
    try {
      report = tournamentPlayerReport(row.tournament_id);
    } catch (err) {
      console.warn(`[backfill] R${row.round_number} report hatası:`, err.message);
      continue;
    }

    const tx = db.transaction(() => {
      for (const r of report) {
        const m3da = (r.darts_thrown > 0) ? (r.total_score / r.darts_thrown) * 3 : 0;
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
        if (p1id) { addShotStatsToCompetitionPlayer(competitionId, p1id, sStats); totalPlayersTouched++; }
        if (p2id) { addShotStatsToCompetitionPlayer(competitionId, p2id, sStats); totalPlayersTouched++; }
      }
      db.prepare(
        'UPDATE league_schedule SET shot_stats_recorded = 1 WHERE id = ?'
      ).run(row.id);
    });
    tx();
    totalRoundsBackfilled++;
  }

  return { rounds: totalRoundsBackfilled, players_touched: totalPlayersTouched };
}

// Bir round'un finalize edilip edilmediğini hızlıca döner
function leagueRoundResultsRecorded(competitionId, roundNumber) {
  const r = db.prepare(
    'SELECT results_recorded FROM league_schedule WHERE competition_id = ? AND round_number = ? LIMIT 1'
  ).get(competitionId, roundNumber);
  return !!(r && r.results_recorded);
}

function createSession(data) {
  // points_override_json: JSON string olarak saklanir. Caller object verirse stringle.
  let pOver = data.points_override_json;
  if (pOver != null && typeof pOver !== 'string') {
    try { pOver = JSON.stringify(pOver); } catch { pOver = null; }
  }
  const info = db.prepare(`
    INSERT INTO competition_sessions
      (competition_id, user_id, session_number, tournament_id, name, session_date,
       status, round_number, session_type, points_override_json, is_masters,
       reg_enabled, reg_status, capacity, checkin_enabled)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.competition_id,
    data.user_id || null,
    data.session_number,
    data.tournament_id || null,
    data.name || null,
    data.session_date || null,
    data.status || 'pending',
    data.round_number || null,
    data.session_type || 'bracket',
    pOver || null,
    data.is_masters ? 1 : 0,
    data.reg_enabled ? 1 : 0,
    data.reg_status || 'open',
    (data.capacity != null && data.capacity !== '') ? +data.capacity : null,
    data.checkin_enabled ? 1 : 0,
  );
  const row = db.prepare('SELECT * FROM competition_sessions WHERE id = ?').get(info.lastInsertRowid);
  if (data.reg_setup_json) {
    const js = typeof data.reg_setup_json === 'string' ? data.reg_setup_json : JSON.stringify(data.reg_setup_json);
    db.prepare('UPDATE competition_sessions SET reg_setup_json = ? WHERE id = ?').run(js, row.id);
    row.reg_setup_json = js;
  }
  return row;
}

function sessionsForCompetition(competitionId) {
  return db.prepare(
    'SELECT * FROM competition_sessions WHERE competition_id = ? ORDER BY session_number ASC'
  ).all(competitionId);
}

function sessionById(id) {
  return db.prepare('SELECT * FROM competition_sessions WHERE id = ?').get(id);
}

function updateSession(id, fields) {
  const allowed = ['session_number', 'tournament_id', 'name', 'session_date',
                   'status', 'finished_at', 'round_number', 'session_type',
                   'points_override_json', 'is_masters',
                   'reg_enabled', 'reg_status', 'capacity', 'checkin_enabled', 'reg_setup_json'];
  const keys = Object.keys(fields).filter(k => allowed.includes(k));
  if (!keys.length) return;
  // points_override_json object verilirse stringle
  const values = keys.map(k => {
    let v = fields[k];
    if (k === 'points_override_json' && v != null && typeof v !== 'string') {
      try { v = JSON.stringify(v); } catch { v = null; }
    }
    if (k === 'is_masters' || k === 'reg_enabled' || k === 'checkin_enabled') v = v ? 1 : 0;
    return v;
  });
  const sql = `UPDATE competition_sessions SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...values, id);
}

function deleteSession(id) {
  db.prepare('DELETE FROM competition_sessions WHERE id = ?').run(id);
}

// --- Sezon Oturumu Online Kaydi (Dilim 1) ---
// Bagimsiz turnuva 'registrations' helper'larinin sezon esdegeri; session_id'ye bagli.
// Sahiplik kontrolu (userId scope) endpoint seviyesinde yapilir (mevcut kurala uygun).
function sessionRegistrations(sessionId) {
  return db.prepare(
    `SELECT r.*, u.email AS user_email, u.name AS user_name
       FROM session_registrations r
       LEFT JOIN users u ON u.id = r.user_id
      WHERE r.session_id = ?
      ORDER BY r.reg_order ASC, r.id ASC`
  ).all(sessionId);
}
function sessionRegistrationByUser(sessionId, userId) {
  return db.prepare('SELECT * FROM session_registrations WHERE session_id = ? AND user_id = ?')
    .get(sessionId, userId);
}
function countSessionRegistrations(sessionId, statuses) {
  const ph = statuses.map(() => '?').join(',');
  return db.prepare(
    `SELECT COUNT(*) AS n FROM session_registrations WHERE session_id = ? AND status IN (${ph})`
  ).get(sessionId, ...statuses).n;
}
// Kayit olustur — kontenjan doluysa yedek listeye alir. withdrawn/no_show ise yeniden aktive eder.
function createSessionRegistration(sessionId, competitionId, userId, capacity) {
  const existing = sessionRegistrationByUser(sessionId, userId);
  const activeCount = countSessionRegistrations(sessionId, ['registered', 'checked_in', 'confirmed']);
  const full = (capacity != null && capacity > 0 && activeCount >= capacity);
  const status = full ? 'waitlisted' : 'registered';
  if (existing) {
    if (ACTIVE_REG_STATUSES.includes(existing.status)) return existing;
    const maxOrder = db.prepare('SELECT COALESCE(MAX(reg_order),0) AS m FROM session_registrations WHERE session_id = ?').get(sessionId).m;
    db.prepare('UPDATE session_registrations SET status = ?, reg_order = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(status, maxOrder + 1, existing.id);
    return db.prepare('SELECT * FROM session_registrations WHERE id = ?').get(existing.id);
  }
  const maxOrder = db.prepare('SELECT COALESCE(MAX(reg_order),0) AS m FROM session_registrations WHERE session_id = ?').get(sessionId).m;
  const info = db.prepare(
    'INSERT INTO session_registrations (session_id, competition_id, user_id, status, reg_order) VALUES (?, ?, ?, ?, ?)'
  ).run(sessionId, competitionId, userId, status, maxOrder + 1);
  return db.prepare('SELECT * FROM session_registrations WHERE id = ?').get(info.lastInsertRowid);
}
// Kayit iptal — withdrawn yapar, kontenjan acildiysa ilk yedegi otomatik terfi ettirir.
function withdrawSessionRegistration(sessionId, userId, capacity) {
  const reg = sessionRegistrationByUser(sessionId, userId);
  if (!reg || !ACTIVE_REG_STATUSES.includes(reg.status)) return { ok: false, reason: 'not_active' };
  const wasActive = ['registered', 'checked_in', 'confirmed'].includes(reg.status);
  db.prepare("UPDATE session_registrations SET status = 'withdrawn', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(reg.id);
  let promoted = null;
  if (wasActive && capacity != null && capacity > 0) {
    const activeCount = countSessionRegistrations(sessionId, ['registered', 'checked_in', 'confirmed']);
    if (activeCount < capacity) {
      const next = db.prepare(
        "SELECT * FROM session_registrations WHERE session_id = ? AND status = 'waitlisted' ORDER BY reg_order ASC, id ASC LIMIT 1"
      ).get(sessionId);
      if (next) {
        db.prepare("UPDATE session_registrations SET status = 'registered', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(next.id);
        promoted = db.prepare('SELECT * FROM session_registrations WHERE id = ?').get(next.id);
      }
    }
  }
  return { ok: true, promoted };
}
function sessionRegistrationById(id) {
  return db.prepare('SELECT * FROM session_registrations WHERE id = ?').get(id);
}
function setSessionRegistrationStatus(id, status) {
  db.prepare('UPDATE session_registrations SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, id);
  return sessionRegistrationById(id);
}
// Kayit acik sezon oturumlari — herkese acik "Gelecek Turnuvalar" listesi icin.
function openSessionRegistrations() {
  const rows = db.prepare(
    `SELECT s.id AS session_id, s.name AS session_name, s.session_date, s.capacity, s.checkin_enabled,
            c.id AS competition_id, c.name AS competition_name, c.category, c.game_mode,
            u.name AS owner_name
       FROM competition_sessions s
       JOIN competitions c ON c.id = s.competition_id
       LEFT JOIN users u ON u.id = c.user_id
      WHERE s.reg_enabled = 1 AND s.reg_status = 'open' AND c.type = 'season'
      ORDER BY (s.session_date IS NULL), s.session_date ASC, s.id DESC`
  ).all();
  for (const s of rows) {
    s.active_count = countSessionRegistrations(s.session_id, ['registered', 'checked_in', 'confirmed']);
    s.waitlist_count = countSessionRegistrations(s.session_id, ['waitlisted']);
  }
  return rows;
}
// Bir kullanicinin sezon oturumu kayitlari (Turnuvalarim).
function sessionRegistrationsForUser(userId) {
  return db.prepare(
    `SELECT r.*, s.name AS session_name, s.session_date, s.reg_status, s.checkin_enabled,
            s.tournament_id, t.status AS tournament_status,
            c.name AS competition_name, c.category
       FROM session_registrations r
       JOIN competition_sessions s ON s.id = r.session_id
       JOIN competitions c ON c.id = r.competition_id
       LEFT JOIN tournaments t ON t.id = s.tournament_id
      WHERE r.user_id = ?
      ORDER BY r.id DESC`
  ).all(userId);
}
// "Katilimcilari Onayla": kayitli oyunculari sezon havuzuna ekler, her kayda player_id
// baglar, status 'confirmed' yapar. Bracket KURMAZ — onaylanmis player_id listesini doner;
// caller mevcut oturum-kurma akisina (participant_player_ids) verir. Idempotent.
function confirmSessionRegistrations(sessionId, competitionId, ownerUserId, checkinEnabled, joinedSession) {
  const eligible = checkinEnabled ? ['checked_in'] : ['registered', 'checked_in'];
  const ph = eligible.map(() => '?').join(',');
  const regs = db.prepare(
    `SELECT * FROM session_registrations
      WHERE session_id = ? AND player_id IS NULL AND status IN (${ph})
      ORDER BY reg_order ASC, id ASC`
  ).all(sessionId, ...eligible);

  const tx = db.transaction(() => {
    for (const reg of regs) {
      const u = db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(reg.user_id);
      const displayName = (u && (u.name || (u.email || '').split('@')[0])) || ('Oyuncu ' + reg.user_id);
      let player = playerByAccountUser(ownerUserId, reg.user_id);
      if (player && u && u.name && player.name !== displayName) {
        db.prepare('UPDATE players SET name = ? WHERE id = ?').run(displayName, player.id);
      }
      if (!player) {
        const info = db.prepare(
          'INSERT INTO players (user_id, name, nickname, account_user_id) VALUES (?, ?, ?, ?)'
        ).run(ownerUserId, displayName, null, reg.user_id);
        player = db.prepare('SELECT * FROM players WHERE id = ?').get(info.lastInsertRowid);
      }
      addCompetitionPlayer(competitionId, player.id, joinedSession || 1);
      db.prepare("UPDATE session_registrations SET status = 'confirmed', player_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(player.id, reg.id);
    }
  });
  tx();
  const confirmed = db.prepare(
    "SELECT player_id FROM session_registrations WHERE session_id = ? AND status = 'confirmed' AND player_id IS NOT NULL ORDER BY reg_order ASC, id ASC"
  ).all(sessionId).map(r => r.player_id);
  return { player_ids: confirmed, transferred: regs.length };
}

// --- Session Results ---
function recordSessionResult(sessionId, competitionId, playerId, position, points) {
  // INSERT OR REPLACE (UNIQUE on session_id+player_id)
  db.prepare(`
    INSERT INTO session_results (session_id, competition_id, player_id, position, points)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(session_id, player_id) DO UPDATE SET
      position = excluded.position,
      points = excluded.points
  `).run(sessionId, competitionId, playerId, position, points);
}

function resultsForSession(sessionId) {
  return db.prepare(
    'SELECT * FROM session_results WHERE session_id = ? ORDER BY position ASC'
  ).all(sessionId);
}

// Belirli bir oturumun session_results kaydi olup olmadigini hizlica dondurur.
// finalize endpoint'i + sessions listesi flag'i icin.
function sessionHasResults(sessionId) {
  const row = db.prepare(
    'SELECT 1 AS x FROM session_results WHERE session_id = ? LIMIT 1'
  ).get(sessionId);
  return !!row;
}

// Birikimli competition_players istatistik artirimi.
// delta: { total_points, sessions_played, matches_won, matches_lost, legs_won, legs_lost,
//         first_place, second_place, third_place }
// Eksik anahtarlar 0 sayilir. Tek bir UPDATE'le tum alanlari artirir.
function addToCompetitionPlayerStats(competitionId, playerId, delta) {
  const d = delta || {};
  db.prepare(`
    UPDATE competition_players SET
      total_points     = COALESCE(total_points, 0)     + ?,
      sessions_played  = COALESCE(sessions_played, 0)  + ?,
      matches_won      = COALESCE(matches_won, 0)      + ?,
      matches_lost     = COALESCE(matches_lost, 0)     + ?,
      legs_won         = COALESCE(legs_won, 0)         + ?,
      legs_lost        = COALESCE(legs_lost, 0)        + ?,
      first_place      = COALESCE(first_place, 0)      + ?,
      second_place     = COALESCE(second_place, 0)     + ?,
      third_place      = COALESCE(third_place, 0)      + ?
    WHERE competition_id = ? AND player_id = ?
  `).run(
    +d.total_points || 0,
    +d.sessions_played || 0,
    +d.matches_won || 0,
    +d.matches_lost || 0,
    +d.legs_won || 0,
    +d.legs_lost || 0,
    +d.first_place || 0,
    +d.second_place || 0,
    +d.third_place || 0,
    competitionId, playerId
  );
}

// Atis istatistiklerini stats_json icine birikimli yaz.
// shotStats: { total_score, darts_thrown, tons (100+), ton_plus (140+),
//              one_eighty (180), high_outs (yuksek finish sayisi),
//              best_checkout (max), matches_in_avg (avg agirligi icin) }
// stats_json yapisi: {
//   total_score, darts_thrown,                  // 3DA hesabi icin birikimli
//   tons, ton_plus, one_eighty, high_outs,      // sayilar
//   best_checkout, highest_match_3da,           // maks degerler
// }
function addShotStatsToCompetitionPlayer(competitionId, playerId, shotStats) {
  const s = shotStats || {};
  const row = db.prepare(
    'SELECT stats_json FROM competition_players WHERE competition_id = ? AND player_id = ?'
  ).get(competitionId, playerId);
  if (!row) return;
  let cur = {};
  try { cur = row.stats_json ? JSON.parse(row.stats_json) : {}; } catch { cur = {}; }
  cur.total_score   = (+cur.total_score || 0)   + (+s.total_score || 0);
  cur.darts_thrown  = (+cur.darts_thrown || 0)  + (+s.darts_thrown || 0);
  cur.tons          = (+cur.tons || 0)          + (+s.tons || 0);
  cur.ton_plus      = (+cur.ton_plus || 0)      + (+s.ton_plus || 0);
  cur.one_eighty    = (+cur.one_eighty || 0)    + (+s.one_eighty || 0);
  cur.high_outs     = (+cur.high_outs || 0)     + (+s.high_outs || 0);
  cur.best_checkout = Math.max(+cur.best_checkout || 0, +s.best_checkout || 0);
  cur.highest_match_3da = Math.max(+cur.highest_match_3da || 0, +s.match_3da || 0);
  db.prepare(
    'UPDATE competition_players SET stats_json = ? WHERE competition_id = ? AND player_id = ?'
  ).run(JSON.stringify(cur), competitionId, playerId);
}


// Yönetici aracı: iki oyuncu kaydını birleştir (yanlış e-postayla açılmış ikinci hesap vb.).
// fromPid'in tüm izleri (entries, session_results, kayıtlar, sezon klasman satırları) toPid'e
// taşınır; klasman satırları toplanır. accountUserId verilirse toPid o hesaba bağlanır.
// fromPid oyuncu kaydı SİLİNMEZ (sadece boşalır). dryRun=true ise hiçbir şey yazmaz, önizleme döner.
function mergePlayers(fromPid, toPid, accountUserId, dryRun) {
  const from = db.prepare('SELECT * FROM players WHERE id = ?').get(fromPid);
  const to = db.prepare('SELECT * FROM players WHERE id = ?').get(toPid);
  if (!from || !to) throw new Error('Oyuncu bulunamadı');
  if (fromPid === toPid) throw new Error('Aynı oyuncu');
  if (from.user_id !== to.user_id) throw new Error('Oyuncular farklı organizatörlere ait');
  const parse = (j) => { try { return j ? JSON.parse(j) : {}; } catch { return {}; } };
  const plan = { from, to, competitions: [] };
  const run = () => {
    const rows = db.prepare('SELECT * FROM competition_players WHERE player_id = ?').all(fromPid);
    for (const a of rows) {
      const b = db.prepare('SELECT * FROM competition_players WHERE competition_id = ? AND player_id = ?')
        .get(a.competition_id, toPid);
      if (!b) {
        db.prepare('UPDATE competition_players SET player_id = ? WHERE id = ?').run(toPid, a.id);
        plan.competitions.push({ competition_id: a.competition_id, moved: true });
        continue;
      }
      const sa = parse(a.stats_json), sb = parse(b.stats_json), st = {};
      for (const k of ['total_score','darts_thrown','tons','ton_plus','one_eighty','high_outs'])
        st[k] = (+sa[k] || 0) + (+sb[k] || 0);
      st.best_checkout = Math.max(+sa.best_checkout || 0, +sb.best_checkout || 0);
      st.highest_match_3da = Math.max(+sa.highest_match_3da || 0, +sb.highest_match_3da || 0);
      const m = {
        joined_session: Math.min(a.joined_session || 1, b.joined_session || 1),
        total_points: (a.total_points || 0) + (b.total_points || 0),
        sessions_played: (a.sessions_played || 0) + (b.sessions_played || 0),
        matches_won: (a.matches_won || 0) + (b.matches_won || 0),
        matches_lost: (a.matches_lost || 0) + (b.matches_lost || 0),
        legs_won: (a.legs_won || 0) + (b.legs_won || 0),
        legs_lost: (a.legs_lost || 0) + (b.legs_lost || 0),
        first_place: (a.first_place || 0) + (b.first_place || 0),
        second_place: (a.second_place || 0) + (b.second_place || 0),
        third_place: (a.third_place || 0) + (b.third_place || 0),
        stats_json: JSON.stringify(st),
      };
      db.prepare(`UPDATE competition_players SET joined_session=@joined_session, total_points=@total_points,
        sessions_played=@sessions_played, matches_won=@matches_won, matches_lost=@matches_lost,
        legs_won=@legs_won, legs_lost=@legs_lost, first_place=@first_place, second_place=@second_place,
        third_place=@third_place, stats_json=@stats_json WHERE id=@id`).run({ ...m, id: b.id });
      db.prepare('DELETE FROM competition_players WHERE id = ?').run(a.id);
      plan.competitions.push({ competition_id: a.competition_id, merged: m });
    }
    plan.entries = db.prepare('UPDATE entries SET player1_id = ? WHERE player1_id = ?').run(toPid, fromPid).changes
      + db.prepare('UPDATE entries SET player2_id = ? WHERE player2_id = ?').run(toPid, fromPid).changes;
    plan.session_results = db.prepare('UPDATE session_results SET player_id = ? WHERE player_id = ?').run(toPid, fromPid).changes;
    plan.registrations = db.prepare('UPDATE registrations SET player_id = ? WHERE player_id = ?').run(toPid, fromPid).changes;
    plan.session_registrations = db.prepare('UPDATE session_registrations SET player_id = ? WHERE player_id = ?').run(toPid, fromPid).changes;
    if (accountUserId) {
      const oldAcc = to.account_user_id;
      db.prepare('UPDATE players SET account_user_id = ? WHERE id = ?').run(accountUserId, toPid);
      db.prepare('UPDATE players SET account_user_id = NULL WHERE id = ?').run(fromPid);
      if (oldAcc && oldAcc !== accountUserId) {
        // Eski (yanlış) hesabın sezon kayıtlarını doğru hesaba geçir (çakışma yoksa)
        plan.session_registrations_user = db.prepare(`UPDATE session_registrations SET user_id = ?
          WHERE user_id = ? AND session_id NOT IN (SELECT session_id FROM session_registrations WHERE user_id = ?)`)
          .run(accountUserId, oldAcc, accountUserId).changes;
        plan.registrations_user = db.prepare(`UPDATE registrations SET user_id = ?
          WHERE user_id = ? AND tournament_id NOT IN (SELECT tournament_id FROM registrations WHERE user_id = ?)`)
          .run(accountUserId, oldAcc, accountUserId).changes;
      }
      const u = db.prepare('SELECT name FROM users WHERE id = ?').get(accountUserId);
      if (u && u.name) db.prepare('UPDATE players SET name = ? WHERE id = ?').run(u.name, toPid);
    }
    if (dryRun) throw new Error('__DRY_RUN__');
  };
  try { db.transaction(run)(); }
  catch (e) { if (e.message !== '__DRY_RUN__') throw e; plan.dry_run = true; }
  return plan;
}

// --- User token fonksiyonları ---
function setVerifyToken(userId, token) {
  db.prepare('UPDATE users SET verify_token = ? WHERE id = ?').run(token, userId);
}
function verifyEmailToken(token) {
  const user = db.prepare('SELECT * FROM users WHERE verify_token = ?').get(token);
  if (!user) return null;
  db.prepare('UPDATE users SET email_verified = 1, verify_token = NULL WHERE id = ?').run(user.id);
  return user;
}
function setResetToken(userId, token, expires) {
  db.prepare('UPDATE users SET reset_token = ?, reset_token_expires = ? WHERE id = ?').run(token, expires, userId);
}
function getUserByResetToken(token) {
  return db.prepare('SELECT * FROM users WHERE reset_token = ? AND reset_token_expires > ?').get(token, Date.now());
}
function clearResetToken(userId) {
  db.prepare('UPDATE users SET reset_token = NULL, reset_token_expires = NULL WHERE id = ?').run(userId);
}
function updatePassword(userId, passwordHash) {
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId);
}
function deleteUser(userId) {
  db.prepare('DELETE FROM users WHERE id = ?').run(userId);
}

function avg3ByEntry(tournamentId) {
  // Bir turnuvadaki her entry'nin biten maçlardaki toplam skor/ok -> 3-ok ortalaması.
  const rows = db.prepare(`
    SELECT ms.player_slot AS slot, ms.total_score AS score, ms.darts_thrown AS darts,
           mt.entry1_id AS e1, mt.entry2_id AS e2
    FROM match_stats ms JOIN matches mt ON mt.id = ms.match_id
    WHERE mt.tournament_id = ? AND mt.status = 'finished'
  `).all(tournamentId);
  const agg = {};
  for (const r of rows) {
    const eid = r.slot === 1 ? r.e1 : r.e2;
    if (!eid) continue;
    if (!agg[eid]) agg[eid] = { score: 0, darts: 0 };
    agg[eid].score += r.score || 0;
    agg[eid].darts += r.darts || 0;
  }
  const out = {};
  for (const [eid, v] of Object.entries(agg)) {
    out[eid] = v.darts > 0 ? +((v.score / v.darts) * 3).toFixed(2) : 0;
  }
  return out;
}


// ---- Turnuva arşivi (Ara 2026) ----
// Verilen turnuvalar için ucuz parmak izi + son maç bitiş zamanı.
function tournamentFingerprints(ids) {
  const out = new Map();
  if (!ids || !ids.length) return out;
  const ph = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT t.id,
      (SELECT MAX(m.finished_at) FROM matches m WHERE m.tournament_id = t.id) AS last_finished,
      (SELECT COUNT(*) || ':' || IFNULL(MAX(m.finished_at),'') || ':' || IFNULL(SUM(m.winner_entry_id),0) || ':' || IFNULL(SUM(m.p1_legs),0) || ':' || IFNULL(SUM(m.p2_legs),0)
         FROM matches m WHERE m.tournament_id = t.id)
      || '#' ||
      (SELECT IFNULL(group_concat(IFNULL(p.nickname,'') || '/' || p.name, '|'), '')
         FROM entries e JOIN players p ON p.id = e.player1_id OR p.id = e.player2_id
        WHERE e.tournament_id = t.id) AS fp
    FROM tournaments t WHERE t.id IN (${ph})`).all(...ids);
  for (const r of rows) out.set(r.id, { fp: r.fp, lastFinished: r.last_finished });
  return out;
}
function archiveMeta(tid) {
  return db.prepare('SELECT fingerprint, summary_json FROM tournament_archives WHERE tournament_id = ?').get(tid);
}
function archivePayload(tid) {
  return db.prepare('SELECT fingerprint, payload_json FROM tournament_archives WHERE tournament_id = ?').get(tid);
}
function saveArchive(tid, fingerprint, summaryJson, payloadJson) {
  db.prepare(`INSERT INTO tournament_archives (tournament_id, fingerprint, summary_json, payload_json, created_at)
              VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(tournament_id) DO UPDATE SET fingerprint=excluded.fingerprint,
                summary_json=excluded.summary_json, payload_json=excluded.payload_json, created_at=CURRENT_TIMESTAMP`)
    .run(tid, fingerprint, summaryJson, payloadJson);
}
function deleteArchive(tid) {
  db.prepare('DELETE FROM tournament_archives WHERE tournament_id = ?').run(tid);
}

module.exports = {
  tournamentFingerprints, archiveMeta, archivePayload, saveArchive, deleteArchive,
  db, init,
  setTournamentConfigKey, tournamentDispatchHold, reopenFinishedMatch, setPendingRoundLegs, renamePlayer,
  createUser, userByEmail, userById, allUsers,
  setUserRole, setOrganizerStatus, usersByOrganizerStatus, usersByRole, countAdmins,
  setVerifyToken, verifyEmailToken,
  setResetToken, getUserByResetToken, clearResetToken,
  updatePassword, deleteUser,
  createPlayer, allPlayers, playerById, deletePlayer, playerActiveTournament,
  createBoard, allBoards, boardById, deleteBoard, setBoardMatch, setBoardLastWinner, clearUserBoards, clearTournamentBoards, setBoardTournament,
  adminAllTournaments,
  eventSettings, upsertEventSettings,
  registrationsForTournament, registrationByUser, countRegistrations,
  createRegistration, withdrawRegistration, registrationsForUser, upcomingTournaments,
  registrationById, setRegistrationStatus, playerByAccountUser, confirmRegistrations, setUserName, syncAccountPlayerNames,
  playerCareerProfile, removeEntry,
  createTournament, allTournaments, publicRunningTournaments, publicTournamentsFallback, setTournamentHiddenFromPublic, tournamentById, updateTournamentStatus, updateTournament, deleteTournament,
  addEntry, entriesForTournament, entryById, updateEntrySlots,
  createStage, stagesForTournament, stageById, updateStageStatus, setStageConfig, reopenWalkoverMatch,
  createMatch, matchById, matchesForTournament, matchesForStage,
  activeMatches, pendingReadyMatches, updateMatch, setMatchEntry, deleteMatch, walkoverMatch,
  addThrow, throwsForMatch, lastThrow, deleteThrow,
  getStats, updateStats, statsForMatch, avg3ByEntry, recomputeBestCheckout, applyThrowIdempotent, tournamentPlayerReport,
  resetAll,
  createTeamEvent, allTeamEvents, teamEventById, updateTeamEvent, deleteTeamEvent,
  createTeamPhase, phasesForEvent, teamPhaseById, updateTeamPhase,
  createTeamPhaseMatch, matchesForPhase, teamPhaseMatchById, updateTeamPhaseMatch,
  deleteTeamPhaseMatch, recalcTeamScores,
  getOrCreateTeamPool, getOrCreatePlayerByName, teamPhaseMatchByMatchId,
  // Lig & Sezon
  createCompetition, allCompetitions, competitionById, updateCompetition, deleteCompetition,
  setCompetitionPublicToken, clearCompetitionPublicToken, competitionByPublicToken,
  tournamentShareToken, setTournamentPublicToken, clearTournamentPublicToken, tournamentByPublicToken,
  addCompetitionPlayer, competitionPlayers, removeCompetitionPlayer,
  createSession, sessionsForCompetition, sessionById, updateSession, deleteSession,
  sessionRegistrations, sessionRegistrationByUser, countSessionRegistrations,
  createSessionRegistration, withdrawSessionRegistration, sessionRegistrationById,
  setSessionRegistrationStatus, openSessionRegistrations, sessionRegistrationsForUser,
  confirmSessionRegistrations,
  recordSessionResult, resultsForSession, sessionHasResults,
  addToCompetitionPlayerStats, addShotStatsToCompetitionPlayer,
  generateLeaguePlan, leagueSchedule, linkRoundToSession,
  recordLeagueRoundResults, leagueRoundResultsRecorded, backfillShotStatsForCompetition,
  mergePlayers,
};
