// İzleyici — tek sayfa, çok bölümlü canlı görünüm
const socket = io();
let state = { players: [], boards: [], tournaments: [], activeMatches: [] };
let matchFilter = 'all';
let watchedMatchId = null; // Aynalanan maç ID'si
let watchFlashKeys = new Set(); // Flash animasyonu için kalan skor key'leri
let watchPrevScores = {}; // Önceki kalan skorlar (flash tetiklemek için)
let watchLastThrows = {}; // Son atılan skor { fk: score }

// ── Turnuva seçim filtresi ───────────────────────────────────────
// null  → tüm turnuvalar görünür (varsayılan)
// <id>  → sadece o turnuva görünür
// Token tabanlı paylaşım: ?t=<token> (sayısal değil) → public uçtan turnuva id'sine
// çözülür. Çözülen turnuva nesnesi (bitmiş turnuvalar socket'te olmadığı için) state'e
// kalıcı enjekte edilir.
let shareToken = null;        // URL'deki token string'i (varsa)
let tokenTournament = null;   // public uçtan gelen turnuva nesnesi (state'e merge'lenir)

let selectedTourId = readInitialTourSelection();

function readInitialTourSelection() {
  // 1) URL ?t= önceliklidir (paylaşılabilir link). Sayısal → id, değilse → token.
  try {
    const sp = new URLSearchParams(window.location.search);
    const v = sp.get('t');
    if (v != null && v !== '') {
      const n = +v;
      if (!isNaN(n) && /^\d+$/.test(v.trim())) return n;
      // Sayısal değil → gizli paylaşım token'i; id sonradan async çözülür
      shareToken = v.trim();
      return null;
    }
  } catch (_e) {}
  // 2) Sonra localStorage
  try {
    const v = localStorage.getItem('viewer.selectedTourId');
    if (v != null && v !== '' && v !== 'null') {
      const n = +v;
      if (!isNaN(n)) return n;
    }
  } catch (_e) {}
  return null;
}

function persistTourSelection() {
  // Token linkiyle gelindiyse URL'deki token'i koru (id ile ezme) — paylaşım linki bozulmasın
  if (shareToken) return;
  // URL ve localStorage'ı senkron tut
  try {
    const url = new URL(window.location.href);
    if (selectedTourId == null) url.searchParams.delete('t');
    else url.searchParams.set('t', String(selectedTourId));
    window.history.replaceState({}, '', url.toString());
  } catch (_e) {}
  try {
    if (selectedTourId == null) localStorage.removeItem('viewer.selectedTourId');
    else localStorage.setItem('viewer.selectedTourId', String(selectedTourId));
  } catch (_e) {}
}

// Dropdown change handler (HTML'den çağrılıyor)
function onTourChange(val) {
  selectedTourId = (val === '' || val == null) ? null : +val;
  persistTourSelection();
  render();
  resolveNumericTourFallback(true);
}
window.onTourChange = onTourChange;
// Geçmiş listesinden eski turnuvayı aç: seç + yukarı kaydır.
window.selectTournamentFromPast = function (id) {
  onTourChange(String(id));
  try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (_e) {}
};

// İzleyici linkini panoya kopyala. Bir turnuva seçiliyse o turnuvanın
// doğrudan linki (?t=ID), değilse genel izleyici sayfası kopyalanır.
function shareViewerLink() {
  const base = window.location.origin + window.location.pathname;
  let url;
  if (shareToken) url = `${base}?t=${shareToken}`;
  else url = selectedTourId == null ? base : `${base}?t=${selectedTourId}`;
  const btn = document.getElementById('share-btn');
  const done = (ok) => {
    if (!btn) return;
    const orig = btn.innerHTML;
    btn.innerHTML = ok ? '✓ Kopyalandı' : '⚠ Kopyalanamadı';
    setTimeout(() => { btn.innerHTML = orig; }, 1600);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(() => done(true)).catch(() => fallbackCopy(url, done));
  } else {
    fallbackCopy(url, done);
  }
}
window.shareViewerLink = shareViewerLink;

// HTTPS olmayan/clipboard API'siz ortamlar için yedek kopyalama
function fallbackCopy(text, done) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    done(ok);
  } catch (_e) {
    done(false);
    window.prompt('Linki kopyalayın:', text);
  }
}

// Görünür turnuvaları döndüren ortak helper.
// base verilmezse state.tournaments kullanılır.
function getVisibleTournaments(base) {
  // Hafif (eski, bitmiş, açılmamış) turnuvalar canlı listelere girmez — Ara 2026.
  const list = (base || state.tournaments || []).filter(t => !t.light);
  if (selectedTourId == null) return list;
  return list.filter(t => t.id === selectedTourId);
}

// Maçları seçili turnuvaya göre filtrele.
// match.tournament_id mevcutsa onu, yoksa state.tournaments arasından
// matches içinde olan ilk turnuvayı kullanır (fallback).
function filterMatchesByTour(matches) {
  if (selectedTourId == null) return matches || [];
  return (matches || []).filter(m => {
    if (m.tournament_id != null) return m.tournament_id === selectedTourId;
    // tournament_id alanı yoksa — hangi turnuvaya ait olduğunu state üzerinden bul
    for (const t of state.tournaments || []) {
      if ((t.matches || []).some(tm => tm.id === m.id)) {
        return t.id === selectedTourId;
      }
    }
    return false;
  });
}

// Dropdown'u doldur. Her render'da çağrılır — opsiyonların güncel kalması için.
function renderTourSelector() {
  const sel = document.getElementById('tour-select');
  if (!sel) return;
  // Draft (taslak) turnuvaları seçeneklerden hariç tut
  const tourns = (state.tournaments || []).filter(t => t.status !== 'draft');
  const order = (s) => { const v = { live: 0, running: 0, ready: 1, finished: 2 }[s]; return v == null ? 3 : v; };
  tourns.sort((a, b) => order(a.status) - order(b.status) || (b.id - a.id));
  const opts = [`<option value="">Hepsi (${tourns.length})</option>`]
    .concat(tourns.map(t => {
      const dot = t.status === 'finished' ? '✅' : '🔴';
      return `<option value="${t.id}"${selectedTourId === t.id ? ' selected' : ''}>${dot} ${escapeHtml(t.name)}</option>`;
    }));
  sel.innerHTML = opts.join('');
  // Seçili turnuva artık mevcut değilse (silinmiş) Hepsi'ye düş
  // (Başka organizatörün turnuvası public uçtan yüklenirken sıfırlama — yalnız gerçekten yoksa)
  if (selectedTourId != null && !tourns.some(t => t.id === selectedTourId) && _pubMissing === selectedTourId) {
    selectedTourId = null;
    persistTourSelection();
  }
}

// HTML escape — selector için
function escapeHtml(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function parseCfg(json) {
  try { return json ? JSON.parse(json) : {}; } catch (_e) { return {}; }
}

// Hafif gelen eski turnuvaların açılmış tam verisi (Ara 2026).
const fullCache = {};
const _fullLoading = {};
function mergeFull(s) {
  if (s && Array.isArray(s.tournaments)) {
    s.tournaments = s.tournaments.map(t => (t.light && fullCache[t.id]) ? { ...t, ...fullCache[t.id], light: false } : t);
  }
  return s;
}
// Seçili turnuva hafifse tam verisini çek (önce sahibin ucu, olmazsa public uç).
function ensureSelectedFull() {
  if (selectedTourId == null) return;
  const t = (state.tournaments || []).find(x => x.id === selectedTourId);
  if (!t || !t.light || fullCache[t.id] || _fullLoading[t.id]) return;
  _fullLoading[t.id] = true;
  const id = t.id;
  fetch('/api/tournaments/' + id + '/full')
    .then(r => r.ok ? r.json() : fetch('/api/public/tournament-by-id/' + id).then(r2 => r2.ok ? r2.json() : null))
    .then(data => {
      const ft = data && data.tournament;
      if (!ft) return;
      fullCache[id] = { stages: ft.stages, matches: ft.matches, entries: ft.entries, report: ft.report, avg3ByEntry: ft.avg3ByEntry };
      mergeFull(state);
      render();
    })
    .catch(() => {})
    .finally(() => { delete _fullLoading[id]; });
}

socket.on('state', (s) => {
  state = mergeFull(s);
  mergeTokenTournament();
  render();
  // Sayısal id linki state'te yoksa (başka kullanıcının turnuvası) public uçtan çek
  resolveNumericTourFallback();
});

// Token'la çözülen turnuvayı state'e ekle (socket'te yoksa — örn. bitmiş turnuva).
// Socket'te varsa (canlı/running) socket'in güncel hali kalır.
function mergeTokenTournament() {
  if (!tokenTournament) return;
  state.tournaments = state.tournaments || [];
  if (!state.tournaments.some(t => t.id === tokenTournament.id)) {
    state.tournaments.push(tokenTournament);
  }
}

// Sayfa açılışında token varsa public uçtan turnuvayı çöz.
function resolveShareToken() {
  if (!shareToken) return Promise.resolve();
  return fetch('/api/public/tournament/' + encodeURIComponent(shareToken))
    .then(r => r.ok ? r.json() : null)
    .then(data => {
      if (!data || data.id == null) return;
      tokenTournament = data.tournament;
      selectedTourId = data.id;
      mergeTokenTournament();
      render();
    })
    .catch(() => {});
}
resolveShareToken();

// Sayısal ?t=<id> paylaşım linki: turnuva, giriş yapmış (farklı) kullanıcının
// socket snapshot'ında kendi user_id'sine kilitli olduğu için gelmeyebilir.
// Bu durumda girişten bağımsız public uçtan çekip state'e merge et.
// Başka organizatörün turnuvası socket'ten gelmez → public uçtan çekilir ve
// canlı kalsın diye düzenli tazelenir (bitmiş turnuvada tazeleme durur).
let _pubFetching = false, _pubLastFetch = 0, _pubMissing = null;
function resolveNumericTourFallback(force) {
  if (shareToken) return;
  if (selectedTourId == null) return;
  const inSocket = (state.tournaments || []).some(t => t.id === selectedTourId && t !== tokenTournament);
  if (inSocket) return;
  if (tokenTournament && tokenTournament.id === selectedTourId && tokenTournament.status === 'finished') return;
  if (_pubFetching) return;
  if (!force && Date.now() - _pubLastFetch < 2500) return;
  _pubFetching = true; _pubLastFetch = Date.now();
  fetch('/api/public/tournament-by-id/' + encodeURIComponent(selectedTourId))
    .then(r => { if (!r.ok && r.status === 404) _pubMissing = selectedTourId; return r.ok ? r.json() : null; })
    .then(data => {
      if (!data || data.id == null) { if (_pubMissing === selectedTourId) render(); return; }
      // eski kopyayı state'ten çıkar, tazesini koy
      if (tokenTournament) state.tournaments = (state.tournaments || []).filter(t => t !== tokenTournament);
      tokenTournament = data.tournament;
      mergeTokenTournament();
      render();
    })
    .catch(() => {})
    .finally(() => { _pubFetching = false; });
}
setInterval(() => { if (document.visibilityState === 'visible') resolveNumericTourFallback(); }, 4000);

// Aynalanan maç güncellenince modalı yenile
socket.on('match:update', (data) => {
  if (watchedMatchId && data.matchId === watchedMatchId) {
    refreshWatchModal(data.matchId);
  }
});

function render() {
  ensureSelectedFull();
  renderTourSelector();
  renderLive();
  renderStandings();
  renderBracket();
  renderMatches();
  renderRecent();
  renderPast();
}

// ========== Klasman hesaplaması ==========
// matches_won → (legs_won - legs_lost) → 3-ok ortalaması sırasıyla
function buildStandings(t) {
  const reportByEntry = {};
  for (const r of (t.report || [])) reportByEntry[r.entry_id] = r;

  // Maçlardan W-L ve leg farkı topla (canlı/bitmiş için)
  const stats = {};
  for (const e of t.entries) {
    stats[e.id] = {
      entry: e,
      matches_played: 0, matches_won: 0,
      legs_for: 0, legs_against: 0,
      sets_for: 0, sets_against: 0,
    };
  }
  for (const m of t.matches) {
    if (m.status !== 'finished') continue;
    if (!m.entry1_id || !m.entry2_id) continue;
    const a = stats[m.entry1_id], b = stats[m.entry2_id];
    if (a) {
      a.matches_played++;
      a.legs_for += m.p1_legs || 0; a.legs_against += m.p2_legs || 0;
      a.sets_for += m.p1_sets || 0; a.sets_against += m.p2_sets || 0;
      if (m.winner_entry_id === m.entry1_id) a.matches_won++;
    }
    if (b) {
      b.matches_played++;
      b.legs_for += m.p2_legs || 0; b.legs_against += m.p1_legs || 0;
      b.sets_for += m.p2_sets || 0; b.sets_against += m.p1_sets || 0;
      if (m.winner_entry_id === m.entry2_id) b.matches_won++;
    }
  }

  const rows = Object.values(stats).map(s => {
    const r = reportByEntry[s.entry.id] || {};
    return {
      ...s,
      leg_diff: s.legs_for - s.legs_against,
      average_3dart: r.average_3dart || 0,
      darts_per_leg: r.darts_per_leg || 0,
      tons: r.tons || 0,
      ton_plus: r.ton_plus || 0,
      one_eighty: r.one_eighty || 0,
      best_checkout: r.best_checkout || 0,
    };
  });

  rows.sort((a, b) =>
    b.matches_won - a.matches_won ||
    b.leg_diff - a.leg_diff ||
    b.average_3dart - a.average_3dart);

  return rows;
}

// ========== Grup sıralaması hesaplaması (RR grup aşaması) ==========
function buildGroupStandings(t, stageMatches) {
  const groupIndices = [...new Set(stageMatches.map(m => m.group_index).filter(g => g != null))].sort((a, b) => a - b);
  const result = {};
  for (const gi of groupIndices) {
    const groupMatches = stageMatches.filter(m => m.group_index === gi);
    const entryIds = new Set();
    for (const m of groupMatches) {
      if (m.entry1_id) entryIds.add(m.entry1_id);
      if (m.entry2_id) entryIds.add(m.entry2_id);
    }
    const stats = {};
    for (const eid of entryIds) {
      const entry = t.entries.find(e => e.id === eid) || null;
      stats[eid] = { entry, matches_played: 0, matches_won: 0, legs_for: 0, legs_against: 0 };
    }
    for (const m of groupMatches) {
      if (m.status !== 'finished' || !m.entry1_id || !m.entry2_id) continue;
      const a = stats[m.entry1_id], b = stats[m.entry2_id];
      if (a) {
        a.matches_played++;
        a.legs_for += m.p1_legs || 0; a.legs_against += m.p2_legs || 0;
        if (m.winner_entry_id === m.entry1_id) a.matches_won++;
      }
      if (b) {
        b.matches_played++;
        b.legs_for += m.p2_legs || 0; b.legs_against += m.p1_legs || 0;
        if (m.winner_entry_id === m.entry2_id) b.matches_won++;
      }
    }
    const avg3Map = t.avg3ByEntry || {};
    const rows = Object.values(stats).map(s => ({
      ...s,
      leg_diff: s.legs_for - s.legs_against,
      average_3dart: +avg3Map[s.entry && s.entry.id] || 0,
    }));
    // Eşitlik: kazanılan maç → alınan leg (legs_for) → 3-ok ort. → head-to-head
    rows.sort((a, b) =>
      b.matches_won - a.matches_won ||
      b.legs_for - a.legs_for ||
      b.average_3dart - a.average_3dart);
    result[gi] = applyHeadToHeadV(rows, groupMatches);
  }
  return result;
}

// (kazanılan maç + alınan leg + avg3) eşit blokları head-to-head ile sırala
function applyHeadToHeadV(sorted, matches) {
  const sameKey = (a, b) =>
    a.matches_won === b.matches_won && a.legs_for === b.legs_for && a.average_3dart === b.average_3dart;
  let i = 0;
  while (i < sorted.length) {
    let j = i + 1;
    while (j < sorted.length && sameKey(sorted[i], sorted[j])) j++;
    if (j - i > 1) {
      const tied = sorted.slice(i, j);
      const ids = new Set(tied.map(r => r.entry && r.entry.id).filter(x => x != null));
      const h = {};
      tied.forEach(r => { if (r.entry) h[r.entry.id] = { w: 0, lf: 0, la: 0 }; });
      for (const m of matches) {
        if (m.status !== 'finished') continue;
        if (!ids.has(m.entry1_id) || !ids.has(m.entry2_id)) continue;
        h[m.entry1_id].lf += m.p1_legs || 0; h[m.entry1_id].la += m.p2_legs || 0;
        h[m.entry2_id].lf += m.p2_legs || 0; h[m.entry2_id].la += m.p1_legs || 0;
        if (m.winner_entry_id === m.entry1_id) h[m.entry1_id].w++;
        else if (m.winner_entry_id === m.entry2_id) h[m.entry2_id].w++;
      }
      tied.sort((a, b) => {
        const A = h[a.entry && a.entry.id] || { w: 0, lf: 0, la: 0 };
        const B = h[b.entry && b.entry.id] || { w: 0, lf: 0, la: 0 };
        return B.w - A.w || (B.lf - B.la) - (A.lf - A.la) || B.lf - A.lf;
      });
      for (let k = 0; k < tied.length; k++) sorted[i + k] = tied[k];
    }
    i = j;
  }
  return sorted;
}

// ========== Render: Canlı ==========
function renderLive() {
  const host = document.getElementById('live-host');
  const active = filterMatchesByTour(state.activeMatches || []);
  if (!active.length) {
    const msg = selectedTourId != null
      ? 'Bu turnuvada şu an canlı maç yok'
      : 'Şu an canlı maç yok';
    host.innerHTML = `<div class="card empty">${msg}</div>`;
    return;
  }
  host.innerHTML = `
    <div class="grid cols-2">
      ${active.map(m => {
        const board = state.boards.find(b => b.current_match_id === m.id);
        const setLeg = m.p1_sets > 0 || m.p2_sets > 0
          ? `${m.p1_sets}-${m.p2_sets} (${m.p1_legs}-${m.p2_legs})`
          : `${m.p1_legs}-${m.p2_legs}`;
        const scorerName = m.scorer ? entryLabel(m.scorer) : '—';
        // Maç başladıysa (live) canlı istatistik satırı — 3DA, atılan ok, 180, en iyi checkout
        const st1 = (m.stats || []).find(s => s.player_slot === 1) || {};
        const st2 = (m.stats || []).find(s => s.player_slot === 2) || {};
        const statsLine = m.status === 'live'
          ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:0.5rem;margin-top:0.5rem;padding-top:0.5rem;border-top:1px solid var(--border);">
               ${liveStatCell(st1, m.current_turn === 1)}
               ${liveStatCell(st2, m.current_turn === 2)}
             </div>`
          : '';
        const statusChip = m.status === 'ready'
          ? '<span class="chip" style="background: var(--warn, #f59e0b); color:#000;">BEKLİYOR</span>'
          : '<span class="chip live">CANLI</span>';
        return `
          <div class="card" style="padding: 1rem; cursor: pointer;" onclick="openWatchModal(${m.id})" title="Tıkla — canlı skor izle">
            <div style="color: var(--text-dim); font-size: 0.8rem; margin-bottom: 0.5rem; display: flex; justify-content: space-between;">
              <span>${board ? board.name : 'Board yok'} · ${m.round_label || (m.bracket === 'final' ? 'Grand Final' : m.bracket === 'losers' ? `LB R${m.round}` : m.bracket === 'winners' ? `WB R${m.round}` : m.round ? `R${m.round}` : '')} · Leg ${m.current_leg}</span>
              <span>${statusChip}</span>
            </div>
            <div style="display: flex; justify-content: space-between; align-items: center;">
              <div>
                <div style="font-weight: 600; ${m.current_turn === 1 && m.status === 'live' ? 'color: var(--accent);' : ''}">${entryLabel(m.entry1)}</div>
                <div style="font-weight: 600; ${m.current_turn === 2 && m.status === 'live' ? 'color: var(--accent);' : ''}">${entryLabel(m.entry2)}</div>
              </div>
              <div style="text-align: right;">
                <div style="font-variant-numeric: tabular-nums; font-size: 1.2rem; font-weight: 700;">${m.p1_leg_score != null ? m.p1_leg_score : '-'}</div>
                <div style="font-variant-numeric: tabular-nums; font-size: 1.2rem; font-weight: 700;">${m.p2_leg_score != null ? m.p2_leg_score : '-'}</div>
              </div>
              <div style="text-align: right; min-width: 80px;">
                <div style="color: var(--text-dim); font-size: 0.75rem;">Set-Leg</div>
                <div style="font-weight: 600;">${setLeg}</div>
              </div>
            </div>
            ${statsLine}
            <div style="margin-top: 0.5rem; padding-top: 0.5rem; border-top: 1px solid var(--border); color: var(--text-dim); font-size: 0.82rem;">
              ✍️ Yazıcı-Hakem: <strong style="color: var(--text);">${scorerName}</strong>
            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

// Canlı maç kartı için tek oyuncunun istatistik hücresi.
// 3DA (3-ok ortalaması), atılan ok sayısı (3, 6, 9... = kaçıncı visit),
// 180 sayısı ve en iyi checkout. Sıradaki oyuncu vurgulanır.
function liveStatCell(st, active) {
  const darts = st.darts_thrown || 0;
  const avg3 = darts ? ((st.total_score / darts) * 3).toFixed(1) : '—';
  return `
    <div style="font-size:0.72rem;color:var(--text-dim);line-height:1.5;${active ? 'color:var(--accent);' : ''}">
      <span title="3-ok ortalaması">Ort <strong style="color:var(--text);">${avg3}</strong></span> ·
      <span title="Atılan ok sayısı">${darts} ok</span><br>
      <span title="180 sayısı">180: <strong style="color:var(--text);">${st.one_eighty || 0}</strong></span> ·
      <span title="En iyi checkout">CO: <strong style="color:var(--text);">${st.best_checkout || '—'}</strong></span>
    </div>
  `;
}

// ========== Render: Klasman ==========
// Lig/sezon oturumu ise sezonun GENEL klasmanına bağlantı (Ekim 2026)
const _compInfo = {};
function renderCompLink(tourns) {
  const host = document.getElementById('comp-link-host');
  if (!host) return;
  const seen = new Set(); const parts = [];
  for (const t of tourns) {
    const ci = _compInfo[t.id];
    if (ci === undefined) {
      _compInfo[t.id] = null;
      fetch('/api/public/tournament-competition/' + t.id).then(r => r.json())
        .then(d => { _compInfo[t.id] = (d && d.competition) || false; renderCompLink(tourns); }).catch(() => {});
      continue;
    }
    if (!ci || seen.has(ci.id)) continue;
    seen.add(ci.id);
    parts.push(`<a href="${ci.url}" style="display:flex;align-items:center;gap:0.6rem;padding:0.7rem 0.9rem;margin-bottom:0.7rem;border-radius:10px;border:1px solid var(--accent-2);background:rgba(0,212,255,0.07);color:var(--text);text-decoration:none">
      <span style="font-size:1.2rem">🏅</span>
      <span style="flex:1">Bu ${ci.type === 'league' ? 'round' : 'oturum'} <b>${escapeHtml(ci.name)}</b> ${ci.type === 'league' ? 'liginin' : 'sezonunun'} parçası. Aşağıdaki tablo yalnız bu ${ci.type === 'league' ? 'round' : 'oturum'}un klasmanı.</span>
      <b style="color:var(--accent-2);white-space:nowrap">${ci.type === 'league' ? 'Lig' : 'Sezon'} Genel Klasmanı →</b></a>`);
  }
  host.innerHTML = parts.join('');
}

function renderStandings() {
  const host = document.getElementById('standings-host');
  const tourns = getVisibleTournaments(state.tournaments.filter(t => t.status !== 'draft'));
  try { renderCompLink(tourns); } catch (_) {}
  if (!tourns.length) {
    const msg = selectedTourId != null
      ? 'Seçili turnuva henüz başlamadı'
      : 'Henüz başlamış turnuva yok';
    host.innerHTML = `<div class="card empty">${msg}</div>`;
    return;
  }
  host.innerHTML = tourns.map(t => {
    const statusChip = `<span class="chip ${t.status === 'finished' ? 'success' : 'live'}">${t.status === 'finished' ? 'TAMAM' : 'DEVAM'}</span>`;
    // RR grup aşaması var mı kontrol et
    const rrStage = t.stages.find(s => s.format === 'round_robin');
    if (rrStage) {
      const cfg = parseCfg(rrStage.config_json);
      const rrMatches = t.matches.filter(m => m.stage_id === rrStage.id);
      // Grup var mı? Hem group_size (otomatik bölme) hem de açık gruplar
      // (config.groups / maçlardaki group_index) için grup klasmanı göster.
      const hasGroups = (cfg.group_size && cfg.group_size > 0) ||
        rrMatches.some(m => m.group_index != null);
      if (hasGroups) {
        // Grup sıralamaları
        const groupStandings = buildGroupStandings(t, rrMatches);
        const groupIndices = Object.keys(groupStandings).map(Number).sort((a, b) => a - b);
        return `
          <div class="card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.85rem;">
              <h4 style="margin:0;">${t.name}</h4>${statusChip}
            </div>
            ${groupIndices.map(gi => {
              const rows = groupStandings[gi];
              const gLabel = String.fromCharCode(65 + gi) + ' Grubu';
              return `
                <div style="margin-bottom:1.2rem;">
                  <div style="font-size:0.72rem;font-weight:600;color:var(--text-dim);text-transform:uppercase;letter-spacing:0.07em;margin-bottom:0.45rem;padding-bottom:0.3rem;border-bottom:1px solid var(--border);">${gLabel}</div>
                  <table class="standings-table">
                    <thead>
                      <tr>
                        <th>#</th><th>Oyuncu</th>
                        <th class="num">O</th><th class="num">G</th><th class="num">M</th>
                        <th class="num">Leg</th><th class="num">±</th><th class="num" title="3-ok ortalaması">3DA</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${rows.length === 0
                        ? '<tr><td colspan="8" class="empty">Henüz veri yok</td></tr>'
                        : rows.map((r, i) => {
                            const rank = i + 1;
                            const pillCls = rank === 1 ? 'gold' : rank === 2 ? 'silver' : rank === 3 ? 'bronze' : '';
                            return `
                              <tr class="rank-${rank}">
                                <td><span class="rank-pill ${pillCls}">${rank}</span></td>
                                <td><strong>${entryLabel(r.entry)}</strong></td>
                                <td class="num">${r.matches_played}</td>
                                <td class="num">${r.matches_won}</td>
                                <td class="num">${r.matches_played - r.matches_won}</td>
                                <td class="num">${r.legs_for}-${r.legs_against}</td>
                                <td class="num">${r.leg_diff > 0 ? '+' : ''}${r.leg_diff}</td>
                                <td class="num">${r.average_3dart ? r.average_3dart.toFixed(2) : '—'}</td>
                              </tr>
                            `;
                          }).join('')}
                    </tbody>
                  </table>
                </div>
              `;
            }).join('')}
          </div>
        `;
      }
    }
    // Elim veya tek-grup RR — orijinal geniş tablo
    const rows = buildStandings(t);
    return `
      <div class="card">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom: 0.85rem;">
          <h4 style="margin: 0;">${t.name}</h4>${statusChip}
        </div>
        <table class="standings-table">
          <thead>
            <tr>
              <th>#</th><th>Oyuncu</th>
              <th class="num">O</th><th class="num">G</th><th class="num">M</th>
              <th class="num">Leg</th><th class="num">±</th>
              <th class="num">3-Ok Ort.</th>
              <th class="num">100+</th><th class="num">140+</th><th class="num">180</th>
              <th class="num">En Yük. Çıkış</th>
            </tr>
          </thead>
          <tbody>
            ${rows.length === 0
              ? '<tr><td colspan="12" class="empty">Henüz veri yok</td></tr>'
              : rows.map((r, i) => {
                  const rank = i + 1;
                  const pillCls = rank === 1 ? 'gold' : rank === 2 ? 'silver' : rank === 3 ? 'bronze' : '';
                  return `
                    <tr class="rank-${rank}">
                      <td><span class="rank-pill ${pillCls}">${rank}</span></td>
                      <td><strong>${entryLabel(r.entry)}</strong></td>
                      <td class="num">${r.matches_played}</td>
                      <td class="num">${r.matches_won}</td>
                      <td class="num">${r.matches_played - r.matches_won}</td>
                      <td class="num">${r.legs_for}-${r.legs_against}</td>
                      <td class="num">${r.leg_diff > 0 ? '+' : ''}${r.leg_diff}</td>
                      <td class="num"><strong>${r.average_3dart.toFixed(2)}</strong></td>
                      <td class="num">${r.tons}</td>
                      <td class="num">${r.ton_plus}</td>
                      <td class="num">${r.one_eighty}</td>
                      <td class="num">${r.best_checkout || '—'}</td>
                    </tr>
                  `;
                }).join('')}
          </tbody>
        </table>
      </div>
    `;
  }).join('');
}

// ========== Render: Bracket ==========
function renderBracket() {
  const host = document.getElementById('bracket-host');
  const tourns = getVisibleTournaments(state.tournaments.filter(t => t.status !== 'draft'));
  if (!tourns.length) { host.innerHTML = ''; return; }
  bracketResetTabs(); // braket sekme id'leri her render'da aynı sırayla üretilsin (seçim hatırlansın)
  host.innerHTML = tourns.map(t => `
    <div class="card">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom: 0.85rem;">
        <h4 style="margin: 0;">${t.name}</h4>
        <span style="color: var(--text-dim); font-size: 0.85rem; display:flex; align-items:center; gap:0.6rem;">
          ${modeLabel(t.game_mode)} · ${t.team_mode === 'singles' ? 'Teklik' : 'Çiftli'} · ${t.entries.length} katılımcı
          <button class="secondary" onclick="printTournamentBracket(${t.id})" title="Braketi A4 (yatay) PDF olarak yazdır" style="font-size:0.8rem;padding:0.3rem 0.6rem">🖨️ Braket PDF</button>
        </span>
      </div>
      ${t.stages.map(s => renderStage(t, s)).join('')}
    </div>
  `).join('');
  fitBrackets();
}

// Braket PDF (yatay A4, 32'lik dilim sayfaları) — pdf-print.js
function printTournamentBracket(tid) {
  const t = state.tournaments.find(x => x.id === tid);
  if (!t) return;
  // Elim aşaması varsa onu, yoksa RR aşamasını kullan
  const elim = t.stages.find(s => s.format !== 'round_robin');
  const stage = elim || t.stages[0];
  if (!stage) return;
  const matches = t.matches.filter(m => m.stage_id === stage.id);
  window.printBracket(
    { title: t.name, subtitle: `${modeLabel(t.game_mode)} · ${t.entries.length} katılımcı`, format: stage.format },
    matches);
}
window.printTournamentBracket = printTournamentBracket;


function renderStage(t, stage) {
  const stageMatches = t.matches.filter(m => m.stage_id === stage.id);
  if (stageMatches.length === 0) return '';
  if (stage.format === 'round_robin') return renderRR(stage, stageMatches);
  return renderElim(stage, stageMatches);
}



function renderElim(stage, matches) {
  const rounds = {};
  for (const m of matches) {
    const key = `${m.bracket}-${m.round}`;
    (rounds[key] = rounds[key] || []).push(m);
  }
  const sortKeys = (keys) => keys.sort((a, b) => {
    const [ba, ra] = a.split('-'); const [bb, rb] = b.split('-');
    const order = { winners: 0, losers: 1, final: 2 };
    // NOT: `|| 99` kullanma — winners=0 falsy olduğu için 99 olur ve Final sola kaçar.
    return (((order[ba] != null) ? order[ba] : 99) - ((order[bb] != null) ? order[bb] : 99)) || (+ra - +rb);
  });
  const allKeys = sortKeys(Object.keys(rounds));
  const isDoubleElim = stage.format === 'double_elim';

  if (isDoubleElim) {
    const wbKeys = allKeys.filter(k => k.startsWith('winners-'));
    const lbKeys = allKeys.filter(k => k.startsWith('losers-'));
    const finalKeys = allKeys.filter(k => k.startsWith('final-'));

    const renderSection = (keys, sectionLabel) => {
      if (!keys.length) return '';
      const isWB = keys[0].startsWith('winners-');
      let bracketHTML;
      if (isWB) {
        const cols = keys.map(k => {
          const [, round] = k.split('-');
          const cnt = rounds[k].length;
          const label = cnt === 1 ? 'WB Final' : cnt === 2 ? 'WB Yarı Final' : `WB R${round}`;
          return { label, matches: rounds[k] };
        });
        bracketHTML = renderBracketWithTabs(cols, 'Üst Taraf');
      } else {
        // Losers braketi / Grand Final — bağlantı çizgili hizalı SVG (winners ile aynı görünüm)
        const cols = keys.map(k => {
          const [bracket, round] = k.split('-');
          const cnt = rounds[k].length;
          const label = bracket === 'losers'
            ? (cnt === 1 ? 'LB Final' : `LB R${round}`)
            : 'Grand Final';
          return { label, matches: rounds[k] };
        });
        bracketHTML = renderLinkedBracketSVG(cols, renderBracketMatch);
      }
      return `
        <div style="margin-bottom: 0.6rem;">
          <div style="font-size: 0.7rem; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 0.3rem; padding: 0.15rem 0.4rem; background: var(--bg-2); border-radius: 4px; display: inline-block;">${sectionLabel}</div>
          ${bracketHTML}
        </div>
      `;
    };

    return `
      <div style="margin-top: 0.5rem;">
        <h4 style="color: var(--text-dim); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 0.6rem;">${formatLabel(stage.format)}</h4>
        ${renderSection(wbKeys, '🏆 Winners Bracket')}
        ${renderSection(lbKeys, '🔁 Losers Bracket')}
        ${renderSection(finalKeys, '🎯 Grand Final')}
      </div>
    `;
  }

  // Tek eleme — SVG bağlantı çizgili, hizalamalı görünüm
  const columns = allKeys.map(k => {
    const [bracket, round] = k.split('-');
    const cnt = rounds[k].length;
    const label = bracket === 'final' ? 'Final' :
      cnt === 1 ? 'Final' : cnt === 2 ? 'Yarı Final' :
      cnt === 4 ? 'Çeyrek Final' : cnt === 8 ? 'Son 16' :
      cnt === 16 ? 'Son 32' : `R${round}`;
    return { label, matches: rounds[k] };
  });
  return `
    <div style="margin-top: 0.5rem;">
      <h4 style="color: var(--text-dim); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 0.5rem;">
        ${formatLabel(stage.format)}
      </h4>
      ${renderBracketWithTabs(columns, '')}
    </div>
  `;
}


function renderBracketMatch(m) {
  const cls = m.status === 'live' ? 'live' : m.status === 'finished' ? 'finished' : '';
  const w1 = m.winner_entry_id === m.entry1_id;
  const w2 = m.winner_entry_id === m.entry2_id;
  const s1 = m.p1_sets > 0 || m.p2_sets > 0 ? `${m.p1_sets}(${m.p1_legs})` : `${m.p1_legs}`;
  const s2 = m.p1_sets > 0 || m.p2_sets > 0 ? `${m.p2_sets}(${m.p2_legs})` : `${m.p2_legs}`;
  return `
    <div class="bracket-match ${cls}">
      <div class="slot ${w1 ? 'winner' : ''}">
        <span>${entryLabel(m.entry1)}</span>
        <span class="score">${m.entry1_id ? s1 : ''}</span>
      </div>
      <div class="slot ${w2 ? 'winner' : ''}">
        <span>${entryLabel(m.entry2)}</span>
        <span class="score">${m.entry2_id ? s2 : ''}</span>
      </div>
    </div>
  `;
}

function renderRR(stage, matches) {
  const cfg = parseCfg(stage.config_json);
  const hasGroups = cfg.group_size && cfg.group_size > 0;
  const totalMatches = matches.length;
  const finished = matches.filter(m => m.status === 'finished').length;

  const stageHeader = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.7rem;">
      <h4 style="color:var(--text-dim);font-size:0.78rem;text-transform:uppercase;letter-spacing:0.05em;margin:0;">${formatLabel(stage.format)}</h4>
      <span style="font-size:0.82rem;color:var(--text-dim);">${finished}/${totalMatches} maç tamamlandı</span>
    </div>
  `;

  if (!hasGroups) {
    // Tek-grup RR
    return `
      <div style="margin-top:0.5rem;">
        ${stageHeader}
        <div class="bracket">
          <div class="bracket-round">
            <h4>Round Robin</h4>
            ${matches.map(m => renderBracketMatch(m)).join('')}
          </div>
        </div>
      </div>
    `;
  }

  // Çok-grup RR: her grubu ayrı sütunda göster
  const groupIndices = [...new Set(matches.map(m => m.group_index).filter(g => g != null))].sort((a, b) => a - b);
  return `
    <div style="margin-top:0.5rem;">
      ${stageHeader}
      <div style="display:flex;flex-wrap:wrap;gap:1rem;align-items:flex-start;">
        ${groupIndices.map(gi => {
          const gMatches = matches.filter(m => m.group_index === gi);
          const gLabel = String.fromCharCode(65 + gi) + ' Grubu';
          const gFin = gMatches.filter(m => m.status === 'finished').length;
          return `
            <div style="flex:1 1 260px;min-width:0;">
              <div style="font-size:0.7rem;color:var(--text-dim);text-transform:uppercase;letter-spacing:0.06em;margin-bottom:0.4rem;padding:0.2rem 0.5rem;background:var(--surface-2);border-radius:4px;display:inline-block;">
                ${gLabel} · ${gFin}/${gMatches.length} maç
              </div>
              ${gMatches.map(m => renderBracketMatch(m)).join('')}
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

// ========== Biten maç istatistikleri (lazy fetch + cache) ==========
// Snapshot payload'ını şişirmemek için maç istatistikleri state'e eklenmedi;
// bitmiş maçların istatistikleri değişmediği için tek sefer çekilip cache'lenir.
const matchStatsCache = new Map();   // matchId -> [slot1Stats, slot2Stats]
const matchStatsPending = new Set(); // aynı maç için çift istek atmamak
const MSTAT_FETCH_LIMIT = 40;        // tek renderda en fazla bu kadar maç çekilir

function fmtStatChunk(name, st) {
  if (!st) return '';
  const avg = st.darts_thrown > 0
    ? (st.total_score / st.darts_thrown * 3).toFixed(1) : null;
  const bits = [];
  if (avg) bits.push(`${avg} ort`);
  if (st.one_eighty > 0) bits.push(`180×${st.one_eighty}`);
  if (st.best_checkout >= 100) bits.push(`HO ${st.best_checkout}`);
  else if (st.best_checkout > 0) bits.push(`Çıkış ${st.best_checkout}`);
  if (!bits.length) return '';
  return `<span class="mstat-p"><b>${name}</b> ${bits.join(' · ')}</span>`;
}

// Cache'te veri varsa istatistik satırını üretir, yoksa boş bırakır (sonra doldurulur).
function matchStatsHtml(m) {
  const rows = matchStatsCache.get(m.id);
  if (!rows) return '';
  const s1 = rows.find(r => r.player_slot === 1);
  const s2 = rows.find(r => r.player_slot === 2);
  const n1 = entryLabel(m.entry1), n2 = entryLabel(m.entry2);
  const html = [fmtStatChunk(n1, s1), fmtStatChunk(n2, s2)].filter(Boolean).join('');
  return html;
}

// Ekranda görünen bitmiş maçların istatistiklerini çeker ve satırları yerinde günceller
// (tam render tetiklemez — sonsuz döngü / seçim kaybı olmasın).
function hydrateMatchStats(matches) {
  const need = matches
    .filter(m => m.status === 'finished'
      && !matchStatsCache.has(m.id) && !matchStatsPending.has(m.id))
    .slice(0, MSTAT_FETCH_LIMIT);
  for (const m of need) {
    matchStatsPending.add(m.id);
    fetch(`/api/matches/${m.id}`)
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (data && Array.isArray(data.stats)) matchStatsCache.set(m.id, data.stats);
        const el = document.querySelector(`.mstat-line[data-mid="${m.id}"]`);
        if (el) el.innerHTML = matchStatsHtml(m);
      })
      .catch(() => {})
      .finally(() => matchStatsPending.delete(m.id));
  }
}

// ========== Render: Tüm Maçlar ==========
function renderMatches() {
  const host = document.getElementById('matches-host');
  const all = [];
  for (const t of getVisibleTournaments()) {
    for (const m of t.matches) {
      all.push({ ...m, _tournament: t.name });
    }
  }

  let filtered = all;
  if (matchFilter === 'live') filtered = all.filter(m => m.status === 'live' || m.status === 'ready');
  else if (matchFilter === 'ready') filtered = all.filter(m => m.status === 'ready');
  else if (matchFilter === 'finished') filtered = all.filter(m => m.status === 'finished');

  // Sıralama (yukarıdan aşağı) — kullanıcı isteği (Tem 2026): "en son oynanan en üstte".
  //   1) CANLI oynanan maçlar
  //   2) Oynanmış / bitmiş maçlar (en yeni üstte)
  //   3) Başlamamış ama board'a atanmış maçlar (oynanmaya hazır)
  //   4) Sırası gelecek maçlar (board'a atanmamış bekleyenler)
  const assigned = new Set(
    (state.boards || []).filter(b => b.current_match_id).map(b => b.current_match_id));
  const rank = (m) => {
    if (m.status === 'live') return 0;
    if (m.status === 'finished') return 1;
    if ((m.status === 'ready' || m.status === 'pending') && assigned.has(m.id)) return 2;
    return 3;  // sırası gelecek (atanmamış ready/pending)
  };
  filtered.sort((a, b) => {
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;
    // Bitmişler kendi içinde: en yeni üstte
    if (ra === 1) {
      if (a.finished_at && b.finished_at) return b.finished_at.localeCompare(a.finished_at);
      return (b.id || 0) - (a.id || 0);
    }
    return (a.id || 0) - (b.id || 0);
  });

  if (filtered.length === 0) {
    host.innerHTML = `<div class="card empty">Bu filtreye uyan maç yok</div>`;
    return;
  }

  host.innerHTML = `
    <div class="card" style="padding: 0;">
      <table class="matches-list">
        <thead>
          <tr>
            <th style="padding: 0.55rem 0.7rem; color: var(--text-dim); text-align: left; font-size: 0.78rem;">Durum</th>
            <th style="padding: 0.55rem 0.7rem; color: var(--text-dim); text-align: left; font-size: 0.78rem;">Turnuva · Tur</th>
            <th style="padding: 0.55rem 0.7rem; color: var(--text-dim); text-align: left; font-size: 0.78rem;">Eşleşme</th>
            <th style="padding: 0.55rem 0.7rem; color: var(--text-dim); text-align: right; font-size: 0.78rem;">Skor</th>
          </tr>
        </thead>
        <tbody>
          ${filtered.map(m => {
            const statusBadge = ({
              live: '<span class="chip live">CANLI</span>',
              ready: '<span class="chip" style="background:#f59e0b;color:#000;">HAZIR</span>',
              finished: '<span class="chip success">BİTTİ</span>',
              pending: '<span class="chip" style="background:var(--surface-2);color:var(--text-dim);">BEKLİYOR</span>',
            })[m.status] || m.status;

            const e1 = entryLabel(m.entry1);
            const e2 = entryLabel(m.entry2);
            const w1 = m.winner_entry_id === m.entry1_id;
            const w2 = m.winner_entry_id === m.entry2_id;
            const setLeg = m.p1_sets > 0 || m.p2_sets > 0
              ? `${m.p1_sets}-${m.p2_sets} (${m.p1_legs}-${m.p2_legs})`
              : `${m.p1_legs}-${m.p2_legs}`;
            const score = m.status === 'pending' ? '—' : setLeg;

            let turText = '';
            if (m.bracket === 'final') {
              turText = 'GF';
            } else if (m.bracket === 'rr' || m.bracket === 'group') {
              const gLetter = m.group_index != null ? String.fromCharCode(65 + m.group_index) + ' Grubu' : 'RR';
              turText = m.round ? `${gLetter} R${m.round}` : gLetter;
            } else if (m.bracket === 'winners') {
              turText = `WB R${m.round}`;
            } else if (m.bracket === 'losers') {
              turText = `LB R${m.round}`;
            } else if (m.round) {
              turText = `R${m.round}`;
            }

            return `
              <tr>
                <td style="padding: 0.55rem 0.7rem;">${statusBadge}</td>
                <td style="padding: 0.55rem 0.7rem; color: var(--text-dim); font-size: 0.85rem;">
                  ${m._tournament}${turText ? ' · ' + turText : ''}
                </td>
                <td style="padding: 0.55rem 0.7rem;">
                  <span class="${w1 ? 'winner' : ''}">${e1}</span>
                  <span class="vs">vs</span>
                  <span class="${w2 ? 'winner' : ''}">${e2}</span>
                  ${m.status === 'finished'
                    ? `<div class="mstat-line" data-mid="${m.id}">${matchStatsHtml(m)}</div>`
                    : ''}
                </td>
                <td style="padding: 0.55rem 0.7rem; text-align: right; font-variant-numeric: tabular-nums;">
                  <strong>${score}</strong>
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;

  hydrateMatchStats(filtered);
}

// ========== Render: Son bitenler ==========
function renderRecent() {
  const host = document.getElementById('recent-host');
  const finished = [];
  for (const t of getVisibleTournaments()) {
    for (const m of t.matches) {
      if (m.status === 'finished') finished.push({ ...m, _tournament: t.name });
    }
  }
  finished.sort((a, b) => {
    if (a.finished_at && b.finished_at) return b.finished_at.localeCompare(a.finished_at);
    return (b.id || 0) - (a.id || 0);
  });
  const recent = finished.slice(0, 10);

  if (recent.length === 0) {
    host.innerHTML = `<div class="card empty">Henüz biten maç yok</div>`;
    return;
  }

  host.innerHTML = `
    <div class="recent-list">
      ${recent.map(m => {
        const e1 = entryLabel(m.entry1);
        const e2 = entryLabel(m.entry2);
        const w1 = m.winner_entry_id === m.entry1_id;
        const score = m.p1_sets > 0 || m.p2_sets > 0
          ? `${m.p1_sets}-${m.p2_sets} (${m.p1_legs}-${m.p2_legs})`
          : `${m.p1_legs}-${m.p2_legs}`;
        return `
          <div class="recent-row">
            <div>
              <div style="font-weight: 600;">
                <span class="${w1 ? 'winner' : ''}">${e1}</span>
                <span class="vs">vs</span>
                <span class="${!w1 ? 'winner' : ''}">${e2}</span>
              </div>
              <div style="color: var(--text-dim); font-size: 0.78rem; margin-top: 0.2rem;">
                ${m._tournament}
              </div>
            </div>
            <span class="score-pill">${score}</span>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

// ========== Render: Geçmiş turnuvalar ==========
function renderPast() {
  const host = document.getElementById('past-host');
  if (!host) return;
  const finAll = (state.tournaments || []).filter(t => t.status === 'finished');
  const finished = selectedTourId == null ? finAll : finAll.filter(t => t.id === selectedTourId);
  if (!finished.length) {
    const msg = selectedTourId != null
      ? 'Seçili turnuva henüz tamamlanmadı'
      : 'Henüz tamamlanmış turnuva yok';
    host.innerHTML = `<div class="card empty">${msg}</div>`;
    return;
  }
  host.innerHTML = finished.map(t => {
    if (t.light) {
      const sm = t.summary || {};
      const stagesL = (t.stages || []).map(s => formatLabel(s.format)).join(' + ');
      return `
      <div class="card" style="margin-bottom: 1rem;">
        <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 1rem;">
          <div>
            <div style="font-weight: 600; font-size: 1.05rem; margin-bottom: 0.25rem;">🏆 ${escapeHtml(t.name)}</div>
            <div style="color: var(--text-dim); font-size: 0.85rem;">
              ${modeLabel(t.game_mode)} · ${stagesL} · ${sm.entry_count || 0} katılımcı · ${sm.finished_matches || 0} maç
            </div>
            <div style="margin-top: 0.5rem; font-size: 0.88rem;">
              Şampiyon: <strong style="color: var(--accent);">${escapeHtml(sm.champion || '—')}</strong>
            </div>
          </div>
          <button class="secondary" style="font-size:0.8rem;padding:0.3rem 0.6rem" onclick="selectTournamentFromPast(${t.id})">📂 Braketi aç</button>
        </div>
      </div>`;
    }
    // Son aşamanın final maçını bul → şampiyonu belirle
    const finalMatch = [...t.matches].reverse().find(m =>
      m.status === 'finished' && (m.bracket === 'final' || m.round === Math.max(...t.matches.map(x => x.round || 0)))
    );
    const champion = finalMatch
      ? entryLabel(finalMatch.winner_entry_id === finalMatch.entry1_id ? finalMatch.entry1 : finalMatch.entry2)
      : '—';
    const totalMatches = t.matches.filter(m => m.status === 'finished').length;
    const stages = t.stages.map(s => formatLabel(s.format)).join(' + ');
    return `
      <div class="card" style="margin-bottom: 1rem;">
        <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 1rem;">
          <div>
            <div style="font-weight: 600; font-size: 1.05rem; margin-bottom: 0.25rem;">
              🏆 ${t.name}
            </div>
            <div style="color: var(--text-dim); font-size: 0.85rem;">
              ${modeLabel(t.game_mode)} · ${stages} · ${t.entries.length} katılımcı · ${totalMatches} maç
            </div>
            <div style="margin-top: 0.5rem; font-size: 0.88rem;">
              Şampiyon: <strong style="color: var(--accent);">${champion}</strong>
            </div>
          </div>
          <span class="chip success">TAMAMLANDI</span>
        </div>
      </div>
    `;
  }).join('');
}

// ========== Canlı Maç Aynalama ==========
async function openWatchModal(matchId) {
  watchedMatchId = matchId;
  // Modal zaten açıksa güncelle
  let modal = document.getElementById('watch-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'watch-modal';
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.8);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;';
    modal.innerHTML = `
      <div style="background:var(--surface);border-radius:16px;padding:1.5rem;max-width:680px;width:100%;max-height:90vh;overflow-y:auto;position:relative;">
        <button onclick="closeWatchModal()" style="position:absolute;top:1rem;right:1rem;background:none;border:none;color:var(--text-dim);font-size:1.5rem;cursor:pointer;line-height:1;">×</button>
        <div id="watch-content" style="margin-top:0.5rem;">Yükleniyor…</div>
      </div>
    `;
    document.body.appendChild(modal);
    // Esc ile kapat
    document.addEventListener('keydown', watchEscHandler, true);
  }
  await refreshWatchModal(matchId);
}

function closeWatchModal() {
  watchedMatchId = null;
  watchFlashKeys = new Set();
  watchPrevScores = {};
  watchLastThrows = {};
  { const _wm = document.getElementById('watch-modal'); if (_wm) _wm.remove(); }
  document.removeEventListener('keydown', watchEscHandler, true);
}

function watchEscHandler(e) {
  if (e.key === 'Escape') closeWatchModal();
}

async function refreshWatchModal(matchId) {
  const content = document.getElementById('watch-content');
  if (!content) return;
  try {
    const m = await api.get(`/api/matches/${matchId}`);
    if (!m || m.error) { content.innerHTML = '<div style="color:var(--text-dim);">Maç bulunamadı.</div>'; return; }

    const e1 = entryLabel(m.entry1);
    const e2 = entryLabel(m.entry2);
    const isTurn1 = m.current_turn === 1;
    const showSets = (m.sets_to_win || 1) > 1;
    const stats1 = (m.stats || []).find(s => s.player_slot === 1) || {};
    const stats2 = (m.stats || []).find(s => s.player_slot === 2) || {};
    const rem1 = (m.p1_leg_score != null ? m.p1_leg_score : startScore(m));
    const rem2 = (m.p2_leg_score != null ? m.p2_leg_score : startScore(m));
    const setLeg = showSets
      ? `Set: ${m.p1_sets}-${m.p2_sets} · Leg: ${m.p1_legs}-${m.p2_legs}`
      : `Leg: ${m.p1_legs}-${m.p2_legs}`;

    // Flash + throw badge: önceki skorla karşılaştır
    const fk1 = `${matchId}-1`, fk2 = `${matchId}-2`;
    watchFlashKeys = new Set();
    // Kalan skor düştüyse → o oyuncu attı, farkı throw badge olarak göster
    watchLastThrows[fk1] = (watchPrevScores[fk1] !== undefined && rem1 < watchPrevScores[fk1])
      ? watchPrevScores[fk1] - rem1 : null;
    watchLastThrows[fk2] = (watchPrevScores[fk2] !== undefined && rem2 < watchPrevScores[fk2])
      ? watchPrevScores[fk2] - rem2 : null;
    if (watchLastThrows[fk1]) watchFlashKeys.add(fk1);
    if (watchLastThrows[fk2]) watchFlashKeys.add(fk2);
    watchPrevScores[fk1] = rem1;
    watchPrevScores[fk2] = rem2;

    content.innerHTML = `
      <div style="text-align:center;margin-bottom:1rem;">
        <div style="font-size:0.8rem;color:var(--text-dim);letter-spacing:0.1em;text-transform:uppercase;">${m.round_label || ''} · ${setLeg}</div>
        <div style="font-size:0.88rem;color:var(--text-dim);margin-top:0.2rem;">Sıra: <strong style="color:var(--accent);">${isTurn1 ? e1 : e2}</strong></div>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:1rem;margin-bottom:1rem;">
        ${watchPlayerCard(e1, rem1, stats1, isTurn1, m.p1_legs, m.p1_sets, showSets, fk1)}
        ${watchPlayerCard(e2, rem2, stats2, !isTurn1, m.p2_legs, m.p2_sets, showSets, fk2)}
      </div>

      <div style="text-align:center;font-size:0.8rem;color:var(--text-dim);display:flex;align-items:center;justify-content:center;gap:1rem;">
        <span>${m.status === 'live' ? '🟢 Canlı — her atışta otomatik güncellenir' : m.status === 'finished' ? '🏁 Maç bitti' : '⏳ Başlamayı bekliyor'}</span>
        ${m.status === 'live' ? `<a href="/board.html?match=${matchId}&readonly=1" target="_blank" style="display:inline-block;padding:0.35rem 0.9rem;background:var(--accent);color:#000;border-radius:8px;font-weight:700;font-size:0.82rem;text-decoration:none;">Canlı İzle ▶</a>` : ''}
      </div>
    `;
  } catch(e) {
    if (content) content.innerHTML = '<div style="color:var(--text-dim);">Bağlantı hatası.</div>';
  }
}

function watchPlayerCard(name, remaining, stats, active, legs, sets, showSets, flashKey) {
  const avg3 = stats.darts_thrown ? ((stats.total_score / stats.darts_thrown) * 3).toFixed(1) : '—';
  const isFlashing = flashKey && watchFlashKeys && watchFlashKeys.has(flashKey);
  const thrown = flashKey && watchLastThrows[flashKey];
  return `
    <div style="background:var(--surface-2);border:2px solid ${active ? 'var(--accent)' : 'var(--border)'};border-radius:12px;padding:1rem;text-align:center;${active ? 'box-shadow:0 0 30px rgba(255,56,96,0.15);' : ''}">
      <div style="font-weight:700;font-size:1rem;margin-bottom:0.5rem;${active ? 'color:var(--accent);' : ''}">${name}</div>
      <div style="font-size:0.75rem;color:var(--text-dim);">Kalan</div>
      ${thrown ? `<div class="throw-badge">${thrown}</div>` : '<div style="height:2rem;"></div>'}
      <div class="${isFlashing ? 'score-flash' : ''}" style="font-size:4.5rem;font-weight:900;line-height:1.05;letter-spacing:-2px;">${remaining}</div>
      <div style="font-size:0.78rem;color:var(--text-dim);margin-top:0.4rem;">Leg: <strong>${legs}</strong>${showSets ? ` · Set: <strong>${sets}</strong>` : ''}</div>
      <div style="display:flex;justify-content:center;gap:1rem;margin-top:0.5rem;font-size:0.8rem;">
        <span>Ort: <strong>${avg3}</strong></span>
        <span>180: <strong>${stats.one_eighty || 0}</strong></span>
        <span>CO: <strong>${stats.best_checkout || '—'}</strong></span>
      </div>
    </div>
  `;
}

function startScore(m) {
  const mode = m && m.game_mode;
  if (mode === '501') return 501;
  if (mode === '701') return 701;
  if (mode === '1001') return 1001;
  return 501;
}

// ========== Filter UI ==========
document.addEventListener('click', (e) => {
  const btn = e.target.closest('#filter-row button');
  if (!btn) return;
  matchFilter = btn.dataset.filter;
  document.querySelectorAll('#filter-row button').forEach(b =>
    b.classList.toggle('active', b.dataset.filter === matchFilter));
  renderMatches();
});

// ========== Sticky nav: aktif bölüm vurgusu ==========
const navLinks = document.querySelectorAll('#nav a');
const sections = ['sec-live', 'sec-standings', 'sec-bracket', 'sec-matches', 'sec-recent', 'sec-past'];
const obs = new IntersectionObserver((entries) => {
  for (const ent of entries) {
    if (ent.isIntersecting) {
      navLinks.forEach(a => a.classList.toggle('active', a.getAttribute('href') === '#' + ent.target.id));
    }
  }
}, { rootMargin: '-30% 0px -60% 0px' });
sections.forEach(id => {
  const el = document.getElementById(id);
  if (el) obs.observe(el);
});
