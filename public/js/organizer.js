// Organizatör paneli
let state = { players: [], boards: [], tournaments: [] };
// Silinemeyen oyuncular için satır-içi uyarı mesajları { playerId: 'mesaj' }
let playerDeleteWarnings = {};
let stagesDraft = [{ format: 'single_elim', qualifier_count: null, config: {} }];
let entriesDraft = [{ player1_id: null, player2_id: null, seed: null }];
let reportsCache = {}; // tournamentId -> report data
let roundOverridesEnabled = false;

// Oyuncu picker state
let openPickerKey = null;  // "i_p1" veya "i_p2" formatında
let pickerSearch = '';

// Sürükle-bırak sıralama state
let dragSrcIndex = null;

const socket = io();
// Hafif gelen (eski, bitmiş) turnuvaların açılmış tam verisi — Ara 2026.
const fullCache = {};
function mergeFull(s) {
  if (s && Array.isArray(s.tournaments)) {
    s.tournaments = s.tournaments.map(t => (t.light && fullCache[t.id]) ? { ...t, ...fullCache[t.id], light: false } : t);
  }
  return s;
}
async function ensureFullTournament(id) {
  if (fullCache[id]) return true;
  try {
    const r = await fetch('/api/tournaments/' + id + '/full').then(x => x.json());
    if (!r || !r.tournament) { toast('Turnuva yüklenemedi' + (r && r.error ? ': ' + r.error : '')); return false; }
    const t = r.tournament;
    fullCache[id] = { stages: t.stages, matches: t.matches, entries: t.entries, report: t.report, avg3ByEntry: t.avg3ByEntry };
    mergeFull(state);
    return true;
  } catch (e) { toast('Turnuva yüklenemedi: ' + e.message); return false; }
}
async function openLightTournament(id, btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Yükleniyor…'; }
  if (await ensureFullTournament(id)) render();
  else if (btn) { btn.disabled = false; btn.textContent = '📂 Braketi aç'; }
}
window.openLightTournament = openLightTournament;
function renderLightTournament(t) {
  const sm = t.summary || {};
  const st0 = (t.stages || [])[0];
  const fmt = { single_elim: 'Tek eleme', double_elim: 'Çift eleme', round_robin: 'Round robin' }[st0?.format] || '';
  const date = (sm.last_finished || t.created_at || '').slice(0, 10).split('-').reverse().join('.');
  const meta = [modeLabel(t.game_mode), fmt, sm.entry_count ? `${sm.entry_count} katılımcı` : null,
    sm.finished_matches ? `${sm.finished_matches} maç` : null, date || null].filter(Boolean).join(' · ')
    + (sm.champion ? ' · 🏆 ' + escapeHtml(sm.champion) : '');
  const it = (label, fn, show = true, cls = '') => show ? `<div class="ov2-it ${cls}" onclick="ov2CloseMenus();${fn}">${label}</div>` : '';
  const menu = [
    it('🔗 İzleyici linki', `openTournamentShareModal(${t.id})`),
    it('🖨️ Braket PDF', `printTournamentBracket(${t.id})`),
    it('🎫 Etkinlik ayarları', `showEventSettings(${t.id})`),
    it('👁 Listeden kaldır', `hideFromPublic(${t.id}, this)`, !t.hidden_from_public),
  ].join('') + `<hr>${it('🗑 Turnuvayı sil', `deleteTournament(${t.id})`, true, 'danger')}`;
  return `
    <div class="card ov2-card" id="tournament-${t.id}">
      <div class="ov2-head">
        <div style="min-width:0">
          <div class="ov2-title">${escapeHtml(t.name)} <span class="ov2-badge b-done">BİTTİ</span></div>
          <div class="ov2-meta">${meta}</div>
        </div>
        <div class="ov2-actions">
          <button class="ov2-btn ghost" onclick="openLightTournament(${t.id}, this)">📂 Braketi aç</button>
          <div class="ov2-menuwrap">
            <button class="ov2-btn ghost ov2-more" title="Diğer işlemler" onclick="ov2ToggleMenu(event, ${t.id})">⋯</button>
            <div class="ov2-menu" id="ov2-menu-${t.id}" hidden>${menu}</div>
          </div>
        </div>
      </div>
    </div>`;
}

socket.on('state', (s) => {
  state = mergeFull(s);
  render();
  if (window._ov2Open) { const mm = document.getElementById('ov2-menu-' + window._ov2Open); if (mm) mm.hidden = false; }
  if (window._dashTid) renderDashboard();
});

// Çift eleme bracket reset: GF'de LB kazandı → leg sayısı sor → reset maçını oluştur
socket.on('tournament:reset_needed', ({ tournamentId, gfMatchId, defaultLegs }) => {
  showResetFinalModal(tournamentId, gfMatchId, defaultLegs);
});

function showResetFinalModal(tournamentId, gfMatchId, defaultLegs) {
  // Zaten açık bir reset modal var mı?
  if (document.getElementById('reset-final-modal')) return;

  const overlay = document.createElement('div');
  overlay.id = 'reset-final-modal';
  overlay.style.cssText = `
    position:fixed;inset:0;z-index:9000;
    background:rgba(0,0,0,0.72);
    display:flex;align-items:center;justify-content:center;
  `;
  overlay.innerHTML = `
    <div style="
      background:var(--surface);
      border:1px solid var(--border);
      border-radius:16px;
      padding:2rem 2.25rem;
      max-width:400px;width:92%;
      box-shadow:0 24px 64px -16px rgba(0,0,0,0.7);
    ">
      <div style="font-size:1.5rem;margin-bottom:0.35rem;">🔄 Bracket Reset</div>
      <p style="color:var(--text-dim);margin:0 0 1.25rem;font-size:0.95rem;line-height:1.5;">
        Grand Final'i <strong>LB oyuncusu</strong> kazandı — iki oyuncu da 1'er mağlubiyetle eşit.<br>
        Belirleyici maç oynanacak. Kaç leg oynansın?
      </p>
      <div style="display:flex;align-items:center;gap:0.75rem;margin-bottom:1.5rem;">
        <label style="font-weight:600;font-size:0.95rem;white-space:nowrap;">Leg sayısı (kazanmak için):</label>
        <input id="reset-legs-input" type="number" min="1" max="20" value="${defaultLegs || 2}"
          style="width:70px;padding:0.5rem 0.6rem;border-radius:8px;border:1px solid var(--border);
                 background:var(--surface-2);color:var(--text);font-size:1rem;text-align:center;" />
      </div>
      <div style="display:flex;gap:0.75rem;justify-content:flex-end;">
        <button id="reset-confirm-btn" style="
          background:linear-gradient(135deg,var(--accent),var(--accent-3));
          color:#fff;border:0;border-radius:9px;
          padding:0.7rem 1.5rem;font-weight:700;font-size:0.95rem;cursor:pointer;
        ">Reset Maçını Oluştur</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const input = document.getElementById('reset-legs-input');
  input.focus();
  input.select();

  document.getElementById('reset-confirm-btn').onclick = async () => {
    const legs = parseInt(input.value, 10);
    if (!legs || legs < 1 || legs > 20) {
      input.style.borderColor = 'var(--accent)';
      input.focus();
      return;
    }
    document.getElementById('reset-confirm-btn').disabled = true;
    document.getElementById('reset-confirm-btn').textContent = 'Oluşturuluyor…';
    try {
      const r = await fetch(`/api/tournament/${tournamentId}/create-reset-final`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ gfMatchId, legs_to_win: legs }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'Hata');
      overlay.remove();
    } catch (err) {
      alert('Reset maçı oluşturulamadı: ' + err.message);
      document.getElementById('reset-confirm-btn').disabled = false;
      document.getElementById('reset-confirm-btn').textContent = 'Reset Maçını Oluştur';
    }
  };

  // Enter ile onayla
  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') document.getElementById('reset-confirm-btn').click();
  });
}

// Yedek tespit: GF'i LB (alt taraf) oyuncusu kazandı ama reset maçı henüz
// kurulmadı (ör. canlı 'tournament:reset_needed' olayı kaçtıysa — board'dan
// bitirildi ve organizatör ekranı o an açık değildi). Bu durumda kart üzerinde
// elle tetiklenebilen bir buton göstermek için kullanılır.
function pendingResetFinal(t) {
  if (!t || t.status !== 'running' || !Array.isArray(t.matches)) return null;
  if (t.matches.some(m => m.is_reset_final)) return null; // reset zaten var
  return t.matches.find(m =>
    m.bracket === 'final' && !m.is_reset_final &&
    m.status === 'finished' && m.winner_entry_id &&
    m.winner_entry_id === m.entry2_id
  ) || null;
}

// Tab switching
document.querySelectorAll('.tab-link').forEach(a => {
  a.addEventListener('click', (e) => {
    e.preventDefault();
    document.querySelectorAll('.tab-link').forEach(x => x.classList.remove('active'));
    document.querySelectorAll('.tab').forEach(x => x.hidden = true);
    a.classList.add('active');
    document.getElementById('tab-' + a.dataset.tab).hidden = false;
  });
});

// ---- Players ----
async function addPlayer() {
  const name = document.getElementById('player-name').value.trim();
  const nickname = document.getElementById('player-nick').value.trim();
  if (!name) return toast('İsim gerekli');
  await api.post('/api/players', { name, nickname });
  document.getElementById('player-name').value = '';
  document.getElementById('player-nick').value = '';
}

async function deletePlayer(id) {
  if (!await showOrgConfirm('Silinsin mi?', 'Sil', 'İptal')) return;
  const res = await api.del('/api/players/' + id);
  if (res && res.error) {
    playerDeleteWarnings[id] = res.error;
    renderPlayers();
    toast('Silinemedi: ' + res.error);
  } else {
    delete playerDeleteWarnings[id];
  }
}

async function bulkAddPlayers() {
  const raw = document.getElementById('bulk-names').value;
  const lines = raw.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  if (!lines.length) return toast('Liste boş');
  let added = 0, skipped = 0;
  const seen = new Set(); // liste içi tekrarları da engelle
  for (const line of lines) {
    const parts = line.split('/').map(p => p.trim());
    const name = parts[0];
    const nickname = parts[1] || '';
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) { skipped++; continue; }
    seen.add(key);
    const res = await api.post('/api/players', { name, nickname });
    if (res && res.error) { skipped++; continue; } // sunucudan duplicate hatası
    added++;
  }
  document.getElementById('bulk-names').value = '';
  const det = document.getElementById('bulk-details');
  if (det) det.removeAttribute('open');
  const msg = skipped > 0 ? `${added} oyuncu eklendi, ${skipped} tekrar atlandı` : `${added} oyuncu eklendi`;
  toast(msg);
}

// ---- Boards ----
async function addBoard() {
  const name = document.getElementById('board-name').value.trim();
  if (!name) return toast('İsim gerekli');
  const tidRaw = document.getElementById('board-tournament').value;
  const tid = tidRaw ? +tidRaw : null;
  await api.post('/api/boards', { name, tournament_id: tid });
  document.getElementById('board-name').value = '';
  // Seçili turnuvayı sıfırlama: aynı turnuvaya birden fazla board peş peşe eklemek kolay olsun
}
async function deleteBoard(id) {
  if (!await showOrgConfirm('Silinsin mi?', 'Sil', 'İptal')) return;
  await api.del('/api/boards/' + id);
}
async function changeBoardTournament(boardId, tidRaw) {
  const tid = tidRaw ? +tidRaw : null;
  await api.patch('/api/boards/' + boardId, { tournament_id: tid });
}

// ---- Stages wizard (basit format seçici) ----
// Wizard stagesDraft üzerinde çalışır:
// - Tek aşama (single/double elim) → stagesDraft = [{ format: 'single_elim' }]
// - İki aşama (RR + elim) → stagesDraft = [{ format: 'round_robin', qualifier_count }, { format: 'single_elim'|'double_elim' }]
function renderStagesWizard() {
  const host = document.getElementById('stages-wizard');
  if (!host) return;
  const s0 = stagesDraft[0] || { format: 'single_elim' };
  const s1 = stagesDraft[1];
  const primary = s0.format;
  const secondary = s1?.format || 'single_elim';
  const qcount = s0.qualifier_count || '';
  const groupSize = s0.config?.group_size || '';
  const groupCount = s0.config?.group_count || '';
  const pinGroups = !!s0.config?.pin_groups;
  const winnerScores = !!s0.config?.winner_scores;

  // Çift eleme aşamasını bul (loser braket leg sayısı için)
  const dblStage = (primary === 'double_elim') ? s0
                 : (primary === 'round_robin' && secondary === 'double_elim') ? s1
                 : null;
  const lbLegs = dblStage?.config?.lb_legs || '';

  // Önizleme hesapla — grup sayısı (öncelik) ya da grup başına kişi'den türet
  let groupPreview = '';
  let qualifierPreview = '';
  if (primary === 'round_robin') {
    const entryCount = _entryCountForStage(0);
    let gc = (groupCount && +groupCount >= 1) ? +groupCount
           : (groupSize >= 2 && entryCount > 0 ? Math.ceil(entryCount / groupSize) : 0);
    if (gc >= 1 && entryCount > 0) {
      gc = Math.min(gc, entryCount);
      const floorSz = Math.floor(entryCount / gc);
      const extraGc = entryCount % gc;
      const sizeDesc = extraGc > 0
        ? `${gc} grup (${extraGc}×${floorSz + 1} kişi, ${gc - extraGc}×${floorSz} kişi) — tahtadan serbestçe değiştirilebilir`
        : `${gc} grup × ${floorSz} kişi`;
      groupPreview = `<div style="font-size:0.82rem;color:var(--accent-2);margin-top:0.3rem;">→ ${sizeDesc}</div>`;
      if (qcount) {
        const total = +qcount;
        const directPG = Math.floor(total / gc);
        const lucky = total - gc * directPG;
        const luckyTxt = lucky > 0 ? ` + ${lucky} lucky loser` : '';
        qualifierPreview = `<div style="font-size:0.82rem;color:var(--accent-2);margin-top:0.3rem;">→ ${gc}×${directPG} direkt${luckyTxt} = ${total} kişi</div>`;
      }
    }
  }

  host.innerHTML = `
    <div class="grid cols-2" style="gap: 0.75rem;">
      <div>
        <label>Format</label>
        <select id="wiz-primary" style="width: 100%;" onchange="wizSetPrimary(this.value)">
          <option value="single_elim" ${primary === 'single_elim' ? 'selected' : ''}>Tek eleme (single elimination)</option>
          <option value="double_elim" ${primary === 'double_elim' ? 'selected' : ''}>Çift eleme (double elimination)</option>
          <option value="round_robin" ${primary === 'round_robin' ? 'selected' : ''}>Grup aşaması (round-robin)</option>
        </select>
      </div>
      ${primary === 'round_robin' ? `
        <div>
          <label>Kaç grup?</label>
          <input type="number" id="wiz-gcount" min="1" max="64" value="${groupCount}"
            placeholder="örn: 6" oninput="wizSetGroupCount(this.value)" style="width: 100%;" />
          <label style="margin-top:0.4rem; display:block;">veya grup başına kaç oyuncu? <span style="color:var(--text-dim); font-weight:400;">(ops.)</span></label>
          <input type="number" id="wiz-gsize" min="2" max="40" value="${groupSize}"
            placeholder="örn: 4" oninput="wizSetGroupSize(this.value)" style="width: 100%;" />
          ${groupPreview}
        </div>
      ` : '<div></div>'}
    </div>

    ${primary === 'round_robin' ? `
      <div class="grid cols-2" style="gap: 0.75rem; margin-top: 0.75rem;">
        <div>
          <label>Toplam kaç oyuncu üst tura çıksın?</label>
          <input type="number" id="wiz-qcount" min="1" value="${qcount}" placeholder="örn: 8"
            oninput="wizSetQualifierCount(this.value)" style="width: 100%;" />
          ${qualifierPreview}
        </div>
        <div>
          <label>Sıradaki aşama</label>
          <select id="wiz-secondary" style="width: 100%;" onchange="wizSetSecondary(this.value)">
            <option value="single_elim" ${secondary === 'single_elim' ? 'selected' : ''}>Tek eleme</option>
            <option value="double_elim" ${secondary === 'double_elim' ? 'selected' : ''}>Çift eleme</option>
          </select>
        </div>
      </div>
      <div style="margin-top: 0.75rem; display:flex; flex-direction:column; gap:0.4rem;">
        <label style="display:flex; align-items:center; gap:0.5rem; font-weight:400; cursor:pointer;">
          <input type="checkbox" id="wiz-pin-groups" ${pinGroups ? 'checked' : ''} onchange="wizSetPinGroups(this.checked)" style="width:auto;" />
          <span>🎯 Grup maçlarını board'lara sabitle <span style="color:var(--text-dim);">(grup → board; her board kendi gruplarını sırayla oynatır)</span></span>
        </label>
        <label style="display:flex; align-items:center; gap:0.5rem; font-weight:400; cursor:pointer;">
          <input type="checkbox" id="wiz-winner-scores" ${winnerScores ? 'checked' : ''} onchange="wizSetWinnerScores(this.checked)" style="width:auto;" />
          <span>✍️ Grup maçlarında kazanan hakemlik yapsın <span style="color:var(--text-dim);">(kazanan masada kalıp sonraki maçı yazar)</span></span>
        </label>
      </div>
    ` : ''}

    ${dblStage ? `
      <div class="grid cols-2" style="gap: 0.75rem; margin-top: 0.75rem;">
        <div>
          <label>Loser braket leg sayısı (kazanılan)</label>
          <input type="number" id="wiz-lb-legs" min="1" max="11" value="${lbLegs}"
            placeholder="boş = winners ile aynı (${document.getElementById('t-legs')?.value || ''})"
            oninput="wizSetLbLegs(this.value)" style="width: 100%;" />
          <div style="font-size:0.82rem;color:var(--text-dim);margin-top:0.3rem;">
            Çift elemede loser braket maçları winners'tan farklı leg sayısında oynanabilir. Boş bırakılırsa winners ile aynı olur.
          </div>
        </div>
        <div></div>
      </div>
    ` : ''}
  `;
}

function wizSetPinGroups(checked) {
  if (!stagesDraft[0]) return;
  if (!stagesDraft[0].config) stagesDraft[0].config = {};
  stagesDraft[0].config.pin_groups = !!checked;
}
function wizSetWinnerScores(checked) {
  if (!stagesDraft[0]) return;
  if (!stagesDraft[0].config) stagesDraft[0].config = {};
  stagesDraft[0].config.winner_scores = !!checked;
}
function wizSetLbLegs(val) {
  const n = val ? +val : null;
  const primary = stagesDraft[0]?.format;
  const stage = (primary === 'double_elim') ? stagesDraft[0]
              : (primary === 'round_robin' && stagesDraft[1]?.format === 'double_elim') ? stagesDraft[1]
              : null;
  if (!stage) return;
  if (!stage.config) stage.config = {};
  stage.config.lb_legs = (n && n >= 1) ? n : null;
}

function wizSetPrimary(val) {
  if (val === 'round_robin') {
    const qcount = stagesDraft[0]?.qualifier_count || null;
    const groupSize = stagesDraft[0]?.config?.group_size || null;
    const secondary = stagesDraft[1]?.format || 'single_elim';
    stagesDraft = [
      { format: 'round_robin', qualifier_count: qcount, config: { group_size: groupSize } },
      { format: secondary, qualifier_count: null, config: {} },
    ];
  } else {
    stagesDraft = [{ format: val, qualifier_count: null, config: {} }];
  }
  renderStagesWizard();
  renderStagesDraft();
  renderRoundOverridesPanel();
  renderEntriesDraft();
}
function wizSetGroupCount(val) {
  const n = val ? +val : null;
  if (!stagesDraft[0]) return;
  if (!stagesDraft[0].config) stagesDraft[0].config = {};
  stagesDraft[0].config.group_count = (n && n >= 1) ? n : null;
  renderStagesWizard();
  renderStagesDraft();
  renderRoundOverridesPanel();
  renderEntriesDraft();
}
function wizSetGroupSize(val) {
  const n = val ? +val : null;
  if (!stagesDraft[0]) return;
  if (!stagesDraft[0].config) stagesDraft[0].config = {};
  stagesDraft[0].config.group_size = (n && n >= 2) ? n : null;
  renderStagesWizard();
  renderStagesDraft();
  renderEntriesDraft();
}
function wizSetQualifierCount(val) {
  const n = val ? +val : null;
  if (stagesDraft[0]) stagesDraft[0].qualifier_count = (n && n >= 1) ? n : null;
  renderStagesWizard();
  renderStagesDraft();
  renderRoundOverridesPanel();
}
function wizSetSecondary(val) {
  if (!stagesDraft[1]) stagesDraft.push({ format: val, qualifier_count: null, config: {} });
  else stagesDraft[1].format = val;
  renderStagesDraft();
  renderRoundOverridesPanel();
}

// ---- Stages draft (gelişmiş, çok-aşamalı düzenleme) ----
function addStage() {
  stagesDraft.push({ format: 'single_elim', qualifier_count: null, config: {} });
  renderStagesDraft();
  renderStagesWizard();
  renderRoundOverridesPanel();
}
function removeStage(i) {
  stagesDraft.splice(i, 1);
  if (stagesDraft.length === 0) stagesDraft.push({ format: 'single_elim', qualifier_count: null, config: {} });
  renderStagesDraft();
  renderStagesWizard();
  renderRoundOverridesPanel();
}
function updateStage(i, field, value) {
  stagesDraft[i][field] = value;
  renderStagesWizard();
  renderRoundOverridesPanel();
}
function renderStagesDraft() {
  const host = document.getElementById('stages-list');
  host.innerHTML = stagesDraft.map((s, i) => `
    <div class="row" style="margin-bottom: 0.6rem;">
      <span style="min-width: 60px; color: var(--text-dim);">${i + 1}. aşama</span>
      <select onchange="updateStage(${i}, 'format', this.value)" style="flex: 1;">
        <option value="single_elim" ${s.format === 'single_elim' ? 'selected' : ''}>Tek eleme</option>
        <option value="double_elim" ${s.format === 'double_elim' ? 'selected' : ''}>Çift eleme</option>
        <option value="round_robin" ${s.format === 'round_robin' ? 'selected' : ''}>Round-robin</option>
      </select>
      ${s.format === 'round_robin' ? `
        <input type="number" min="1" placeholder="Üst tura geçecek kişi sayısı"
          value="${s.qualifier_count || ''}"
          onchange="updateStage(${i}, 'qualifier_count', +this.value)" style="flex: 1;" />
      ` : '<div style="flex: 1;"></div>'}
      <button class="icon danger" onclick="removeStage(${i})" title="Sil">×</button>
    </div>
  `).join('');
}

// ---- Round başına leg/set override ----
// Her aşama için, o aşamada oynanacak round'ları çıkarır ve UI'da listeler.
// Kullanıcı "kaç leg / kaç set kazanan ilerler" değerlerini round bazında belirler.
// Boş bırakılan değerler turnuvanın varsayılan legs_to_win/sets_to_win'ine düşer.

function _nextPow2(n) { let p = 1; while (p < n) p *= 2; return p; }

function _roundLabel(matchCount) {
  if (matchCount === 1) return 'Final';
  if (matchCount === 2) return 'Yarı Final';
  if (matchCount === 4) return 'Çeyrek Final';
  if (matchCount === 8) return 'Son 16';
  if (matchCount === 16) return 'Son 32';
  if (matchCount === 32) return 'Son 64';
  return matchCount * 2 + ' kişilik tur';
}

// Bir aşamanın round yapısını {key, label} listesi olarak döndürür.
// key = `${bracket}-${round}` veya 'rr' — backend'in kullandığı anahtarla aynı.
function _roundsForStage(stageFormat, entryCount) {
  if (stageFormat === 'round_robin') {
    return [{ key: 'rr', label: 'Round-robin maçları' }];
  }
  if (entryCount < 2) return [];
  const bracketSize = _nextPow2(entryCount);
  const wbRounds = Math.log2(bracketSize);

  if (stageFormat === 'single_elim') {
    const out = [];
    for (let r = 1; r <= wbRounds; r++) {
      const matchCount = bracketSize / Math.pow(2, r);
      const isFinal = r === wbRounds;
      const bracket = isFinal ? 'final' : 'winners';
      out.push({ key: `${bracket}-${r}`, label: _roundLabel(matchCount) });
    }
    return out;
  }
  if (stageFormat === 'double_elim') {
    const out = [];
    for (let r = 1; r <= wbRounds; r++) {
      const matchCount = bracketSize / Math.pow(2, r);
      const lbl = matchCount === 1 ? 'WB Final' : 'WB ' + _roundLabel(matchCount);
      out.push({ key: `winners-${r}`, label: lbl });
    }
    const lbRounds = wbRounds === 1 ? 0 : 2 * (wbRounds - 1);
    for (let r = 1; r <= lbRounds; r++) {
      const isLast = r === lbRounds;
      out.push({ key: `losers-${r}`, label: isLast ? 'LB Final' : `LB Round ${r}` });
    }
    out.push({ key: `final-${wbRounds + lbRounds + 1}`, label: 'Grand Final' });
    return out;
  }
  return [];
}

// Bir aşamaya kaç katılımcı düşer? (ilk aşama: tüm geçerli entries; sonraki: önceki aşamanın qualifier_count'u)
function _entryCountForStage(stageIndex) {
  const teamMode = document.getElementById('t-team')?.value || 'singles';
  if (stageIndex === 0) {
    return entriesDraft.filter(e =>
      e.player1_id && (teamMode === 'singles' || e.player2_id)
    ).length;
  }
  const prev = stagesDraft[stageIndex - 1];
  if (!prev) return 0;
  // RR'den sonraki aşama qualifier_count * grup sayısına bağlı; basitleştirme: qualifier_count
  return +(prev.qualifier_count || 0);
}

function toggleRoundOverrides(checked) {
  roundOverridesEnabled = !!checked;
  const panel = document.getElementById('round-overrides-panel');
  if (!panel) return;
  panel.hidden = !roundOverridesEnabled;
  if (roundOverridesEnabled) renderRoundOverridesPanel();
  else {
    // Kapatınca config'leri temizle, böylece submit'te yollanmazlar
    stagesDraft.forEach(s => { if (s.config) delete s.config.round_overrides; });
  }
}

function renderRoundOverridesPanel() {
  const panel = document.getElementById('round-overrides-panel');
  if (!panel) return;
  if (!roundOverridesEnabled) { panel.hidden = true; return; }
  panel.hidden = false;

  const baseLegs = +document.getElementById('t-legs')?.value || 3;
  const baseSets = +document.getElementById('t-sets')?.value || 1;

  const sections = stagesDraft.map((stage, si) => {
    const ec = _entryCountForStage(si);
    const rounds = _roundsForStage(stage.format, ec);
    const stageLabel = (stage.format === 'single_elim') ? 'Tek eleme'
      : (stage.format === 'double_elim') ? 'Çift eleme'
      : 'Round-robin';
    const heading = `Aşama ${si + 1} — ${stageLabel}` + (ec ? ` (${ec} katılımcı)` : ' (katılımcı sayısı bilinmiyor)');

    if (rounds.length === 0) {
      return `<div class="card" style="margin-bottom: 0.6rem; padding: 0.7rem;">
        <strong>${heading}</strong>
        <p style="color: var(--text-dim); font-size: 0.82rem; margin: 0.3rem 0 0;">
          Round'ları görmek için katılımcı sayısını ya da grup formatını ayarlayın.
        </p>
      </div>`;
    }

    const ovs = (stage.config && stage.config.round_overrides) || {};
    const rows = rounds.map(rd => {
      const cur = ovs[rd.key] || {};
      const legVal = cur.legs ?? '';
      const setVal = cur.sets ?? '';
      return `
        <div class="row" style="gap: 0.5rem; margin-bottom: 0.4rem; align-items: center;">
          <span style="flex: 1; color: var(--text-dim);">${rd.label}</span>
          <label style="display: flex; align-items: center; gap: 0.3rem; font-size: 0.85rem;">
            <span style="color: var(--text-dim);">Leg</span>
            <input type="number" min="1" placeholder="${baseLegs}" value="${legVal}"
              style="width: 70px;"
              oninput="updateRoundOverride(${si}, '${rd.key}', 'legs', this.value)" />
          </label>
          <label style="display: flex; align-items: center; gap: 0.3rem; font-size: 0.85rem;">
            <span style="color: var(--text-dim);">Set</span>
            <input type="number" min="1" placeholder="${baseSets}" value="${setVal}"
              style="width: 70px;"
              oninput="updateRoundOverride(${si}, '${rd.key}', 'sets', this.value)" />
          </label>
        </div>
      `;
    }).join('');

    return `<div class="card" style="margin-bottom: 0.6rem; padding: 0.7rem;">
      <strong style="display: block; margin-bottom: 0.5rem;">${heading}</strong>
      ${rows}
    </div>`;
  }).join('');

  panel.innerHTML = sections || '<p style="color: var(--text-dim);">Aşama yok.</p>';
}

function updateRoundOverride(stageIndex, roundKey, field, value) {
  const stage = stagesDraft[stageIndex];
  if (!stage) return;
  if (!stage.config) stage.config = {};
  if (!stage.config.round_overrides) stage.config.round_overrides = {};
  const ovs = stage.config.round_overrides;
  if (!ovs[roundKey]) ovs[roundKey] = {};
  const n = value ? +value : null;
  if (n && n >= 1) ovs[roundKey][field] = n;
  else delete ovs[roundKey][field];
  // Tüm alanlar boşaldıysa round'u temizle
  if (!ovs[roundKey].legs && !ovs[roundKey].sets) delete ovs[roundKey];
}

// ---- Entries draft ----
function addEntry() {
  entriesDraft.push({ player1_id: null, player2_id: null, seed: null });
  renderEntriesDraft();
  renderRoundOverridesPanel();
}
function removeEntry(i) {
  entriesDraft.splice(i, 1);
  if (entriesDraft.length === 0) entriesDraft.push({ player1_id: null, player2_id: null, seed: null });
  renderEntriesDraft();
  renderRoundOverridesPanel();
}
function updateEntry(i, field, value) {
  if (field === 'seed') {
    const n = value ? +value : null;
    entriesDraft[i].seed = (n && n >= 1) ? n : null;
  } else {
    entriesDraft[i][field] = value ? +value : null;
  }
  if (field === 'player1_id' || field === 'player2_id') renderRoundOverridesPanel();
}
// Kayıtlı tüm oyuncuları entriesDraft'a ekle (zaten eklenenleri atla)
function addAllPlayers() {
  const teamMode = document.getElementById('t-team').value;
  const existing1 = new Set(entriesDraft.map(e => e.player1_id).filter(Boolean));
  const existing2 = new Set(entriesDraft.map(e => e.player2_id).filter(Boolean));
  const usedIds = new Set([...existing1, ...existing2]);
  const remaining = state.players.filter(p => !usedIds.has(p.id));
  if (!remaining.length) return toast('Tüm oyuncular zaten eklenmiş');
  // Boş slot'ları önce kaldır (player seçilmemiş satırlar)
  entriesDraft = entriesDraft.filter(e => e.player1_id || e.player2_id);
  for (const p of remaining) {
    entriesDraft.push({ player1_id: p.id, player2_id: null, seed: null });
  }
  renderEntriesDraft();
  renderRoundOverridesPanel();
  toast(`${remaining.length} oyuncu eklendi`);
}

// Kura: seed'i olmayan katılımcıları Fisher-Yates ile karıştır,
// seed'liler (seed değerine göre sıralı) önde kalsın
function drawLots() {
  const seeded = entriesDraft.filter(e => e.seed).sort((a, b) => a.seed - b.seed);
  const unseeded = entriesDraft.filter(e => !e.seed);
  for (let i = unseeded.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [unseeded[i], unseeded[j]] = [unseeded[j], unseeded[i]];
  }
  entriesDraft = [...seeded, ...unseeded];
  renderEntriesDraft();
  renderRoundOverridesPanel();
  toast('Kura çekildi — seri başları yerinde, diğerleri karıştırıldı');
}

// ---- Manuel grup atama (grup aşaması / round-robin) ----
// İlk aşama round_robin + group_size verilmişse, organizatör her katılımcıyı
// elle bir gruba (A, B, C…) atar. Kurayı fiziksel çeker, sonucu buraya girer.
// Motor grupları katılımcı sırasına göre böldüğü için, createTournament'ta
// katılımcılar grup sırasına dizilip seed'siz gönderilir.
function groupLetter(g) { return String.fromCharCode(65 + g); }

// Aktif grup modu bilgisi: { active, groupSize, groupCount, validCount }
// Grup sayısı (group_count) doğrudan verilebilir; yoksa grup başına kişi (group_size)
// üzerinden türetilir. Gruplar eşit olmak zorunda değil — organizatör tahtadan serbestçe dağıtır.
function groupModeInfo() {
  const s0 = stagesDraft[0] || {};
  const isRR = s0.format === 'round_robin';
  const groupCountCfg = isRR ? (s0.config?.group_count || 0) : 0;
  const groupSize = isRR ? (s0.config?.group_size || 0) : 0;
  const teamMode = document.getElementById('t-team')?.value || 'singles';
  const validCount = entriesDraft.filter(e => e.player1_id && (teamMode === 'singles' || e.player2_id)).length;
  let groupCount = (groupCountCfg >= 2) ? groupCountCfg
                 : (groupSize >= 2 ? Math.ceil(validCount / groupSize) : 0);
  if (!isRR || groupCount < 2 || validCount < 2) {
    return { active: false, groupSize, groupCount: 0, validCount };
  }
  groupCount = Math.min(groupCount, validCount); // oyuncudan fazla grup olamaz
  return { active: true, groupSize, groupCount, validCount };
}

function updateEntryGroup(i, val) {
  entriesDraft[i].group = (val === '' || val == null) ? null : +val;
  renderEntriesDraft();
}

// Sırayla dağıt: geçerli katılımcıları listedeki sıraya göre bloklar hâlinde
// gruplara böler (Grup A'ya ilk grup boyutu kadar, sonra B…). Başlangıç noktası
// olarak kolaylık; organizatör sonra tek tek düzenleyebilir.
function fillGroupsSequential() {
  const gm = groupModeInfo();
  if (!gm.active) return toast('Önce format = Grup aşaması ve grup boyutu girin');
  const teamMode = document.getElementById('t-team')?.value || 'singles';
  // Her grubun beklenen boyutu (motorla aynı: ilk (validCount % groupCount) grup +1)
  const floorSz = Math.floor(gm.validCount / gm.groupCount);
  const extra = gm.validCount % gm.groupCount;
  const sizes = Array.from({ length: gm.groupCount }, (_, g) => g < extra ? floorSz + 1 : floorSz);
  let g = 0, placed = 0;
  for (const e of entriesDraft) {
    if (!(e.player1_id && (teamMode === 'singles' || e.player2_id))) { e.group = null; continue; }
    while (g < gm.groupCount && placed >= sizes[g]) { g++; placed = 0; }
    e.group = g;
    placed++;
  }
  renderEntriesDraft();
  toast('Katılımcılar sırayla gruplara dağıtıldı — dilediğin gibi düzenleyebilirsin');
}

function clearGroups() {
  entriesDraft.forEach(e => { e.group = null; });
  renderEntriesDraft();
}

function renderGroupModeNote() {
  const host = document.getElementById('group-mode-note');
  if (!host) return;
  const gm = groupModeInfo();
  if (!gm.active) { host.innerHTML = ''; return; }
  host.innerHTML = `
    <div style="background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 0.6rem 0.75rem; margin-bottom: 0.75rem; font-size: 0.86rem; color: var(--text-dim);">
      🎲 <strong style="color: var(--text);">Grup aşaması modu:</strong>
      Kurayı elle çek, aşağıdaki <strong>grup tahtasında</strong> oyuncu isimlerini tutup gruplara sürükle
      (ya da satırdaki Grup menüsünü kullan). ${gm.validCount} katılımcı → <strong>${gm.groupCount} grup</strong> (grup başına ~${Math.floor(gm.validCount / gm.groupCount)} kişi; eşit olmak zorunda değil).
      Bu modda seri başı sütunu gizlidir.
    </div>`;
}

// Sürükle-bırak grup tahtası için durum
let chipDragIndex = null;

function chipDragStart(e, i) {
  chipDragIndex = i;
  e.dataTransfer.effectAllowed = 'move';
  try { e.dataTransfer.setData('text/plain', String(i)); } catch (_) {}
}
function chipDragEnd() {
  chipDragIndex = null;
  document.querySelectorAll('.grp-box').forEach(b => b.classList.remove('grp-box-over'));
}
function groupDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  const box = e.currentTarget;
  document.querySelectorAll('.grp-box').forEach(b => { if (b !== box) b.classList.remove('grp-box-over'); });
  box.classList.add('grp-box-over');
}
function groupDragLeave(e) { e.currentTarget.classList.remove('grp-box-over'); }
// g: 0..groupCount-1 grup, veya null = Atanmamış havuzu
function groupDrop(e, g) {
  e.preventDefault();
  let i = chipDragIndex;
  if (i == null) { const t = e.dataTransfer.getData('text/plain'); i = t === '' ? null : +t; }
  if (i == null || !entriesDraft[i]) { chipDragEnd(); return; }
  entriesDraft[i].group = (g == null) ? null : +g;
  chipDragEnd();
  renderEntriesDraft();
}

function renderGroupPreview() {
  const host = document.getElementById('group-preview');
  if (!host) return;
  const gm = groupModeInfo();
  const drawBtn = document.getElementById('btn-draw-lots');
  const fillBtn = document.getElementById('btn-group-fill');
  const clearBtn = document.getElementById('btn-group-clear');
  if (drawBtn) drawBtn.style.display = gm.active ? 'none' : '';
  if (fillBtn) fillBtn.style.display = gm.active ? '' : 'none';
  if (clearBtn) clearBtn.style.display = gm.active ? '' : 'none';
  if (!gm.active) { host.innerHTML = ''; return; }

  const teamMode = document.getElementById('t-team')?.value || 'singles';

  // Geçerli katılımcıları (giriş index'iyle) gruplara/atanmamışa dağıt
  const groups = Array.from({ length: gm.groupCount }, () => []);
  const unassigned = [];
  entriesDraft.forEach((e, i) => {
    if (!(e.player1_id && (teamMode === 'singles' || e.player2_id))) return;
    const p1 = state.players.find(p => p.id === e.player1_id);
    const p2 = state.players.find(p => p.id === e.player2_id);
    const nm = p1 ? (p1.nickname || p1.name) : '?';
    const label = (teamMode === 'doubles' && p2) ? `${nm} / ${p2.nickname || p2.name}` : nm;
    const chip = { i, label };
    if (e.group == null || e.group >= gm.groupCount) unassigned.push(chip);
    else groups[e.group].push(chip);
  });

  const chipHtml = (c) => `
    <div class="grp-chip" draggable="true"
         ondragstart="chipDragStart(event, ${c.i})" ondragend="chipDragEnd()"
         title="Sürükleyip bir gruba bırak"
         style="display:flex; align-items:center; gap:0.4rem; cursor:grab; background:var(--surface); border:1px solid var(--border); border-radius:7px; padding:0.35rem 0.5rem; font-size:0.9rem; user-select:none;">
      <span style="opacity:.45; cursor:grab;">⠿</span> ${c.label}
    </div>`;

  const boxHtml = (title, chips, meta, dropG, ok) => `
    <div class="grp-box" ondragover="groupDragOver(event)" ondragleave="groupDragLeave(event)"
         ondrop="groupDrop(event, ${dropG === null ? 'null' : dropG})"
         style="border:1px solid ${ok ? 'var(--accent)' : 'var(--border)'}; border-radius:10px; padding:0.5rem 0.6rem; min-width:150px; flex:1; background:var(--surface-2); min-height:70px;">
      <div style="font-weight:600; display:flex; justify-content:space-between; align-items:center; margin-bottom:0.4rem;">
        <span>${title}</span><span style="font-size:0.82rem; color:${ok ? 'var(--accent)' : 'var(--text-dim)'};">${meta}</span>
      </div>
      <div style="display:flex; flex-direction:column; gap:0.3rem;">
        ${chips.length ? chips.map(chipHtml).join('') : '<div style="color:var(--text-dim); font-size:0.82rem; padding:0.2rem 0;">buraya sürükle</div>'}
      </div>
    </div>`;

  const groupBoxes = groups.map((chips, g) => {
    const ok = chips.length >= 2; // RR için grupta en az 2 oyuncu
    return boxHtml(`Grup ${groupLetter(g)}`, chips, `${chips.length} kişi`, g, ok);
  }).join('');

  const unassignedBox = boxHtml('Atanmamış', unassigned, `${unassigned.length}`, null, false);

  const tooSmall = groups.filter(chips => chips.length < 2).length;
  const allOk = unassigned.length === 0 && tooSmall === 0;
  let warn = '';
  if (unassigned.length > 0) {
    warn = `<div style="color:#e0a020; font-size:0.85rem; margin-top:0.5rem;">⚠️ ${unassigned.length} katılımcı henüz gruba atanmadı — isimleri sürükleyip gruplara bırak.</div>`;
  } else if (tooSmall > 0) {
    warn = `<div style="color:#e0a020; font-size:0.85rem; margin-top:0.5rem;">⚠️ Her grupta en az 2 oyuncu olmalı (${tooSmall} grup eksik).</div>`;
  } else {
    warn = `<div style="color:var(--accent); font-size:0.85rem; margin-top:0.5rem;">✓ ${gm.groupCount} grup hazır — turnuvayı oluşturabilirsin.</div>`;
  }

  host.innerHTML = `
    <div style="font-weight:600; margin-bottom:0.4rem;">Grup tahtası <span style="font-weight:400; color:var(--text-dim); font-size:0.85rem;">— oyuncu isimlerini tutup gruplara sürükle</span></div>
    ${unassignedBox}
    <div style="display:flex; flex-wrap:wrap; gap:0.5rem; margin-top:0.5rem;">${groupBoxes}</div>
    ${warn}`;
}

function renderEntriesDraft() {
  const host = document.getElementById('entries-list');
  const teamMode = document.getElementById('t-team').value;
  const gm = groupModeInfo();

  host.innerHTML = entriesDraft.map((e, i) => {
    const p1 = state.players.find(p => p.id === e.player1_id);
    const p2 = state.players.find(p => p.id === e.player2_id);
    const key1 = `${i}_p1`;
    const key2 = `${i}_p2`;
    return `
      <div class="entry-row" style="margin-bottom: 0.5rem;"
           draggable="true"
           ondragstart="dragStart(event, ${i})"
           ondragover="dragOver(event, ${i})"
           ondrop="dragDrop(event, ${i})"
           ondragend="dragEnd()"
           id="entry-row-${i}">
        <div class="row" style="align-items: center; gap: 0.5rem;">
          <span style="min-width: 40px; color: var(--text-dim); cursor: grab;" title="Sürükle">⠿ #${i + 1}</span>
          ${renderPickerBtn(key1, p1)}
          ${teamMode === 'doubles' ? renderPickerBtn(key2, p2) : ''}
          ${gm.active ? `
            <select title="Grup" style="width: 110px;" onchange="updateEntryGroup(${i}, this.value)">
              <option value="">— Grup —</option>
              ${Array.from({ length: gm.groupCount }, (_, g) =>
                `<option value="${g}" ${e.group === g ? 'selected' : ''}>Grup ${groupLetter(g)}</option>`).join('')}
            </select>
          ` : `
            <input type="number" min="1" placeholder="Seri başı" title="Seri başı (opsiyonel)"
              value="${e.seed || ''}"
              style="width: 90px;"
              oninput="updateEntry(${i}, 'seed', this.value)" />
          `}
          <button class="icon danger" onclick="removeEntry(${i})">×</button>
        </div>
        ${openPickerKey === key1 ? renderPickerDropdown(key1, i, 'player1_id', e.player1_id) : ''}
        ${teamMode === 'doubles' && openPickerKey === key2 ? renderPickerDropdown(key2, i, 'player2_id', e.player2_id) : ''}
      </div>
    `;
  }).join('');

  renderGroupModeNote();
  renderGroupPreview();
}

function renderPickerBtn(key, selectedPlayer) {
  const isOpen = openPickerKey === key;
  const label = selectedPlayer ? (selectedPlayer.nickname || selectedPlayer.name) : '— Oyuncu seç —';
  return `
    <button class="btn secondary" style="flex: 1; text-align: left; padding: 0.4rem 0.75rem; display: flex; justify-content: space-between; align-items: center;"
            onclick="togglePicker('${key}')">
      <span>${label}</span>
      <span style="opacity: 0.5; font-size: 0.8rem;">${isOpen ? '▴' : '▾'}</span>
    </button>
  `;
}

function renderPickerDropdown(key, entryIndex, field, selectedId) {
  const q = pickerSearch.toLowerCase();
  const filtered = state.players.filter(p =>
    !q || p.name.toLowerCase().includes(q) || (p.nickname || '').toLowerCase().includes(q)
  );
  return `
    <div style="margin: 0.25rem 0 0.25rem 46px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 0.5rem; z-index: 100; position: relative;">
      <input type="text" placeholder="İsim ara…" value="${pickerSearch.replace(/"/g, '&quot;')}"
             style="width: 100%; margin-bottom: 0.4rem; padding: 0.35rem 0.5rem; background: var(--surface); border: 1px solid var(--border); border-radius: 6px; color: var(--text); box-sizing: border-box;"
             autofocus
             oninput="pickerSearch = this.value; renderEntriesDraft()" />
      <div style="max-height: 180px; overflow-y: auto;">
        ${filtered.length === 0
          ? '<div style="color: var(--text-dim); padding: 0.4rem 0.5rem; font-size: 0.88rem;">Sonuç yok</div>'
          : filtered.map(p => `
            <div class="picker-item ${p.id === selectedId ? 'selected' : ''}"
                 onclick="selectPlayerForEntry(${entryIndex}, '${field}', ${p.id})">
              ${p.name}${p.nickname ? ` <span style="opacity: 0.6; font-size: 0.85em;">(${p.nickname})</span>` : ''}
              ${p.id === selectedId ? ' <span style="color: var(--accent);">✓</span>' : ''}
            </div>
          `).join('')
        }
      </div>
    </div>
  `;
}

function togglePicker(key) {
  openPickerKey = (openPickerKey === key) ? null : key;
  pickerSearch = '';
  renderEntriesDraft();
}

function selectPlayerForEntry(entryIndex, field, playerId) {
  updateEntry(entryIndex, field, playerId);
  openPickerKey = null;
  pickerSearch = '';
  renderEntriesDraft();
  renderRoundOverridesPanel();
}

// ---- Sürükle-bırak sıralama ----
function dragStart(e, index) {
  dragSrcIndex = index;
  e.dataTransfer.effectAllowed = 'move';
  e.currentTarget.style.opacity = '0.4';
}
function dragOver(e, index) {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  // Hedef satırı vurgula
  document.querySelectorAll('.entry-row').forEach((r, i) => {
    r.style.borderTop = (i === index && i !== dragSrcIndex) ? '2px solid var(--accent)' : '';
  });
}
function dragDrop(e, targetIndex) {
  e.preventDefault();
  if (dragSrcIndex === null || dragSrcIndex === targetIndex) return;
  // Sıralamayı değiştir
  const moved = entriesDraft.splice(dragSrcIndex, 1)[0];
  entriesDraft.splice(targetIndex, 0, moved);
  dragSrcIndex = null;
  openPickerKey = null;
  renderEntriesDraft();
  renderRoundOverridesPanel();
}
function dragEnd() {
  dragSrcIndex = null;
  document.querySelectorAll('.entry-row').forEach(r => {
    r.style.opacity = '';
    r.style.borderTop = '';
  });
}

function onGameModeChange(val) {
  const fbOpts = document.getElementById('fb-options');
  if (fbOpts) fbOpts.style.display = (val === 'cricket_fb_cezali' || val === 'cricket_fb_karambol') ? '' : 'none';
}

function fbLowLabel(t) {
  if (t.game_mode !== 'cricket_fb_cezali' && t.game_mode !== 'cricket_fb_karambol') return '';
  let inc = true; try { inc = JSON.parse(t.config_json || '{}').include_low !== false; } catch (_) {}
  return inc ? ' (10–11 dahil)' : ' (10–11 hariç)';
}
function modeLabel(mode) {
  return { '501': '501', '701': '701', '1001': '1001', cricket: 'Cricket', cricket_fb_cezali: 'Full Board Cezalı', cricket_fb_karambol: 'Full Board Karambol' }[mode] || mode;
}

// Çift eleme aşamasındaki config.lb_legs'i losers-* round_overrides'a çevirir.
// Elle girilmiş anahtarları ezmez; sadece eksikleri doldurur. config.lb_legs payload'dan temizlenir.
function applyLbLegs(stage) {
  if (!stage || stage.format !== 'double_elim') return stage;
  const lb = stage.config && stage.config.lb_legs;
  const out = { ...stage, config: { ...(stage.config || {}) } };
  delete out.config.lb_legs;
  if (!lb || lb < 1) return out;
  if (!out.config.round_overrides) out.config.round_overrides = {};
  const ovs = out.config.round_overrides;
  for (let r = 1; r <= 40; r++) {
    const key = `losers-${r}`;
    if (!ovs[key]) ovs[key] = { legs: +lb };
    else if (ovs[key].legs == null) ovs[key].legs = +lb;
  }
  return out;
}

// Online kayıt modu: katılımcı listesi zorunlu değil, kayıt alanlarını göster
function toggleRegMode() {
  const on = !!document.getElementById('t-reg-mode')?.checked;
  const panel = document.getElementById('t-reg-panel');
  if (panel) { panel.hidden = !on; panel.style.display = on ? 'grid' : 'none'; }
}
window.toggleRegMode = toggleRegMode;

// ---- Create tournament ----
async function createTournament() {
  const name = document.getElementById('t-name').value.trim();
  const game_mode = document.getElementById('t-mode').value;
  const team_mode = document.getElementById('t-team').value;
  const legs_to_win = +document.getElementById('t-legs').value;
  const sets_to_win = +document.getElementById('t-sets').value;

  if (!name) return toast('Turnuva adı gerekli');

  const regMode = !!document.getElementById('t-reg-mode')?.checked;
  let validEntries = entriesDraft.filter(e => e.player1_id && (team_mode === 'singles' || e.player2_id));
  if (!regMode && validEntries.length < 2) return toast('En az 2 geçerli katılımcı gerekli');

  // Grup aşaması modu: katılımcılar elle gruplara atandıysa, açık grup tanımını
  // (config.groups) motora gönderiyoruz. Grup boyutları serbest/eşitsiz olabilir.
  // Katılımcıları grup sırasına dizip her grubu index dizisi olarak işaretliyoruz.
  const gm = groupModeInfo();
  let explicitGroups = null;
  if (gm.active && !regMode) {
    const buckets = Array.from({ length: gm.groupCount }, () => []);
    const missing = [];
    for (const e of validEntries) {
      if (e.group == null || e.group >= gm.groupCount) missing.push(e);
      else buckets[e.group].push(e);
    }
    if (missing.length) return toast(`${missing.length} katılımcı gruba atanmadı — hepsini bir gruba ata`);
    for (let g = 0; g < gm.groupCount; g++) {
      if (buckets[g].length < 2) {
        return toast(`Grup ${groupLetter(g)} en az 2 oyuncu olmalı (şu an ${buckets[g].length}).`);
      }
    }
    // Grup sırasında diz + config.groups için index dizileri oluştur
    const ordered = [];
    explicitGroups = [];
    for (let g = 0; g < gm.groupCount; g++) {
      const idxs = [];
      for (const e of buckets[g]) { idxs.push(ordered.length); ordered.push({ ...e, seed: null }); }
      explicitGroups.push(idxs);
    }
    validEntries = ordered;
  }

  let game_config_json = null;
  if (game_mode === 'cricket_fb_cezali' || game_mode === 'cricket_fb_karambol') {
    const includeLow = document.getElementById('t-include-low')?.checked !== false;
    game_config_json = JSON.stringify({ include_low: includeLow });
  }

  // Loser braket leg sayısını round_overrides'a yedir (losers-* turlarına).
  // Granular panelde elle girilmiş losers-* anahtarları korunur, kalanlar doldurulur.
  const stagesPayload = stagesDraft.map(s => applyLbLegs(s));

  // Açık grup tanımını ilk aşamaya (round_robin) enjekte et; UI-only group_count'u temizle.
  if (explicitGroups && stagesPayload[0]) {
    const cfg = { ...(stagesPayload[0].config || {}) };
    cfg.groups = explicitGroups;
    delete cfg.group_count;
    stagesPayload[0] = { ...stagesPayload[0], config: cfg };
  }

  const body = {
    name, game_mode, team_mode, legs_to_win, sets_to_win,
    config_json: game_config_json,
    entries: validEntries,
    stages: stagesPayload,
  };
  if (regMode) {
    const v = id => (document.getElementById(id)?.value || '').trim();
    body.registration = {
      event_date: v('t-reg-date') || null,
      reg_deadline: v('t-reg-deadline') ? (v('t-reg-deadline') + (v('t-reg-deadline-time') ? 'T' + v('t-reg-deadline-time') : '')) : null,
      checkin_time: v('t-reg-checkin-time') || null,
      capacity: v('t-reg-capacity') || null,
      checkin_enabled: !!document.getElementById('t-reg-checkin')?.checked,
      stats_to_profile: !!document.getElementById('t-reg-stats')?.checked,
    };
  }

  const res = await api.post('/api/tournaments', body);
  if (res.error) return toast('Hata: ' + res.error);
  toast(regMode ? 'Turnuva oluşturuldu — online kayda açık' : 'Turnuva oluşturuldu');
  const regBox = document.getElementById('t-reg-mode');
  if (regBox && regBox.checked) { regBox.checked = false; toggleRegMode(); }
  // Reset drafts and jump to tournaments tab
  entriesDraft = [{ player1_id: null, player2_id: null, seed: null }];
  stagesDraft = [{ format: 'single_elim', qualifier_count: null, config: {} }];
  roundOverridesEnabled = false;
  const ovToggle = document.getElementById('round-override-toggle');
  if (ovToggle) ovToggle.checked = false;
  const ovPanel = document.getElementById('round-overrides-panel');
  if (ovPanel) { ovPanel.hidden = true; ovPanel.innerHTML = ''; }
  document.getElementById('t-name').value = '';
  document.querySelector('.tab-link[data-tab="tournaments"]').click();
}

// ---- Tournament controls ----
// Ekim 2026: Başlatma iki adım — (1) "Braketi Kur" (tabletlere gitmez), (2) "Tabletlere Gönder".
function tourHold(t) {
  try { return !!(t.config_json && JSON.parse(t.config_json).dispatch_hold); } catch (_) { return false; }
}
// Hiç gerçek maç bitmemiş mi? (BYE'lar sayılmaz). Atış kontrolünü sunucu ayrıca yapar.
function tourUnplayed(t) {
  return !(t.matches || []).some(m => m.status === 'finished' && m.entry1_id && m.entry2_id);
}

// Turnuva özeti + uyarılar (Braketi Kur / Tabletlere Gönder onay penceresinde)
function tourSummaryHtml(t) {
  const legsTxt = `Best of ${t.legs_to_win * 2 - 1} leg` + (t.sets_to_win > 1 ? ` · Best of ${t.sets_to_win * 2 - 1} set` : '');
  const st0 = (t.stages || [])[0];
  let cfg = {}; try { cfg = st0 && st0.config_json ? JSON.parse(st0.config_json) : {}; } catch (_) {}
  const fmtName = { single_elim: 'Tek eleme', double_elim: 'Çift eleme', round_robin: 'Round robin' }[st0?.format] || (st0?.format || '-');
  const ov = cfg.round_overrides || {};
  const ovKeys = Object.keys(ov);
  // losers-* aynı değerdeyse tek satırda topla (lb_legs 1..40 tüm turları doldurur)
  const _ovFmt = o => `${o.legs ? 'ilk ' + o.legs + ' leg' : ''}${o.sets ? ' / ' + o.sets + ' set' : ''}`;
  const _lbKeys = ovKeys.filter(k => k.startsWith('losers-'));
  const _lbVals = new Set(_lbKeys.map(k => _ovFmt(ov[k])));
  if (_lbKeys.length > 1 && _lbVals.size === 1) {
    const rest = ovKeys.filter(k => !k.startsWith('losers-')).map(k => `${k.startsWith('final-') ? 'Final' : k}: ${_ovFmt(ov[k])}`);
    rest.push(`Loser braket: ${[..._lbVals][0]}`);
    ovKeys.length = 0; var _ovCompact = rest.join(', ');
  }
  const ovTxt = (typeof _ovCompact === 'string') ? _ovCompact : ovKeys.length ? ovKeys.map(k => `${k}: ${ov[k].legs ? 'ilk ' + ov[k].legs + ' leg' : ''}${ov[k].sets ? ' / ' + ov[k].sets + ' set' : ''}`).join(', ') : 'yok (hepsi varsayılan)';
  const seeded = (t.entries || []).filter(e => e.seed != null && e.seed !== '').length;
  const boards = (state.boards || []).filter(b => b.tournament_id === t.id).length;
  const warn = [];
  if (boards === 0) warn.push('Bu turnuvaya atanmış board yok — maçlar tabletlere düşmez.');
  if (st0?.format !== 'round_robin' && seeded === 0) warn.push('Hiç seri başı atanmamış.');
  if ((t.entries || []).length < 2) warn.push('En az 2 katılımcı gerekli.');
  return `<div style="text-align:left;font-size:0.92rem;line-height:1.6;white-space:normal;">
    <div><b>${t.name}</b></div>
    <div>👥 ${(t.entries || []).length} katılımcı · ${modeLabel(t.game_mode)}${fbLowLabel(t)} · ${fmtName}</div>
    <div>🎯 ${legsTxt}</div>
    <div>📐 Tur bazında leg: ${ovTxt}</div>
    <div>🌱 Seri başı: ${seeded ? seeded + ' oyuncu' : 'yok'}</div>
    <div>📟 Board: ${boards}</div>
    ${warn.length ? `<div style="margin-top:0.6rem;padding:0.5rem 0.7rem;border-radius:8px;background:rgba(255,190,0,0.12);border:1px solid #ffbe00;">${warn.map(w => '⚠️ ' + w).join('<br>')}</div>` : ''}
  </div>`;
}

async function startTournament(id) {
  const t = state.tournaments.find(x => x.id === id);
  if (!t) return;
  const msg = `${tourSummaryHtml(t)}<div style="margin-top:0.8rem;font-size:0.88rem;color:var(--text-dim);white-space:normal;">Braket kurulacak ama <b>tabletlere gönderilmeyecek</b>. Kontrol edip "Tabletlere Gönder" ile başlatırsın; hata varsa "Taslağa Geri Dön" ile düzeltebilirsin.</div>`;
  const ok = await showOrgConfirm(msg, '🧱 Braketi Kur', 'İptal');
  if (!ok) return;
  const res = await api.post(`/api/tournaments/${id}/start`, { hold: true });
  if (res.error) return toast('Hata: ' + res.error);
  toast('Braket kuruldu — tabletlere henüz gönderilmedi');
}

async function dispatchTournament(id) {
  const t = state.tournaments.find(x => x.id === id);
  if (!t) return;
  const msg = `${tourSummaryHtml(t)}<div style="margin-top:0.8rem;font-weight:700;white-space:normal;">Maçlar tabletlere gönderilsin ve turnuva başlasın mı?</div>`;
  const ok = await showOrgConfirm(msg, '📤 Tabletlere Gönder – Başlat', 'İptal');
  if (!ok) return;
  const res = await api.post(`/api/tournaments/${id}/dispatch`, {});
  if (res.error) return toast('Hata: ' + res.error);
  toast('Turnuva başladı — maçlar tabletlere gönderildi');
}

async function revertTournamentToDraft(id) {
  const chk = await api.get(`/api/tournaments/${id}/revert-check`);
  if (chk && chk.error && !chk.ok) return toast(chk.error);
  const ok = await showOrgConfirm(
    'Turnuva taslağa geri alınsın mı?\n\nKurulan braket ve tüm maçlar silinir, tabletler bekleme ekranına döner. Katılımcılar, kayıtlar ve ayarlar korunur. Düzeltmeleri yapıp yeniden "Braketi Kur" diyebilirsin.',
    '↩ Taslağa Dön', 'İptal');
  if (!ok) return;
  const res = await api.post(`/api/tournaments/${id}/revert-to-draft`, {});
  if (res.error) return toast('Hata: ' + res.error);
  toast('Turnuva taslağa alındı');
}

// Etkinlik / Kayıt ayarları modalı (Dilim D) — ayrı tabloda saklanır, tournaments'a dokunmaz
async function showEventSettings(id) {
  const t = state.tournaments.find(x => x.id === id);
  if (!t) return;
  let s = {};
  try {
    const r = await api.get('/api/tournaments/' + id + '/event-settings');
    s = (r && r.settings) || {};
  } catch (e) { /* ayar yoksa boş başla */ }

  const v = (x) => (x == null ? '' : String(x).replace(/"/g, '&quot;'));
  const chk = (x) => (x ? 'checked' : '');
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;overflow:auto;';
  overlay.innerHTML = `
    <div style="background:var(--surface);border-radius:16px;padding:2rem;max-width:520px;width:100%;position:relative;max-height:90vh;overflow:auto;">
      <button onclick="this.closest('[style*=fixed]').remove()" style="position:absolute;top:1rem;right:1rem;background:none;border:none;color:var(--text-dim);font-size:1.5rem;cursor:pointer;line-height:1;">×</button>
      <h3 style="margin-bottom:0.4rem;">🎫 Etkinlik / Kayıt Ayarları</h3>
      <div style="color:var(--text-dim);font-size:0.85rem;margin-bottom:1.25rem;">${v(t.name)}</div>

      <label style="display:flex;align-items:center;gap:0.6rem;margin-bottom:0.6rem;cursor:pointer;">
        <input type="checkbox" id="es-reg" ${chk(s.reg_enabled)} style="width:auto;margin:0;" />
        <span><strong>Online kayıt</strong> — katılımcılar kendi hesaplarıyla kayıt olabilir</span>
      </label>
      <label style="display:flex;align-items:center;gap:0.6rem;margin-bottom:0.6rem;cursor:pointer;">
        <input type="checkbox" id="es-checkin" ${chk(s.checkin_enabled)} style="width:auto;margin:0;" />
        <span><strong>Check-in</strong> — turnuva günü yüz yüze giriş onayı</span>
      </label>
      <label style="display:flex;align-items:center;gap:0.6rem;margin-bottom:1.1rem;cursor:pointer;">
        <input type="checkbox" id="es-stats" ${chk(s.stats_to_profile)} style="width:auto;margin:0;" />
        <span><strong>İstatistik tutulsun</strong> — maç istatistikleri katılımcı profiline işlensin</span>
      </label>

      <div id="es-extra">
        <label>Kategori</label>
        <input id="es-category" type="text" placeholder="Örn. Erkekler, Kadınlar, Veteran" value="${v(s.category)}" style="width:100%;margin-bottom:0.75rem;box-sizing:border-box;" />

        <div style="display:flex;gap:0.75rem;">
          <div style="flex:1;">
            <label>Etkinlik tarihi</label>
            <input id="es-event-date" type="date" value="${v(s.event_date)}" style="width:100%;margin-bottom:0.75rem;box-sizing:border-box;" />
          </div>
          <div style="flex:1;">
            <label>Kontenjan</label>
            <input id="es-capacity" type="number" min="0" placeholder="Sınırsız" value="${v(s.capacity)}" style="width:100%;margin-bottom:0.75rem;box-sizing:border-box;" />
          </div>
        </div>

        <div style="display:flex;gap:0.75rem;">
          <div style="flex:1;">
            <label>Son kayıt tarihi</label>
            <input id="es-reg-deadline" type="date" value="${v(s.reg_deadline).slice(0, 10)}" style="width:100%;margin-bottom:0.75rem;box-sizing:border-box;" />
          </div>
          <div style="flex:1;">
            <label>Son kayıt saati</label>
            <input id="es-reg-deadline-time" type="time" value="${v(s.reg_deadline).slice(11, 16)}" style="width:100%;margin-bottom:0.75rem;box-sizing:border-box;" />
          </div>
          <div style="flex:1;">
            <label>Check-in saati</label>
            <input id="es-checkin-time" type="time" value="${v(s.checkin_time)}" style="width:100%;margin-bottom:0.75rem;box-sizing:border-box;" />
          </div>
        </div>

        <label>Açıklama</label>
        <textarea id="es-description" rows="3" placeholder="Etkinlik hakkında kısa bilgi…" style="width:100%;margin-bottom:1rem;box-sizing:border-box;">${v(s.description)}</textarea>
      </div>

      <div style="display:flex;gap:0.75rem;justify-content:flex-end;">
        <button id="es-cancel" style="padding:0.65rem 1.25rem;border-radius:8px;border:1px solid var(--border);background:var(--surface-2);color:var(--text);cursor:pointer;">İptal</button>
        <button id="es-save" style="padding:0.65rem 1.25rem;border-radius:8px;border:none;background:var(--accent);color:#000;font-weight:700;cursor:pointer;">Kaydet</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector('#es-cancel').onclick = close;
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.querySelector('#es-save').onclick = async () => {
    const body = {
      reg_enabled: overlay.querySelector('#es-reg').checked,
      checkin_enabled: overlay.querySelector('#es-checkin').checked,
      stats_to_profile: overlay.querySelector('#es-stats').checked,
      category: overlay.querySelector('#es-category').value,
      capacity: overlay.querySelector('#es-capacity').value,
      reg_deadline: (() => {
        const d = overlay.querySelector('#es-reg-deadline').value;
        const tm = overlay.querySelector('#es-reg-deadline-time').value;
        return d ? (tm ? d + 'T' + tm : d) : '';
      })(),
      checkin_time: overlay.querySelector('#es-checkin-time').value,
      event_date: overlay.querySelector('#es-event-date').value,
      description: overlay.querySelector('#es-description').value,
    };
    try {
      await api.put('/api/tournaments/' + id + '/event-settings', body);
      toast('Etkinlik ayarları kaydedildi');
      close();
    } catch (e) { toast('Kaydedilemedi: ' + (e.message || e)); }
  };
}

// Draft turnuva katılımcı listesi — çıkarma (dummy/yanlış katılımcı temizleme)
function showParticipants(id) {
  const t = state.tournaments.find(x => x.id === id);
  if (!t || t.status !== 'draft') return;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const entries = [...t.entries].sort((a, b) => a.slot - b.slot);
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;overflow:auto;';
  const rows = entries.map(e => `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:0.6rem;padding:0.5rem 0;border-bottom:1px solid var(--border);">
      <span><strong>${esc(entryLabel(e))}</strong></span>
      <button class="icon danger" data-eid="${e.id}" title="Çıkar">×</button>
    </div>`).join('');
  overlay.innerHTML = `
    <div style="background:var(--surface);border-radius:16px;padding:2rem;max-width:460px;width:100%;position:relative;max-height:90vh;overflow:auto;">
      <button onclick="this.closest('[style*=fixed]').remove()" style="position:absolute;top:1rem;right:1rem;background:none;border:none;color:var(--text-dim);font-size:1.5rem;cursor:pointer;line-height:1;">×</button>
      <h3 style="margin-bottom:0.3rem;">👥 Katılımcılar — ${esc(t.name)}</h3>
      <div style="color:var(--text-dim);font-size:0.85rem;margin-bottom:1rem;">${entries.length} katılımcı. Çıkarmak için × tıklayın.</div>
      <div id="pp-list">${rows || '<div style="color:var(--text-dim);">Katılımcı yok.</div>'}</div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.querySelectorAll('button[data-eid]').forEach(btn => {
    btn.onclick = async () => {
      if (!await showOrgConfirm('Bu katılımcı turnuvadan çıkarılsın mı?', 'Çıkar', 'İptal')) return;
      try {
        await api.del(`/api/tournaments/${id}/entries/${btn.dataset.eid}`);
        close();
        // online kayıttan gelen biriyse kaydı 'registered'a döner; state socket ile tazelenir
      } catch (e) { toast(e.message || 'Çıkarılamadı'); }
    };
  });
}

// Hükmen (gelmedi) sonuçlarını listele, seçileni geri aç
function showReopenWalkover(id) {
  const t = state.tournaments.find(x => x.id === id);
  if (!t) return;
  const nm = (eid) => { const e = t.entries.find(x => x.id === eid); return e ? entryLabel(e) : '—'; };
  const rows = t.matches.filter(m => m.is_walkover && m.status === 'finished')
    .sort((a, b) => (b.round - a.round) || (a.match_index - b.match_index))
    .map(m => {
      const loser = m.entry1_id === m.winner_entry_id ? m.entry2_id : m.entry1_id;
      return `<div style="display:flex;justify-content:space-between;align-items:center;gap:0.6rem;padding:0.5rem 0;border-bottom:1px solid var(--border);">
        <span><b>${nm(m.winner_entry_id)}</b> hükmen kazandı — <span style="color:var(--text-dim)">${nm(loser)} "gelmedi"</span>
        <span style="color:var(--text-dim);font-size:0.8rem"> · ${m.bracket} R${m.round}</span></span>
        <button class="secondary" data-mid="${m.id}">↩ Geri Al</button></div>`;
    }).join('');
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;';
  overlay.innerHTML = `<div style="background:var(--surface);border-radius:16px;padding:1.5rem;max-width:620px;width:100%;max-height:90vh;overflow:auto;">
    <h3 style="margin-bottom:0.3rem">↩ Hükmen Sonuç Geri Al — ${t.name.replace(/</g,'&lt;')}</h3>
    <p style="color:var(--text-dim);font-size:0.85rem;margin-bottom:0.8rem">Geri alınan maç yeniden oynanmak üzere boş bir board'a düşer. Kazananın sonraki maçı başladıysa geri alınamaz.</p>
    ${rows}
    <div style="text-align:right;margin-top:0.8rem"><button class="secondary" data-act="close">Kapat</button></div></div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
  overlay.querySelector('[data-act="close"]').onclick = close;
  overlay.querySelectorAll('button[data-mid]').forEach(btn => {
    btn.onclick = async () => {
      if (!await showOrgConfirm('Bu hükmen sonuç geri alınsın ve maç yeniden oynansın mı?', 'Geri Al', 'Vazgeç')) return;
      const res = await api.post(`/api/matches/${btn.dataset.mid}/reopen`, {});
      if (res && res.error) return toast('Hata: ' + res.error);
      toast('Maç yeniden açıldı ✓');
      close();
    };
  });
}
window.showReopenWalkover = showReopenWalkover;

// Taslak turnuvada tur bazında leg/set — sihirbazdaki panelin aynısı, gerçek katılımcı sayısıyla
function showRoundOvEditor(id) {
  const t = state.tournaments.find(x => x.id === id);
  if (!t || t.status !== 'draft') return;
  const stages = [...(t.stages || [])].sort((a, b) => a.stage_index - b.stage_index);
  const work = {};
  stages.forEach(st => {
    let cfg = {}; try { cfg = st.config_json ? JSON.parse(st.config_json) : {}; } catch (_) {}
    work[st.stage_index] = JSON.parse(JSON.stringify(cfg.round_overrides || {}));
  });
  const fmtName = f => f === 'single_elim' ? 'Tek eleme' : f === 'double_elim' ? 'Çift eleme' : 'Round-robin';
  const sections = stages.map((st, i) => {
    const ec = i === 0 ? t.entries.length : (+(stages[i - 1].qualifier_count) || 0);
    const rounds = _roundsForStage(st.format, ec);
    const rows = rounds.map(rd => {
      const cur = work[st.stage_index][rd.key] || {};
      return `<div class="row" style="gap:0.5rem;margin-bottom:0.4rem;align-items:center;">
        <span style="flex:1;color:var(--text-dim);">${rd.label}</span>
        <label style="display:flex;align-items:center;gap:0.3rem;font-size:0.85rem;"><span style="color:var(--text-dim)">Leg</span>
          <input type="number" min="1" placeholder="${t.legs_to_win}" value="${cur.legs ?? ''}" style="width:70px" data-si="${st.stage_index}" data-k="${rd.key}" data-f="legs" /></label>
        <label style="display:flex;align-items:center;gap:0.3rem;font-size:0.85rem;"><span style="color:var(--text-dim)">Set</span>
          <input type="number" min="1" placeholder="${t.sets_to_win}" value="${cur.sets ?? ''}" style="width:70px" data-si="${st.stage_index}" data-k="${rd.key}" data-f="sets" /></label>
      </div>`;
    }).join('');
    return `<div class="card" style="margin-bottom:0.6rem;padding:0.7rem;">
      <strong style="display:block;margin-bottom:0.5rem;">Aşama ${i + 1} — ${fmtName(st.format)}${ec ? ` (${ec} katılımcı)` : ''}</strong>
      ${rows || '<p style="color:var(--text-dim);font-size:0.85rem;margin:0">Bu aşamanın turları katılımcı sayısı belli olunca listelenir.</p>'}</div>`;
  }).join('');
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;overflow:auto;';
  overlay.innerHTML = `<div style="background:var(--surface);border-radius:16px;padding:1.5rem;max-width:560px;width:100%;max-height:90vh;overflow:auto;">
      <h3 style="margin-bottom:0.3rem;">🎯 Tur Leg'leri — ${t.name.replace(/</g, '&lt;')}</h3>
      <div style="color:var(--text-dim);font-size:0.85rem;margin-bottom:0.8rem;">Boş bırakılan turlar turnuvanın varsayılan leg/set değerini kullanır.</div>
      ${sections}
      <div style="display:flex;justify-content:flex-end;gap:0.5rem;margin-top:0.8rem;">
        <button class="secondary" data-act="close">Vazgeç</button><button data-act="save">Kaydet</button></div></div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
  overlay.querySelector('[data-act="close"]').onclick = close;
  overlay.querySelector('[data-act="save"]').onclick = async () => {
    overlay.querySelectorAll('input[data-k]').forEach(inp => {
      const o = work[inp.dataset.si]; const k = inp.dataset.k; const f = inp.dataset.f;
      if (!o[k]) o[k] = {};
      const n = +inp.value;
      if (n >= 1) o[k][f] = n; else delete o[k][f];
      if (!o[k].legs && !o[k].sets) delete o[k];
    });
    const res = await api.put(`/api/tournaments/${id}/round-overrides`, { overrides: work });
    if (res && res.error) return toast('Hata: ' + res.error);
    toast('Tur leg\'leri kaydedildi');
    close();
  };
}
window.showRoundOvEditor = showRoundOvEditor;

// Taslak RR turnuvasında grupları sonradan kur (online kayıt onayı sonrası)
function showGroupEditor(id) {
  const t = state.tournaments.find(x => x.id === id);
  if (!t || t.status !== 'draft') return;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const entries = [...t.entries].sort((a, b) => a.slot - b.slot);
  let cfg = {}; try { cfg = t.stages[0].config_json ? JSON.parse(t.stages[0].config_json) : {}; } catch (_) {}
  // Mevcut atama: entryId -> grup index
  const assign = new Map();
  let count = 2;
  if (Array.isArray(cfg.groups_entry_ids) && cfg.groups_entry_ids.length) {
    count = cfg.groups_entry_ids.length;
    cfg.groups_entry_ids.forEach((g, gi) => g.forEach(eid => assign.set(eid, gi)));
  } else if (Array.isArray(cfg.groups) && cfg.groups.length) {
    count = cfg.groups.length;
    cfg.groups.forEach((g, gi) => g.forEach(i => entries[i] && assign.set(entries[i].id, gi)));
  } else if (cfg.group_size >= 2) {
    count = Math.max(2, Math.ceil(entries.length / cfg.group_size));
  }
  let dragId = null;

  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;overflow:auto;';
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  const chip = (e) => `<div class="grp-chip" draggable="true" data-eid="${e.id}"
      style="display:flex;align-items:center;gap:0.4rem;cursor:grab;background:var(--surface);border:1px solid var(--border);border-radius:7px;padding:0.35rem 0.5rem;font-size:0.9rem;user-select:none;">
      <span style="opacity:.45">⠿</span> ${esc(entryLabel(e))}</div>`;
  const box = (title, list, g, ok) => `<div class="grp-box" data-g="${g}"
      style="border:1px solid ${ok ? 'var(--accent)' : 'var(--border)'};border-radius:10px;padding:0.5rem 0.6rem;min-width:150px;flex:1;background:var(--surface-2);min-height:70px;">
      <div style="font-weight:600;display:flex;justify-content:space-between;margin-bottom:0.4rem;"><span>${title}</span><span style="font-size:0.82rem;color:var(--text-dim)">${list.length}</span></div>
      <div style="display:flex;flex-direction:column;gap:0.3rem;">${list.length ? list.map(chip).join('') : '<div style="color:var(--text-dim);font-size:0.82rem">buraya sürükle</div>'}</div></div>`;

  function render() {
    const groups = Array.from({ length: count }, () => []);
    const un = [];
    entries.forEach(e => { const g = assign.get(e.id); (g != null && g < count ? groups[g] : un).push(e); });
    const bad = groups.filter(g => g.length < 2).length;
    const ready = !un.length && !bad;
    overlay.innerHTML = `
      <div style="background:var(--surface);border-radius:16px;padding:1.5rem;max-width:1000px;width:100%;position:relative;max-height:92vh;overflow:auto;">
        <button data-act="close" style="position:absolute;top:1rem;right:1rem;background:none;border:none;color:var(--text-dim);font-size:1.5rem;cursor:pointer;">×</button>
        <h3 style="margin-bottom:0.3rem;">🧩 Grupları Düzenle — ${esc(t.name)}</h3>
        <div style="color:var(--text-dim);font-size:0.85rem;margin-bottom:0.8rem;">${entries.length} katılımcı. İsimleri sürükleyip gruplara bırak. Her grupta en az 2 oyuncu olmalı.</div>
        <div style="display:flex;gap:0.5rem;align-items:center;flex-wrap:wrap;margin-bottom:0.8rem;">
          <label style="margin:0">Grup sayısı</label>
          <input type="number" data-act="count" min="2" max="${Math.floor(entries.length / 2)}" value="${count}" style="width:80px;margin:0;" />
          <button class="secondary" data-act="fill">Sırayla dağıt</button>
          <button class="secondary" data-act="shuffle">🎲 Kura ile dağıt</button>
          <button class="secondary" data-act="clear">Temizle</button>
        </div>
        <div style="display:flex;gap:0.6rem;flex-wrap:wrap;">
          ${box('Atanmamış', un, -1, false)}
          ${groups.map((g, i) => box('Grup ' + groupLetter(i), g, i, g.length >= 2)).join('')}
        </div>
        ${!ready ? `<div style="color:#e0a020;font-size:0.85rem;margin-top:0.6rem;">⚠️ ${un.length ? un.length + ' katılımcı atanmadı' : bad + ' grupta 2\'den az oyuncu var'}.</div>` : ''}
        <div style="display:flex;justify-content:flex-end;gap:0.5rem;margin-top:1rem;">
          <button class="secondary" data-act="close">Vazgeç</button>
          <button data-act="save" ${ready ? '' : 'disabled'}>Kaydet</button>
        </div>
      </div>`;
    overlay.querySelectorAll('[data-act="close"]').forEach(b => b.onclick = close);
    overlay.querySelector('[data-act="count"]').onchange = (ev) => {
      const n = Math.max(2, Math.min(Math.floor(entries.length / 2), +ev.target.value || 2));
      count = n; render();
    };
    const distribute = (list) => { list.forEach((e, i) => assign.set(e.id, i % count)); render(); };
    overlay.querySelector('[data-act="fill"]').onclick = () => {
      assign.clear();
      const per = Math.ceil(entries.length / count);
      entries.forEach((e, i) => assign.set(e.id, Math.min(count - 1, Math.floor(i / per))));
      render();
    };
    overlay.querySelector('[data-act="shuffle"]').onclick = () => {
      const a = entries.slice();
      for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
      assign.clear(); distribute(a);
    };
    overlay.querySelector('[data-act="clear"]').onclick = () => { assign.clear(); render(); };
    overlay.querySelectorAll('.grp-chip').forEach(c => {
      c.ondragstart = (ev) => { dragId = +c.dataset.eid; ev.dataTransfer.effectAllowed = 'move'; };
    });
    overlay.querySelectorAll('.grp-box').forEach(b => {
      b.ondragover = (ev) => { ev.preventDefault(); b.style.outline = '2px dashed var(--accent)'; };
      b.ondragleave = () => { b.style.outline = ''; };
      b.ondrop = (ev) => {
        ev.preventDefault();
        if (dragId == null) return;
        const g = +b.dataset.g;
        if (g < 0) assign.delete(dragId); else assign.set(dragId, g);
        dragId = null; render();
      };
    });
    overlay.querySelector('[data-act="save"]').onclick = async () => {
      const out = Array.from({ length: count }, () => []);
      entries.forEach(e => out[assign.get(e.id)].push(e.id));
      const res = await api.put(`/api/tournaments/${id}/groups`, { groups: out });
      if (res && res.error) return toast('Hata: ' + res.error);
      toast('Gruplar kaydedildi');
      close();
    };
  }
  render();
}
window.showGroupEditor = showGroupEditor;

// Kayıt yönetimi modalı (Dilim F) — check-in + Confirm (motora aktarım)
const REG_STATUS_TR = {
  registered: 'Kayıtlı', waitlisted: 'Yedek', checked_in: 'Giriş yapıldı',
  confirmed: 'Onaylı', withdrawn: 'İptal', no_show: 'Gelmedi',
};
async function showRegistrations(id) {
  const t = state.tournaments.find(x => x.id === id);
  if (!t) return;
  let data = { registrations: [], settings: null };
  try { data = await api.get('/api/tournaments/' + id + '/registrations'); } catch (e) {}
  const es = data.settings || {};
  const checkin = !!es.checkin_enabled;
  const regs = data.registrations || [];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;overflow:auto;';

  function rowHtml(r) {
    const name = esc(r.user_name || (r.user_email || '').split('@')[0] || ('Oyuncu ' + r.user_id));
    let actions = '';
    if (r.status === 'confirmed') {
      actions = '<span style="color:#2563eb;font-weight:700;">✓ Onaylı</span>';
    } else if (r.status === 'withdrawn' || r.status === 'no_show') {
      actions = `<button class="secondary" data-act="registered" data-id="${r.id}" style="padding:0.3rem 0.7rem;">Geri al</button>`;
    } else {
      if (checkin && r.status !== 'checked_in') actions += `<button class="primary" data-act="checked_in" data-id="${r.id}" style="padding:0.3rem 0.7rem;">Giriş</button>`;
      if (checkin && r.status === 'checked_in') actions += `<button class="secondary" data-act="no_show" data-id="${r.id}" style="padding:0.3rem 0.7rem;">Gelmedi</button>`;
      if (!checkin) actions += `<button class="secondary" data-act="no_show" data-id="${r.id}" style="padding:0.3rem 0.7rem;">Gelmedi</button>`;
    }
    return `<div style="display:flex;align-items:center;justify-content:space-between;gap:0.6rem;padding:0.5rem 0;border-bottom:1px solid var(--border);">
      <div><strong>${name}</strong> <span style="color:var(--text-dim);font-size:0.82rem;">· ${REG_STATUS_TR[r.status] || r.status}</span></div>
      <div style="display:flex;gap:0.35rem;">${actions}</div>
    </div>`;
  }

  const active = regs.filter(r => ['registered','checked_in','confirmed'].includes(r.status));
  const waitlist = regs.filter(r => r.status === 'waitlisted');
  const other = regs.filter(r => ['withdrawn','no_show'].includes(r.status));
  const eligibleCount = regs.filter(r => r.player_id == null && (checkin ? r.status === 'checked_in' : ['registered','checked_in'].includes(r.status))).length;

  overlay.innerHTML = `
    <div style="background:var(--surface);border-radius:16px;padding:2rem;max-width:560px;width:100%;position:relative;max-height:90vh;overflow:auto;">
      <button onclick="this.closest('[style*=fixed]').remove()" style="position:absolute;top:1rem;right:1rem;background:none;border:none;color:var(--text-dim);font-size:1.5rem;cursor:pointer;line-height:1;">×</button>
      <h3 style="margin-bottom:0.3rem;">📋 Kayıtlar — ${esc(t.name)}</h3>
      <div style="color:var(--text-dim);font-size:0.85rem;margin-bottom:1rem;">
        ${es.reg_enabled ? '' : '⚠️ Online kayıt kapalı — "🎫 Etkinlik"ten açın.'}
        ${checkin ? 'Check-in açık: yalnızca "Giriş yapıldı" olanlar aktarılır.' : 'Check-in kapalı: "Kayıtlı" olanlar aktarılır.'}
      </div>

      <h4 style="margin:0.5rem 0 0.25rem;font-size:0.85rem;color:var(--text-dim);">Asıl Liste (${active.length})</h4>
      <div id="rg-active">${active.length ? active.map(rowHtml).join('') : '<div style="color:var(--text-dim);padding:0.5rem 0;">Kayıt yok.</div>'}</div>

      ${waitlist.length ? `<h4 style="margin:1rem 0 0.25rem;font-size:0.85rem;color:var(--text-dim);">Yedek Liste (${waitlist.length})</h4><div id="rg-wait">${waitlist.map(rowHtml).join('')}</div>` : ''}
      ${other.length ? `<h4 style="margin:1rem 0 0.25rem;font-size:0.85rem;color:var(--text-dim);">İptal / Gelmedi (${other.length})</h4><div id="rg-other">${other.map(rowHtml).join('')}</div>` : ''}

      <div style="display:flex;gap:0.75rem;justify-content:flex-end;align-items:center;margin-top:1.5rem;">
        <span style="color:var(--text-dim);font-size:0.85rem;">${eligibleCount} katılımcı aktarılacak</span>
        <button id="rg-confirm" ${eligibleCount ? '' : 'disabled'} style="padding:0.65rem 1.25rem;border-radius:8px;border:none;background:#22c55e;color:#000;font-weight:700;cursor:${eligibleCount ? 'pointer' : 'default'};opacity:${eligibleCount ? '1' : '0.5'};">✓ Katılımcıları Onayla</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  overlay.querySelectorAll('button[data-act]').forEach(btn => {
    btn.onclick = async () => {
      try {
        const r = await api.post(`/api/tournaments/${id}/registrations/${btn.dataset.id}/status`, { status: btn.dataset.act });
        if (r && r.error) { toast('Hata: ' + r.error); return; }
        close(); showRegistrations(id); // yeniden yükle
      } catch (e) { toast(e.message || 'İşlem başarısız'); }
    };
  });
  const confirmBtn = overlay.querySelector('#rg-confirm');
  if (confirmBtn && eligibleCount) {
    confirmBtn.onclick = async () => {
      if (!await showOrgConfirm(`${eligibleCount} katılımcı turnuvaya aktarılacak. Devam edilsin mi?`, 'Onayla', 'İptal')) return;
      try {
        const r = await api.post(`/api/tournaments/${id}/confirm`, {});
        if (r && r.error) { toast('Hata: ' + r.error); return; }
        toast(`${r.transferred} katılımcı aktarıldı`);
        close();
        // state, server'ın scheduleBroadcast'i ile socket üzerinden tazelenir
      } catch (e) { toast(e.message || 'Aktarım başarısız'); }
    };
  }
}

function showOrgConfirm(message, okLabel = 'Evet', cancelLabel = 'İptal') {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;';
    overlay.innerHTML = `
      <div style="background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:clamp(1rem,4vw,2rem);max-width:420px;width:100%;max-height:calc(100dvh - 2rem);max-height:calc(100vh - 2rem);display:flex;flex-direction:column;">
        <div style="font-size:1rem;line-height:1.5;margin-bottom:1.2rem;white-space:pre-line;overflow-y:auto;flex:1 1 auto;min-height:0;-webkit-overflow-scrolling:touch;">${message}</div>
        <div style="display:flex;gap:0.75rem;justify-content:flex-end;flex-shrink:0;flex-wrap:wrap;">
          <button id="oc-no" style="padding:0.65rem 1.25rem;border-radius:8px;border:1px solid var(--border);background:var(--surface-2);color:var(--text);font-size:0.95rem;cursor:pointer;">${cancelLabel}</button>
          <button id="oc-yes" style="padding:0.65rem 1.25rem;border-radius:8px;border:none;background:var(--accent);color:#000;font-size:0.95rem;font-weight:700;cursor:pointer;">${okLabel}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const close = (val) => { overlay.remove(); resolve(val); };
    overlay.querySelector('#oc-yes').onclick = () => close(true);
    overlay.querySelector('#oc-no').onclick = () => close(false);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(false); });
  });
}
// Turnuva ayarları modalı (sadece draft)
function showTournamentSettings(id) {
  const t = state.tournaments.find(x => x.id === id);
  if (!t || t.status !== 'draft') return;

  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;';
  overlay.innerHTML = `
    <div style="background:var(--surface);border-radius:16px;padding:2rem;max-width:480px;width:100%;position:relative;">
      <button onclick="this.closest('[style*=fixed]').remove()" style="position:absolute;top:1rem;right:1rem;background:none;border:none;color:var(--text-dim);font-size:1.5rem;cursor:pointer;line-height:1;">×</button>
      <h3 style="margin-bottom:1.25rem;">⚙️ Turnuva Ayarları</h3>

      <label>Turnuva adı</label>
      <input id="ts-name" type="text" value="${t.name.replace(/"/g, '&quot;')}" style="width:100%;margin-bottom:0.75rem;box-sizing:border-box;" />

      <label>Oyun modu</label>
      <select id="ts-mode" style="width:100%;margin-bottom:0.75rem;">
        <option value="501" ${t.game_mode === '501' ? 'selected' : ''}>501</option>
        <option value="701" ${t.game_mode === '701' ? 'selected' : ''}>701</option>
        <option value="1001" ${t.game_mode === '1001' ? 'selected' : ''}>1001</option>
        <option value="cricket" ${t.game_mode === 'cricket' ? 'selected' : ''}>Cricket</option>
        <option value="cricket_fb_cezali" ${t.game_mode === 'cricket_fb_cezali' ? 'selected' : ''}>Cricket Full Board Cezalı</option>
        <option value="cricket_fb_karambol" ${t.game_mode === 'cricket_fb_karambol' ? 'selected' : ''}>Cricket Full Board Karambol</option>
      </select>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.75rem;margin-bottom:1.25rem;">
        <div>
          <label>Leg sayısı (bo)</label>
          <input id="ts-legs" type="number" min="1" max="11" value="${t.legs_to_win}" style="width:100%;box-sizing:border-box;" />
        </div>
        <div>
          <label>Set sayısı (bo)</label>
          <input id="ts-sets" type="number" min="1" max="7" value="${t.sets_to_win}" style="width:100%;box-sizing:border-box;" />
        </div>
      </div>

      <div style="display:flex;gap:0.75rem;justify-content:flex-end;">
        <button class="btn secondary" onclick="this.closest('[style*=fixed]').remove()">İptal</button>
        <button class="btn primary" onclick="saveTournamentSettings(${id}, this)">Kaydet</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
}

async function saveTournamentSettings(id, btn) {
  const overlay = btn.closest('[style*=fixed]');
  const name = document.getElementById('ts-name').value.trim();
  const game_mode = document.getElementById('ts-mode').value;
  const legs_to_win = +document.getElementById('ts-legs').value;
  const sets_to_win = +document.getElementById('ts-sets').value;
  if (!name) return toast('Turnuva adı boş olamaz');
  const res = await api.patch(`/api/tournaments/${id}`, { name, game_mode, legs_to_win, sets_to_win });
  if (res.error) return toast('Hata: ' + res.error);
  toast('Ayarlar kaydedildi');
  overlay?.remove();
}

// Turnuva bitirilmeye hazır mı? Running + tüm maçlar finished
function canFinishTournament(t) {
  if (t.status !== 'running') return false;
  const playable = t.matches.filter(m => m.entry1_id && m.entry2_id);
  return playable.length > 0 && playable.every(m => m.status === 'finished');
}

// Turnuva istatistik modalı
function showTournamentStats(id) {
  const t = state.tournaments.find(x => x.id === id);
  if (!t) return;
  const report = t.report || [];

  // db.js zaten doğru sıralar (matches_won → legs_won → avg); burada kopyala
  const sorted = [...report];

  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;';
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  overlay.innerHTML = `
    <div onclick="event.stopPropagation()" style="background:var(--surface);border-radius:16px;padding:2rem;max-width:700px;width:100%;max-height:90vh;overflow-y:auto;position:relative;">
      <button id="org-stats-close" style="position:absolute;top:1rem;right:1rem;background:none;border:none;color:var(--text-dim);font-size:1.5rem;cursor:pointer;line-height:1;">×</button>
      <h2 style="margin-bottom:0.25rem;">🏆 ${t.name}</h2>
      <div style="color:var(--text-dim);font-size:0.9rem;margin-bottom:1.5rem;">Turnuva istatistikleri</div>

      ${sorted.length === 0 ? '<div style="color:var(--text-dim);">İstatistik bulunamadı.</div>' : `
        <table style="width:100%;border-collapse:collapse;font-size:0.9rem;">
          <thead>
            <tr style="color:var(--text-dim);font-size:0.78rem;text-transform:uppercase;letter-spacing:0.05em;border-bottom:1px solid var(--border);">
              <th style="text-align:left;padding:0.5rem 0.25rem;">#</th>
              <th style="text-align:left;padding:0.5rem 0.25rem;">Oyuncu</th>
              <th style="text-align:right;padding:0.5rem 0.25rem;">Maç G/O</th>
              <th style="text-align:right;padding:0.5rem 0.25rem;">Leg</th>
              <th style="text-align:right;padding:0.5rem 0.25rem;">3-Ok Ort.</th>
              <th style="text-align:right;padding:0.5rem 0.25rem;">180</th>
              <th style="text-align:right;padding:0.5rem 0.25rem;">Best CO</th>
            </tr>
          </thead>
          <tbody>
            ${sorted.map((r, idx) => `
              <tr style="border-bottom:1px solid var(--border);${idx === 0 ? 'color:var(--accent);font-weight:700;' : ''}">
                <td style="padding:0.6rem 0.25rem;">${idx + 1}</td>
                <td style="padding:0.6rem 0.25rem;">${idx === 0 ? '🏆 ' : ''}${r.label || '?'}</td>
                <td style="text-align:right;padding:0.6rem 0.25rem;">${r.matches_won || 0} / ${r.matches_played || 0}</td>
                <td style="text-align:right;padding:0.6rem 0.25rem;">${r.legs_won || 0}</td>
                <td style="text-align:right;padding:0.6rem 0.25rem;">${r.average_3dart ? (+r.average_3dart).toFixed(2) : '—'}</td>
                <td style="text-align:right;padding:0.6rem 0.25rem;">${r.one_eighty || 0}</td>
                <td style="text-align:right;padding:0.6rem 0.25rem;">${r.best_checkout || '—'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      `}

      <div style="margin-top:1.5rem;display:flex;gap:0.75rem;justify-content:flex-end;">
        <button class="btn secondary" onclick="this.closest('[style]').remove()">Kapat</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  // Close button + Esc
  const closeIt = () => overlay.remove();
  overlay.querySelector('#org-stats-close').onclick = closeIt;
  const escHandler = (e) => { if (e.key === 'Escape') { closeIt(); document.removeEventListener('keydown', escHandler); } };
  document.addEventListener('keydown', escHandler);
}

async function deleteTournament(id) {
  if (!await showOrgConfirm('Turnuva silinsin mi?\nTüm maçlar ve skorlar kaybolur.', 'Sil', 'İptal')) return;
  await api.del('/api/tournaments/' + id);
}

async function hideFromPublic(id, btn) {
  if (!await showOrgConfirm('Bu turnuva izleyici listesinden kaldırılsın mı?', 'Kaldır', 'İptal')) return;
  await api.patch('/api/tournaments/' + id + '/hide-public', {});
  if (btn) btn.remove();
  toast('İzleyici listesinden kaldırıldı.');
}

// ---- Performans raporu ----
async function loadReport(tournamentId) {
  try {
    const res = await fetch('/api/tournaments/' + tournamentId + '/report').then(r => r.json());
    if (res.error) return toast('Hata: ' + res.error);
    reportsCache[tournamentId] = res.report || [];
    renderReport(tournamentId);
  } catch (e) {
    toast('Rapor yüklenemedi: ' + e.message);
  }
}

function toggleReport(tournamentId) {
  const host = document.getElementById('report-' + tournamentId);
  if (!host) return;
  if (host.hidden) {
    host.hidden = false;
    if (!reportsCache[tournamentId]) loadReport(tournamentId);
  } else {
    host.hidden = true;
  }
}

function renderReport(tournamentId) {
  const host = document.getElementById('report-' + tournamentId);
  if (!host) return;
  const rows = reportsCache[tournamentId] || [];
  if (!rows.length) {
    host.innerHTML = '<div class="empty">Henüz istatistik yok — maçlar oynandıkça dolar.</div>';
    return;
  }
  host.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>#</th>
          <th>Oyuncu</th>
          <th title="Oynanan maç">M</th>
          <th title="Kazanılan maç">G</th>
          <th title="Kazanılan leg">Leg</th>
          <th title="3-dart ortalama">Ort.</th>
          <th title="Bitirilen leg başına dart">Dart/Leg</th>
          <th title="100-139">100+</th>
          <th title="140-179">140+</th>
          <th>180</th>
          <th title="100 ve üzeri bitiş">High Out</th>
          <th title="En iyi checkout">En İyi CO</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map((r, i) => `
          <tr>
            <td>${i + 1}</td>
            <td><strong>${escapeHtml(r.label || '?')}</strong></td>
            <td>${r.matches_played || 0}</td>
            <td>${r.matches_won || 0}</td>
            <td>${r.legs_won || 0}</td>
            <td><strong>${(r.average_3dart || 0).toFixed(2)}</strong></td>
            <td>${r.darts_per_leg ? r.darts_per_leg.toFixed(1) : '—'}</td>
            <td>${r.tons || 0}</td>
            <td>${r.ton_plus || 0}</td>
            <td>${r.one_eighty || 0}</td>
            <td>${r.high_outs || 0}</td>
            <td>${r.best_checkout || '—'}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// ---- Render ----
function render() {
  bracketResetTabs(); // braket sekme id'leri her render'da aynı sırayla üretilsin (seçim hatırlansın)
  renderPlayers();
  renderBoards();
  renderStagesWizard();
  renderStagesDraft();
  renderEntriesDraft();
  renderRoundOverridesPanel();
  renderTournaments();
  renderPastTournaments();
  maybeFocusTournament();
}

// Lig/sezon detay sayfasindan gelinince ?focus=ID parametresi varsa
// once dogru sekmeye gec, sonra o turnuvaya scroll + kisaca highlight.
// Sadece bir kez calistirilir.
let _focusDone = false;
function maybeFocusTournament() {
  if (_focusDone) return;
  const u = new URL(window.location.href);
  const fid = parseInt(u.searchParams.get('focus'), 10);
  if (!fid) { _focusDone = true; return; }
  const el = document.getElementById('tournament-' + fid);
  if (!el) return; // state henuz yuklenmediyse bir sonraki render'da dene
  _focusDone = true;

  // Hangi sekmedeyiz? (aktif vs gecmis) → ona gore tab-link click et
  const inPast = !!el.closest('#past-tournament-list');
  const targetTab = inPast ? 'past-tournaments' : 'tournaments';
  const tabLink = document.querySelector(`.tab-link[data-tab="${targetTab}"]`);
  if (tabLink) tabLink.click();

  // Tab gecisi gizli flag'i kaldirinca, scroll target'i artik gorunur olur
  setTimeout(() => {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.style.transition = 'box-shadow 0.4s';
    el.style.boxShadow = '0 0 0 3px var(--accent, #f59e0b)';
    setTimeout(() => { el.style.boxShadow = ''; }, 2000);
  }, 120);
}

// Base legs/sets değiştiğinde override paneli yenilensin (placeholder güncellemesi için)
document.addEventListener('DOMContentLoaded', () => {
  ['t-legs', 't-sets', 't-team'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('input', renderRoundOverridesPanel);
  });
});
function renderPlayers() {
  document.getElementById('player-count').textContent = state.players.length;
  const list = document.getElementById('player-list');
  const bulkBar = document.getElementById('player-bulk-bar');
  if (!state.players.length) {
    list.innerHTML = '<div class="empty">Henüz oyuncu yok</div>';
    if (bulkBar) bulkBar.style.display = 'none';
    return;
  }
  if (bulkBar) bulkBar.style.display = 'flex';
  // Canlı turnuva yayını (socket 'state') her atışta render() tetikler; aşağıdaki
  // innerHTML yeniden çizimi seçili kutuları siler. Çizimden önce seçimi sakla,
  // sonra geri işaretle ki ikinci turnuva kurarken tikler kaybolmasın.
  const prevSelected = new Set(
    [...document.querySelectorAll('.player-check:checked')].map(c => c.value)
  );
  list.innerHTML = state.players.map(p => {
    const warn = playerDeleteWarnings[p.id];
    return `
    <li>
      <span style="display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap;">
        <input type="checkbox" class="player-check" value="${p.id}" onchange="updatePlayerSelection()" />
        <span><strong>${p.name}</strong>${p.nickname ? ` <span style="color: var(--text-dim);">(${p.nickname})</span>` : ''}</span>
        ${warn ? `<span class="player-warn" style="color: #2ecc71; font-size: 0.82rem;">⚠ ${warn}</span>` : ''}
      </span>
      <button class="icon danger" onclick="deletePlayer(${p.id})">Sil</button>
    </li>`;
  }).join('');
  // Yeniden çizimden sonra önceki seçimi geri yükle
  if (prevSelected.size) {
    document.querySelectorAll('.player-check').forEach(c => {
      if (prevSelected.has(c.value)) c.checked = true;
    });
  }
  updatePlayerSelection();
}

// Seçili oyuncu kutucuklarını oku, sayaç + buton durumunu güncelle
function updatePlayerSelection() {
  const checks = [...document.querySelectorAll('.player-check')];
  const selected = checks.filter(c => c.checked);
  const countEl = document.getElementById('player-selected-count');
  const delBtn = document.getElementById('player-bulk-del');
  const selectAll = document.getElementById('player-select-all');
  if (countEl) countEl.textContent = `${selected.length} seçili`;
  if (delBtn) delBtn.disabled = selected.length === 0;
  if (selectAll) selectAll.checked = checks.length > 0 && selected.length === checks.length;
}

function toggleSelectAllPlayers(checked) {
  document.querySelectorAll('.player-check').forEach(c => { c.checked = checked; });
  updatePlayerSelection();
}

async function deleteSelectedPlayers() {
  const ids = [...document.querySelectorAll('.player-check')].filter(c => c.checked).map(c => +c.value);
  if (!ids.length) return;
  if (!await showOrgConfirm(`${ids.length} oyuncu silinsin mi?`, 'Sil', 'İptal')) return;
  let deleted = 0, failed = 0;
  for (const id of ids) {
    try {
      const res = await api.del('/api/players/' + id);
      if (res && res.error) {
        playerDeleteWarnings[id] = res.error;
        failed++;
      } else {
        delete playerDeleteWarnings[id];
        deleted++;
      }
    } catch (e) { failed++; }
  }
  renderPlayers();
  if (failed) toast(`${deleted} silindi, ${failed} silinemedi (aktif turnuvada)`);
  else toast(`${deleted} oyuncu silindi`);
}

function renderBoards() {
  document.getElementById('board-count').textContent = state.boards.length;
  const host = document.getElementById('board-list');

  // Add Board form'undaki turnuva dropdown'unu doldur (aktif turnuvalar)
  const tSel = document.getElementById('board-tournament');
  if (tSel) {
    const activeTours = state.tournaments.filter(t => t.status !== 'finished');
    const currentVal = tSel.value;
    tSel.innerHTML = '<option value="">— Genel (her turnuva) —</option>'
      + activeTours.map(t => `<option value="${t.id}">${t.name}</option>`).join('');
    if (currentVal) tSel.value = currentVal;
  }

  if (!state.boards.length) {
    host.innerHTML = '<div class="empty">Henüz board yok</div>';
    return;
  }

  // Turnuvaya göre grupla
  const tourMap = new Map();
  for (const t of state.tournaments) tourMap.set(t.id, t);
  const groups = new Map(); // key: tournament_id veya 'general'
  for (const b of state.boards) {
    const key = b.tournament_id || 'general';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(b);
  }

  // Sıralama: önce aktif turnuvalar (id'ye göre), sonra finish olmuş, sonra Genel en sonda
  const orderedKeys = [];
  for (const t of state.tournaments) {
    if (groups.has(t.id) && t.status !== 'finished') orderedKeys.push(t.id);
  }
  for (const t of state.tournaments) {
    if (groups.has(t.id) && t.status === 'finished') orderedKeys.push(t.id);
  }
  if (groups.has('general')) orderedKeys.push('general');

  const activeTours = state.tournaments.filter(t => t.status !== 'finished');
  const tourOptions = (selectedId) =>
    `<option value=""${selectedId == null ? ' selected' : ''}>— Atanmamış (maç almaz) —</option>` +
    activeTours.map(t => `<option value="${t.id}"${selectedId === t.id ? ' selected' : ''}>${t.name}</option>`).join('');

  host.innerHTML = orderedKeys.map(k => {
    const groupBoards = groups.get(k);
    const isUnassigned = (k === 'general');
    const groupName = isUnassigned
      ? '⚠️ Atanmamış (maç almaz)'
      : (tourMap.get(k)?.name || `Turnuva #${k}`);
    const groupBg = isUnassigned
      ? 'background: rgba(245, 158, 11, 0.12); border: 1px solid rgba(245, 158, 11, 0.35);'
      : 'background: var(--surface-2);';
    const groupNote = isUnassigned
      ? `<div style="font-size: 0.78rem; color: var(--text-dim); margin-top: 0.2rem; font-weight: 400;">
           Bu boardlar hiçbir turnuvaya atanmadığı için maç almaz. Aşağıdan bir turnuva seçin.
         </div>`
      : '';
    const cards = groupBoards.map(b => `
      <div class="card" style="margin: 0;${isUnassigned ? ' border-color: rgba(245, 158, 11, 0.4);' : ''}">
        <div class="row between">
          <h3 style="margin: 0;">${b.name}</h3>
          <span class="chip ${b.status === 'busy' ? 'live' : (isUnassigned ? '' : 'success')}" ${isUnassigned ? 'style="background: rgba(245, 158, 11, 0.2); color: #f59e0b;"' : ''}>
            ${b.status === 'busy' ? 'MEŞGUL' : (isUnassigned ? 'PASİF' : 'BOŞ')}
          </span>
        </div>
        <div style="margin-top: 0.75rem; color: var(--text-dim); font-size: 0.88rem;">
          ${b.currentMatch
            ? `Aktif: ${entryLabel(b.currentMatch.entry1)} vs ${entryLabel(b.currentMatch.entry2)}`
            : (isUnassigned ? 'Atanmamış — maç almaz' : 'Boşta bekliyor')}
        </div>
        <div class="row" style="margin-top: 0.75rem; gap: 0.5rem; flex-wrap: wrap;">
          <select onchange="changeBoardTournament(${b.id}, this.value)" style="flex: 1; min-width: 140px; padding: 0.45rem; font-size: 0.82rem;${isUnassigned ? ' border-color: #f59e0b;' : ''}">
            ${tourOptions(b.tournament_id)}
          </select>
          <a class="btn secondary" href="/board.html?id=${b.id}" target="_blank" style="font-size: 0.85rem;">Tablet ↗</a>
          <button class="icon danger" onclick="deleteBoard(${b.id})">Sil</button>
        </div>
      </div>
    `).join('');
    return `
      <div style="margin-bottom: 1.25rem;">
        <h4 style="margin: 0 0 0.6rem 0; padding: 0.4rem 0.75rem; ${groupBg} border-radius: 6px; font-size: 0.95rem;">
          ${groupName} <span style="color: var(--text-dim); font-weight: 400; font-size: 0.85rem;">(${groupBoards.length})</span>
          ${groupNote}
        </h4>
        <div class="grid cols-3">${cards}</div>
      </div>`;
  }).join('');
}

function renderTournaments() {
  const host = document.getElementById('tournament-list');
  const active = state.tournaments.filter(t => t.status !== 'finished');
  if (!active.length) {
    host.innerHTML = '<div class="empty">Aktif turnuva yok. "Yeni Turnuva" sekmesinden oluşturabilirsin.</div>';
    return;
  }
  host.innerHTML = active.map(t => renderTournament(t)).join('');
  fitBrackets();
}

function renderPastTournaments() {
  const host = document.getElementById('past-tournament-list');
  if (!host) return;
  const finished = state.tournaments.filter(t => t.status === 'finished');
  if (!finished.length) {
    host.innerHTML = '<div class="empty">Henüz tamamlanmış turnuva yok.</div>';
    return;
  }
  host.innerHTML = finished.map(t => renderTournament(t)).join('');
  fitBrackets();
}

function renderTournament(t) {
  if (t.light) return renderLightTournament(t);
  const hold = t.status === 'running' && tourHold(t);
  const stage = t.status === 'draft' ? 0 : hold ? 1 : t.status === 'running' ? 2 : 3;
  const badge = ['<span class="ov2-badge b-draft">TASLAK</span>', '<span class="ov2-badge b-hold">BEKLEMEDE</span>',
    '<span class="ov2-badge b-live">CANLI</span>', '<span class="ov2-badge b-done">BİTTİ</span>'][stage];
  const st0 = (t.stages || [])[0];
  const fmt = { single_elim: 'Tek eleme', double_elim: 'Çift eleme', round_robin: 'Round robin' }[st0?.format] || '';
  // Panel ile aynı sayım: BYE ile bitenler hariç tüm maçlar
  const playable = (t.matches || []).filter(m => (m.entry1_id && m.entry2_id) || m.status !== 'finished');
  const done = playable.filter(m => m.status === 'finished').length;
  const nBoards = (state.boards || []).filter(b => b.tournament_id === t.id).length;
  const champ = t.status === 'finished' ? (() => {
    const fm = (t.matches || []).filter(m => m.bracket === 'final' && m.status === 'finished').sort((x, y) => (y.is_reset_final || 0) - (x.is_reset_final || 0))[0];
    const w = fm && (fm.winner_entry_id === fm.entry1_id ? fm.entry1 : fm.entry2);
    return w ? ' · 🏆 ' + escapeHtml(entryLabel(w)) : '';
  })() : '';
  const meta = [modeLabel(t.game_mode), fmt, t.team_mode === 'singles' ? null : 'Çiftli',
    `Bo${t.legs_to_win * 2 - 1}${t.sets_to_win > 1 ? ` · ${t.sets_to_win * 2 - 1} set` : ''}`,
    `${t.entries.length} katılımcı`, t.status !== 'draft' && nBoards ? `${nBoards} board` : null,
    stage === 2 ? `${done}/${playable.length} maç bitti` : null].filter(Boolean).join(' · ') + champ;

  // Aşamaya göre TEK ana buton
  let primary = '';
  if (stage === 0) primary = `<button class="ov2-btn primary" onclick="startTournament(${t.id})">🧱 Braketi Kur</button>`;
  else if (stage === 1) primary = `<button class="ov2-btn primary" onclick="dispatchTournament(${t.id})">📤 Tabletlere Gönder</button>`;
  else if (canFinishTournament(t)) primary = `<button class="ov2-btn primary" style="background:#22c55e;color:#000" onclick="showTournamentStats(${t.id})">🏆 Turnuvayı Bitir</button>`;
  else if (stage === 2) primary = `<button class="ov2-btn primary" onclick="openDashboard(${t.id})">📟 Kontrol Paneli</button>`;
  else primary = `<button class="ov2-btn ghost" onclick="toggleReport(${t.id})">🏆 Sonuçlar</button>`;

  // ⋯ menüsü — gruplu
  const it = (label, fn, show = true, cls = '') => show ? `<div class="ov2-it ${cls}" onclick="ov2CloseMenus();${fn}">${label}</div>` : '';
  const grp = (title, items) => items.join('') ? `<div class="ov2-grp">${title}</div>${items.join('')}` : '';
  const D = t.status === 'draft', R = t.status === 'running';
  const isRR = st0 && st0.format === 'round_robin';
  const groups = [
    grp('Hazırlık', [
      it('⚙️ Ayarlar', `showTournamentSettings(${t.id})`, D),
      it(`👥 Katılımcılar (${t.entries.length})`, `showParticipants(${t.id})`, D && t.entries.length),
      it('📋 Kayıtlar & check-in', `showRegistrations(${t.id})`, D),
      it('🔀 Eşleşmeler / kura', `showMatchEditModal(${t.id})`, D && t.entries.length >= 2),
      it("🎯 Tur leg'leri", `showRoundOvEditor(${t.id})`, D && t.entries.length >= 2),
      it('🧩 Grupları düzenle', `showGroupEditor(${t.id})`, D && t.entries.length >= 4 && isRR),
    ]),
    grp('Turnuva', [
      it('📟 Kontrol Paneli', `openDashboard(${t.id})`, R && (stage === 1 || canFinishTournament(t))),
      it('📊 Rapor', `toggleReport(${t.id})`, !D && stage !== 3),
    ]),
    grp('Paylaş', [
      it('🔗 İzleyici linki', `openTournamentShareModal(${t.id})`, !D),
      it('🖨️ Braket PDF', `printTournamentBracket(${t.id})`, !D),
      it('🎫 Etkinlik ayarları', `showEventSettings(${t.id})`),
      it('👁 Listeden kaldır', `hideFromPublic(${t.id}, this)`, t.status === 'finished' && !t.hidden_from_public),
    ]),
    grp('Düzeltme', [
      it('↩ Taslağa geri dön', `revertTournamentToDraft(${t.id})`, R && tourUnplayed(t)),
      it('↩ Hükmen geri al', `showReopenWalkover(${t.id})`, R && (t.matches || []).some(m => m.is_walkover && m.status === 'finished')),
    ]),
  ].filter(Boolean).join('<hr>');
  const menu = `${groups}<hr>${it('🗑 Turnuvayı sil', `deleteTournament(${t.id})`, true, 'danger')}`;

  const steps = [0, 1, 2, 3].map(i => `<span class="${i <= stage ? 'on' : ''}"></span>`).join('');
  return `
    <div class="card ov2-card" id="tournament-${t.id}">
      <div class="ov2-head">
        <div style="min-width:0">
          <div class="ov2-title">${escapeHtml(t.name)} ${badge}</div>
          <div class="ov2-meta">${meta}</div>
          <div class="ov2-steps">${steps}</div>
          <div class="ov2-steplbl"><span>Taslak</span><span>Kuruldu</span><span>Canlı</span><span>Bitti</span></div>
        </div>
        <div class="ov2-actions">
          ${primary}
          <div class="ov2-menuwrap">
            <button class="ov2-btn ghost ov2-more" title="Diğer işlemler" onclick="ov2ToggleMenu(event, ${t.id})">⋯</button>
            <div class="ov2-menu" id="ov2-menu-${t.id}" hidden>${menu}</div>
          </div>
        </div>
      </div>
      ${hold ? `<div class="ov2-note">⏸ Braket kuruldu, tabletlere henüz gitmedi. Hata varsa ⋯ → Taslağa geri dön.</div>` : ''}

      ${(() => {
        const gf = pendingResetFinal(t);
        if (!gf) return '';
        const dl = gf.legs_to_win || t.legs_to_win || 2;
        return `
          <div style="margin-top:0.9rem;padding:0.85rem 1rem;border:1px solid var(--accent);border-radius:10px;background:rgba(255,56,96,0.08);display:flex;align-items:center;gap:0.9rem;flex-wrap:wrap;">
            <div style="flex:1;min-width:220px;font-size:0.9rem;line-height:1.45;">
              🔄 <strong>Belirleyici (reset) maçı gerekiyor.</strong><br>
              Grand Final'i alt taraftan (LB) gelen oyuncu kazandı — iki oyuncu da 1'er mağlubiyetle eşit. Şampiyon için son bir maç oynanmalı.
            </div>
            <button class="btn" style="background:var(--accent);color:#fff;font-weight:700;white-space:nowrap;"
              onclick="showResetFinalModal(${t.id}, ${gf.id}, ${dl})">🔄 Reset Maçını Oluştur</button>
          </div>
        `;
      })()}

      ${t.stages.map((s, si) => renderStage(t, s, si)).join('')}

      ${t.status !== 'draft' ? `
        <div id="report-${t.id}" hidden style="margin-top: 1rem;">
          <h4 style="color: var(--text-dim); font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 0.5rem;">
            📊 Oyuncu performans raporu
          </h4>
          <div class="empty">Yükleniyor…</div>
        </div>
      ` : ''}
    </div>
  `;
}

// Braket PDF (yatay A4, 32'lik dilim sayfaları) — pdf-print.js
async function printTournamentBracket(tid) {
  let t = state.tournaments.find(x => x.id === tid);
  if (t && t.light) { if (!(await ensureFullTournament(tid))) return; t = state.tournaments.find(x => x.id === tid); render(); }
  if (!t) return;
  const elim = t.stages.find(s => s.format !== 'round_robin');
  const stage = elim || t.stages[0];
  if (!stage) return;
  const matches = t.matches.filter(m => m.stage_id === stage.id);
  window.printBracket(
    { title: t.name, subtitle: `${modeLabel(t.game_mode)} · ${t.entries.length} katılımcı`, format: stage.format },
    matches);
}
window.printTournamentBracket = printTournamentBracket;

// ── İzleyici paylaşım linki (gizli token) — lig/sezondaki ile aynı mantık ──
async function openTournamentShareModal(tid) {
  const t = state.tournaments.find(x => x.id === tid);
  if (!t) { toast('Turnuva bulunamadı'); return; }
  const overlay = document.createElement('div');
  overlay.className = 'share-modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem';
  overlay.innerHTML = `
    <div style="background:var(--surface);border:1px solid var(--border);border-radius:14px;max-width:520px;width:100%;padding:1.4rem 1.5rem">
      <h3 style="margin:0 0 0.4rem">🔗 İzleyici Linki</h3>
      <p style="color:var(--text-dim);font-size:0.88rem;margin:0 0 1rem;line-height:1.5">
        Bu gizli link ile <strong>üyelik gerektirmeden</strong> braket ve klasman izlenebilir.
        Sadece linki bilenler görür. İstediğin zaman kapatabilirsin — eski link çalışmaz.
      </p>
      <div id="tshare-body"><p style="color:var(--text-dim)">Yükleniyor…</p></div>
      <div style="text-align:right;margin-top:1rem">
        <button class="secondary" id="tshare-close" style="font-size:0.85rem;padding:0.4rem 0.9rem">Kapat</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.querySelector('#tshare-close').onclick = close;
  await renderTournamentShareBody(tid, overlay);
}
window.openTournamentShareModal = openTournamentShareModal;

async function renderTournamentShareBody(tid, overlay) {
  const body = overlay.querySelector('#tshare-body');
  const res = await api.post(`/api/tournaments/${tid}/share`, {});
  if (res && res.error) { body.innerHTML = `<p style="color:#ef4444">Hata: ${escapeHtml(res.error)}</p>`; return; }
  const link = `${window.location.origin}/viewer.html?t=${res.token}`;
  body.innerHTML = `
    <label style="font-size:0.78rem;color:var(--text-dim);text-transform:uppercase;letter-spacing:0.05em">Paylaşım Linki</label>
    <div style="display:flex;gap:0.5rem;margin-top:0.35rem">
      <input id="tshare-link-input" type="text" readonly value="${escapeHtml(link)}"
        style="flex:1;min-width:0;padding:0.55rem 0.7rem;background:var(--bg);border:1px solid var(--border);border-radius:8px;color:var(--text);font-size:0.85rem" />
      <button class="primary" id="tshare-copy" style="font-size:0.85rem;padding:0.5rem 0.9rem;white-space:nowrap">Kopyala</button>
    </div>
    <div style="display:flex;gap:0.6rem;margin-top:1rem;align-items:center;flex-wrap:wrap">
      <a href="${escapeHtml(link)}" target="_blank" rel="noopener" style="color:var(--accent-2);font-size:0.85rem;text-decoration:none">↗ Önizle</a>
      <button id="tshare-revoke" style="margin-left:auto;font-size:0.82rem;padding:0.4rem 0.8rem;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.35);color:#f87171;border-radius:7px;cursor:pointer">Paylaşımı Kapat</button>
    </div>`;
  const input = body.querySelector('#tshare-link-input');
  body.querySelector('#tshare-copy').onclick = () => {
    const done = (ok) => toast(ok ? 'Link kopyalandı ✓' : 'Kopyalanamadı');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(link).then(() => done(true)).catch(() => { input.select(); done(document.execCommand && document.execCommand('copy')); });
    } else { input.select(); done(document.execCommand && document.execCommand('copy')); }
  };
  body.querySelector('#tshare-revoke').onclick = async () => {
    if (!confirm('Paylaşımı kapat? Mevcut link artık çalışmaz.')) return;
    const r = await api.del(`/api/tournaments/${tid}/share`);
    if (r && r.error) { toast('Hata: ' + r.error); return; }
    toast('Paylaşım kapatıldı');
    body.innerHTML = `<p style="color:var(--text-dim);font-size:0.9rem">Paylaşım kapalı. Yeniden açmak için aşağıdaki butona bas.</p>
      <button class="primary" id="tshare-reopen" style="font-size:0.85rem;padding:0.5rem 0.9rem;margin-top:0.5rem">🔗 Yeni Link Oluştur</button>`;
    body.querySelector('#tshare-reopen').onclick = () => renderTournamentShareBody(tid, overlay);
  };
}

function renderStage(t, stage, index) {
  const stageMatches = t.matches.filter(m => m.stage_id === stage.id);
  const formatL = formatLabel(stage.format);

  if (stageMatches.length === 0) {
    return `<div style="margin-top: 1rem; padding: 0.8rem; background: var(--bg-2); border-radius: 8px; color: var(--text-dim); font-size: 0.88rem;">
      Aşama ${index + 1}: ${formatL} — turnuva başlayınca maçlar oluşturulacak
    </div>`;
  }

  // Build bracket view
  if (stage.format === 'round_robin') {
    return renderRRStage(t, stage, stageMatches);
  }
  return renderElimStage(stage, stageMatches);
}



function renderElimStage(stage, matches) {
  const rounds = {};
  for (const m of matches) {
    const key = `${m.bracket}-${m.round}`;
    (rounds[key] = rounds[key] || []).push(m);
  }
  const sortKeys = (keys) => keys.sort((a, b) => {
    const [ba, ra] = a.split('-'); const [bb, rb] = b.split('-');
    const order = { winners: 0, losers: 1, final: 2 };
    // `|| 99` kullanma — winners=0 falsy olur, Final sola kaçar. `??` ile düzelt.
    return ((order[ba] ?? 99) - (order[bb] ?? 99)) || (+ra - +rb);
  });

  const allKeys = sortKeys(Object.keys(rounds));
  const isDoubleElim = stage.format === 'double_elim';

  // Çift elemede WB, LB ve Final gruplarını ayır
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
        <div style="margin-bottom: 0.75rem;">
          <div style="font-size: 0.72rem; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 0.35rem; padding: 0.2rem 0.4rem; background: var(--bg-2); border-radius: 4px; display: inline-block;">${sectionLabel}</div>
          ${bracketHTML}
        </div>
      `;
    };

    return `
      <div style="margin-top: 1rem;">
        <h4 style="color: var(--text-dim); font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 0.75rem;">
          ${formatLabel(stage.format)} — Aşama ${stage.stage_index + 1}
        </h4>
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
    <div style="margin-top: 1rem;">
      <h4 style="color: var(--text-dim); font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 0.5rem;">
        ${formatLabel(stage.format)} — Aşama ${stage.stage_index + 1}
      </h4>
      ${renderBracketWithTabs(columns, '')}
    </div>
  `;
}

function renderBracketMatch(m) {
  const cls = m.status === 'live' ? 'live' : m.status === 'finished' ? 'finished' : '';
  const label1 = entryLabel(m.entry1);
  const label2 = entryLabel(m.entry2);
  const s1 = m.p1_sets > 0 || m.p2_sets > 0 ? `${m.p1_sets} (${m.p1_legs})` : `${m.p1_legs}`;
  const s2 = m.p1_sets > 0 || m.p2_sets > 0 ? `${m.p2_sets} (${m.p2_legs})` : `${m.p2_legs}`;
  const w1 = m.winner_entry_id && m.winner_entry_id === m.entry1_id;
  const w2 = m.winner_entry_id && m.winner_entry_id === m.entry2_id;
  const matchNum = m.match_index != null ? `<span style="font-size:0.68rem;color:var(--text-dim);float:right;opacity:0.7;">#${m.match_index + 1}</span>` : '';
  const resetBadge = m.is_reset_final ? `<span style="font-size:0.68rem;color:var(--warn);margin-left:4px;">RESET</span>` : '';
  return `
    <div class="bracket-match ${cls}">
      <div style="font-size:0.68rem;color:var(--text-dim);padding:0.15rem 0.4rem 0;display:flex;justify-content:space-between;">
        <span>${resetBadge}</span>${matchNum}
      </div>
      <div class="slot ${w1 ? 'winner' : ''}">
        <span>${label1}</span>
        <span class="score">${m.entry1_id ? s1 : ''}</span>
      </div>
      <div class="slot ${w2 ? 'winner' : ''}">
        <span>${label2}</span>
        <span class="score">${m.entry2_id ? s2 : ''}</span>
      </div>
    </div>
  `;
}

function renderRRStage(t, stage, matches) {
  const hasGroups = matches.some(m => m.group_index != null);
  const allFinished = matches.length > 0 && matches.every(m => m.status === 'finished');
  const nextStage = (t.stages || []).find(x => x.stage_index === stage.stage_index + 1);
  const nextStarted = nextStage && (t.matches || []).some(m => m.stage_id === nextStage.id);
  const canAdvance = allFinished && nextStage && !nextStarted;

  const qCount = stage.qualifier_count || null;
  const groupCount = hasGroups ? new Set(matches.map(m => m.group_index)).size : 1;
  const baseAdv = qCount ? Math.floor(qCount / groupCount) : 2;
  const remAdv = qCount ? (qCount - baseAdv * groupCount) : 0;
  const avg3Map = t.avg3ByEntry || {};

  // Elle seçim modu: grup bitti, üst tur başlamadı, kota belli.
  const selecting = canAdvance && hasGroups && qCount;

  const byGroup = hasGroups ? computeRRStandingsByGroup(matches, avg3Map) : null;
  const gis = byGroup ? Object.keys(byGroup).map(Number).sort((a, b) => a - b) : [];
  const defaultSet = selecting ? defaultQualifierSet(byGroup, gis, qCount) : new Set();

  let advanceInfo = '';
  if (nextStage) {
    advanceInfo = qCount
      ? (remAdv > 0
          ? `Her gruptan ilk ${baseAdv} (${baseAdv * groupCount}) + en iyi ${remAdv} (${baseAdv + 1}.'ler) = <strong>${qCount}</strong> oyuncu üst tura`
          : `Her gruptan ilk ${baseAdv} = <strong>${qCount}</strong> oyuncu üst tura`)
      : `Her gruptan ilk ${baseAdv} üst tura`;
  }

  // Standings blok(lar)ı
  let standingsHtml;
  if (hasGroups) {
    const selCol = selecting ? '<th title="Üst tura çıksın mı?">✓</th>' : '';
    standingsHtml = `<div class="grid cols-2" style="gap:0.75rem;">` + gis.map(gi => {
      const rows = byGroup[gi];
      return `
        <div>
          <h5 style="margin:0 0 0.35rem;color:var(--accent-2);font-size:0.85rem;">${String.fromCharCode(65 + gi)} Grubu</h5>
          <table class="standings-table">
            <thead><tr>${selCol}<th>#</th><th>Oyuncu</th><th title="Galibiyet">G</th><th title="Mağlubiyet">M</th><th title="Alınan leg">Leg</th><th title="3-ok ortalaması">3DA</th><th>P</th></tr></thead>
            <tbody>
              ${rows.length === 0 ? `<tr><td colspan="${selecting ? 8 : 7}" class="empty">—</td></tr>` :
                rows.map((r, i) => {
                  const cls = i < baseAdv ? 'style="background:rgba(34,197,94,0.14);"'
                            : (i === baseAdv && remAdv > 0) ? 'style="background:rgba(234,179,8,0.12);"' : '';
                  const badge = i < baseAdv ? ' ✅' : (i === baseAdv && remAdv > 0) ? ' ⭐' : '';
                  const sel = selecting
                    ? `<td><input type="checkbox" class="qsel-${t.id}" data-entry="${r.entryId}" ${defaultSet.has(r.entryId) ? 'checked' : ''} onchange="updateQualCounter(${t.id}, ${qCount})"></td>`
                    : '';
                  return `<tr ${cls}>
                    ${sel}
                    <td>${i + 1}</td>
                    <td>${entryLabelById(r.entryId)}${badge}</td>
                    <td>${r.W}</td><td>${r.L}</td>
                    <td>${r.legsFor}</td>
                    <td>${r.avg3 ? r.avg3.toFixed(2) : '—'}</td>
                    <td><strong>${r.points}</strong></td>
                  </tr>`;
                }).join('')}
            </tbody>
          </table>
        </div>`;
    }).join('') + `</div>
      <div style="font-size:0.78rem;color:var(--text-dim);margin-top:0.4rem;">✅ ilk ${baseAdv} (direkt)${remAdv > 0 ? ` · ⭐ en iyi ${remAdv} (${baseAdv + 1}.'ler)` : ''} üst tura · Sıralama: puan → alınan leg → 3-ok ort.${selecting ? ' · Kutucukları değiştirerek elle düzenleyebilirsin.' : ''}</div>`;
  } else {
    const table = computeRRStandings(matches);
    standingsHtml = `
      <table>
        <thead><tr><th>#</th><th>Oyuncu</th><th>G</th><th>M</th><th>Leg</th><th>P</th></tr></thead>
        <tbody>
          ${table.length === 0 ? '<tr><td colspan="6" class="empty">Henüz sonuç yok</td></tr>' :
            table.map((row, i) => `
              <tr ${i < (qCount || 2) ? 'style="background:rgba(34,197,94,0.14);"' : ''}>
                <td>${i + 1}</td>
                <td>${entryLabelById(row.entryId)}</td>
                <td>${row.W}</td><td>${row.L}</td>
                <td>${row.legsFor}-${row.legsAgainst}</td>
                <td><strong>${row.points}</strong></td>
              </tr>`).join('')}
        </tbody>
      </table>`;
  }

  // Başlat butonu: seçim modunda elle (manual) listeyi gönderir; değilse otomatik.
  const startBtn = canAdvance
    ? (selecting
        ? `<button class="btn" id="qstart-${t.id}" style="background:#22c55e;color:#000;font-weight:700;" onclick="advanceStage(${t.id}, true)">🚀 Üst turu başlat</button>`
        : `<button class="btn" style="background:#22c55e;color:#000;font-weight:700;" onclick="advanceStage(${t.id})">🚀 Üst turu başlat</button>`)
    : '';

  const counter = selecting
    ? `<span id="qcount-${t.id}" style="font-size:0.85rem;font-weight:600;color:${defaultSet.size === qCount ? 'var(--accent-2)' : 'var(--accent)'};">Seçili: ${defaultSet.size} / ${qCount}</span>`
    : '';

  return `
    <div style="margin-top: 1rem;">
      <div class="row between" style="align-items:center;flex-wrap:wrap;gap:0.5rem;">
        <h4 style="color: var(--text-dim); font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.05em; margin:0;">
          Grup aşaması — Klasman ${allFinished ? '· TAMAMLANDI' : ''}
        </h4>
        <div class="row" style="align-items:center;gap:0.75rem;">${counter}${startBtn}</div>
      </div>
      ${nextStage ? `<div style="font-size:0.82rem;color:var(--text-dim);margin:0.25rem 0 0.6rem;">${advanceInfo}${canAdvance ? '' : (nextStarted ? ' · üst tur başladı' : ' · grup maçları bitince başlatılabilir')}</div>` : ''}
      ${standingsHtml}
      <details style="margin-top:0.6rem;">
        <summary style="cursor:pointer;color:var(--text-dim);font-size:0.85rem;">Grup maçları</summary>
        <table style="margin-top:0.4rem;">
          <thead><tr><th>Grup</th><th>Maç</th><th>Skor</th><th>Durum</th></tr></thead>
          <tbody>
            ${matches.map(m => `
              <tr>
                <td>${m.group_index != null ? String.fromCharCode(65 + m.group_index) : 'R' + m.round}</td>
                <td>${entryLabel(m.entry1)} vs ${entryLabel(m.entry2)}</td>
                <td>${m.p1_legs}-${m.p2_legs}</td>
                <td>${statusBadge(m.status)}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </details>
    </div>
  `;
}

// Varsayılan qualifier kümesi (sunucu mantığının aynısı): her gruptan ilk `taban`
// + en iyi `kalan` (taban+1). sıradaki. Onay kutuları bununla önden işaretlenir.
function defaultQualifierSet(byGroup, gis, qCount) {
  const G = gis.length;
  const base = Math.floor(qCount / G);
  const rem = qCount - base * G;
  const set = new Set();
  const thirds = [];
  for (const g of gis) {
    const rows = byGroup[g];
    for (let i = 0; i < rows.length; i++) {
      if (i < base) set.add(rows[i].entryId);
      else if (i === base) thirds.push(rows[i]);
    }
  }
  thirds.sort((a, b) => b.points - a.points || b.legsFor - a.legsFor || (b.avg3 || 0) - (a.avg3 || 0));
  thirds.slice(0, rem).forEach(r => set.add(r.entryId));
  return set;
}

// Seçim sayacını güncelle + tam sayıda değilse başlat butonunu kilitle.
function updateQualCounter(tid, need) {
  const boxes = Array.from(document.querySelectorAll('.qsel-' + tid));
  const sel = boxes.filter(b => b.checked).length;
  const el = document.getElementById('qcount-' + tid);
  if (el) {
    el.textContent = `Seçili: ${sel} / ${need}`;
    el.style.color = sel === need ? 'var(--accent-2)' : 'var(--accent)';
  }
  const btn = document.getElementById('qstart-' + tid);
  if (btn) {
    btn.disabled = sel !== need;
    btn.style.opacity = sel === need ? '1' : '0.5';
    btn.style.cursor = sel === need ? 'pointer' : 'not-allowed';
  }
}

// Grup bazlı klasman (motordaki computeRRStandingsByGroup ile aynı sıralama)
function computeRRStandingsByGroup(matches, avg3Map = {}) {
  const groups = {};
  for (const m of matches) {
    const g = m.group_index == null ? 0 : m.group_index;
    if (!groups[g]) groups[g] = {};
    for (const eid of [m.entry1_id, m.entry2_id]) {
      if (eid && !groups[g][eid]) groups[g][eid] = { entryId: eid, W: 0, L: 0, legsFor: 0, legsAgainst: 0, points: 0 };
    }
  }
  for (const m of matches) {
    if (m.status !== 'finished') continue;
    const g = m.group_index == null ? 0 : m.group_index;
    for (const slot of [1, 2]) {
      const eid = slot === 1 ? m.entry1_id : m.entry2_id;
      if (!eid || !groups[g][eid]) continue;
      const lf = slot === 1 ? (m.p1_legs || 0) : (m.p2_legs || 0);
      const la = slot === 1 ? (m.p2_legs || 0) : (m.p1_legs || 0);
      groups[g][eid].legsFor += lf;
      groups[g][eid].legsAgainst += la;
      if (m.winner_entry_id === eid) { groups[g][eid].W++; groups[g][eid].points += 3; }
      else groups[g][eid].L++;
    }
  }
  const out = {};
  for (const [g, tbl] of Object.entries(groups)) {
    const rows = Object.values(tbl);
    for (const r of rows) r.avg3 = +avg3Map[r.entryId] || 0;
    // Eşitlik: puan → alınan leg (legsFor) → 3-ok ort. → head-to-head
    rows.sort((a, b) =>
      b.points - a.points ||
      b.legsFor - a.legsFor ||
      b.avg3 - a.avg3);
    out[+g] = applyHeadToHead(rows, matches);
  }
  return out;
}

// (puan+alınan leg+avg3) eşit olan blokları kendi aralarındaki maça göre sırala
function applyHeadToHead(sorted, matches) {
  const sameKey = (a, b) => a.points === b.points && a.legsFor === b.legsFor && a.avg3 === b.avg3;
  let i = 0;
  while (i < sorted.length) {
    let j = i + 1;
    while (j < sorted.length && sameKey(sorted[i], sorted[j])) j++;
    if (j - i > 1) {
      const tied = sorted.slice(i, j);
      const ids = new Set(tied.map(r => r.entryId));
      const h = {};
      tied.forEach(r => { h[r.entryId] = { w: 0, lf: 0, la: 0 }; });
      for (const m of matches) {
        if (m.status !== 'finished') continue;
        if (!ids.has(m.entry1_id) || !ids.has(m.entry2_id)) continue;
        h[m.entry1_id].lf += m.p1_legs || 0; h[m.entry1_id].la += m.p2_legs || 0;
        h[m.entry2_id].lf += m.p2_legs || 0; h[m.entry2_id].la += m.p1_legs || 0;
        if (m.winner_entry_id === m.entry1_id) h[m.entry1_id].w++;
        else if (m.winner_entry_id === m.entry2_id) h[m.entry2_id].w++;
      }
      tied.sort((a, b) => {
        const A = h[a.entryId], B = h[b.entryId];
        return B.w - A.w || (B.lf - B.la) - (A.lf - A.la) || B.lf - A.lf;
      });
      for (let k = 0; k < tied.length; k++) sorted[i + k] = tied[k];
    }
    i = j;
  }
  return sorted;
}

// Organizatör: grup aşaması bitince üst turu başlat
async function advanceStage(id, manual = false) {
  let body = {};
  let msg = 'Grup aşaması sonuçlarına göre üst tur (tek eleme) kurulacak. Başlatılsın mı?';
  if (manual) {
    const boxes = Array.from(document.querySelectorAll('.qsel-' + id));
    const qualifiers = boxes.filter(b => b.checked).map(b => +b.dataset.entry);
    body = { qualifiers };
    msg = `Seçtiğin ${qualifiers.length} oyuncu ile üst tur (tek eleme) kurulacak. Başlatılsın mı?`;
  }
  if (!await showOrgConfirm(msg, 'Başlat', 'İptal')) return;
  try {
    const res = await api.post(`/api/tournaments/${id}/advance-stage`, body);
    if (res && res.error) return toast('Hata: ' + res.error);
    toast(res && res.manual ? 'Üst tur (elle seçimle) başlatıldı 🚀' : 'Üst tur başlatıldı 🚀');
  } catch (e) {
    toast('Başlatılamadı: ' + (e.message || e));
  }
}

function statusBadge(s) {
  if (s === 'live') return '<span class="chip live">CANLI</span>';
  if (s === 'finished') return '<span class="chip success">TAMAM</span>';
  if (s === 'ready') return '<span class="chip warn">HAZIR</span>';
  return '<span class="chip">BEKLİYOR</span>';
}

function computeRRStandings(matches) {
  const table = {};
  for (const m of matches) {
    if (m.status !== 'finished') continue;
    for (const slot of [1, 2]) {
      const eid = slot === 1 ? m.entry1_id : m.entry2_id;
      if (!eid) continue;
      if (!table[eid]) table[eid] = { entryId: eid, W: 0, L: 0, legsFor: 0, legsAgainst: 0, points: 0 };
      const legsFor = slot === 1 ? m.p1_legs : m.p2_legs;
      const legsAgainst = slot === 1 ? m.p2_legs : m.p1_legs;
      table[eid].legsFor += legsFor;
      table[eid].legsAgainst += legsAgainst;
      if (m.winner_entry_id === eid) { table[eid].W++; table[eid].points += 3; }
      else table[eid].L++;
    }
  }
  return Object.values(table).sort((a, b) =>
    b.points - a.points || (b.legsFor - b.legsAgainst) - (a.legsFor - a.legsAgainst));
}

function entryLabelById(id) {
  for (const t of state.tournaments) {
    const e = t.entries.find(x => x.id === id);
    if (e) return entryLabel(e);
  }
  return '?';
}

// ---- Eşleşmeleri Düzenle Modalı ----

let _editTournamentId = null;   // hangi turnuvanın düzenleniyor
let _editEntries = [];          // çalışma kopyası (slot sırasına göre)
let _editSelected = null;       // click-to-swap: seçili entry id

// İstemci tarafında 2'nin katlarına yuvarla (bracket boyutu için)
function _nextPow2(n) {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

// Standart turnuva tohumlaması: [1, N, N/2+1, N/2, ...]
function _buildSeedOrder(n) {
  if (n === 1) return [1];
  const prev = _buildSeedOrder(n / 2);
  const result = [];
  for (const s of prev) {
    result.push(s);
    result.push(n + 1 - s);
  }
  return result;
}

function showMatchEditModal(tournamentId) {
  const t = state.tournaments.find(x => x.id === tournamentId);
  if (!t || t.status !== 'draft') return;
  _editTournamentId = tournamentId;
  _editEntries = t.entries.map(e => ({ ...e })).sort((a, b) => a.slot - b.slot);
  _editSelected = null;
  _renderMatchEditModal();
}

function _renderMatchEditModal() {
  document.getElementById('match-edit-overlay')?.remove();

  const t = state.tournaments.find(x => x.id === _editTournamentId);
  if (!t) return;

  const n = _editEntries.length;
  const bracketSize = _nextPow2(n);
  // Gerçek bracket motoruyla (src/tournament.js → seedWithByes) BİREBİR aynı düzen:
  // _editEntries sırası "seed 1, seed 2, ..." kabul edilir, seed sırasına göre
  // bracket'e yerleştirilir, BYE'lar dağıtılır. Böylece önizleme gerçeği yansıtır
  // ve iki BYE asla yan yana gelmez.
  const seedOrder = _buildSeedOrder(bracketSize); // [1, N, N/2+1, ...]
  const placed = new Array(bracketSize).fill(null);
  for (let s = 0; s < bracketSize; s++) {
    const idx = seedOrder[s] - 1; // 0-tabanlı
    placed[s] = idx < n ? _editEntries[idx] : null;
  }
  const pairs = [];
  for (let i = 0; i < bracketSize; i += 2) {
    pairs.push([placed[i] ?? null, placed[i + 1] ?? null]);
  }

  const pairsHtml = pairs.map((pair, mi) => {
    const [e1, e2] = pair;
    return `
      <div class="mep-row">
        <span class="mep-num">Maç ${mi + 1}</span>
        ${_editEntryChip(e1)}
        <span class="mep-vs">vs</span>
        ${_editEntryChip(e2)}
      </div>`;
  }).join('');

  const overlay = document.createElement('div');
  overlay.id = 'match-edit-overlay';
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal mep-modal">
      <h3 style="margin-bottom:0.4rem">🔀 Eşleşmeleri Düzenle</h3>
      <p class="mep-hint">Bir isme bas → sarıya döner (seçili). Ardından başka bir isme bas → yer değişir.</p>
      <div class="mep-toolbar">
        <button class="secondary" onclick="_editShuffle()">🎲 Karıştır</button>
        <button class="secondary" onclick="_editSortSeq()">🔢 Sıralı</button>
        <button class="secondary" onclick="_editSortSeeded()">🏆 Seri Başı + Kura</button>
      </div>
      <details class="mep-seeds" ${_editEntries.some(e => e.seed) ? 'open' : ''} style="margin:0.6rem 0;border:1px solid var(--border);border-radius:10px;padding:0.5rem 0.7rem;">
        <summary style="cursor:pointer;font-weight:600;">🏆 Seri başları <span style="color:var(--text-dim);font-weight:400;font-size:0.85rem">— numara ver (1 = en güçlü), sonra "Seri Başı + Kura"</span></summary>
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:0.35rem 0.8rem;margin-top:0.5rem;max-height:220px;overflow:auto;">
          ${[..._editEntries].sort((a, b) => (a.seed || 999) - (b.seed || 999)).map(e => `
            <label style="display:flex;align-items:center;gap:0.4rem;font-size:0.88rem;">
              <input type="number" min="1" value="${e.seed || ''}" placeholder="–" style="width:56px;margin:0;"
                onchange="_editSetSeed(${e.id}, this.value)" />
              <span>${_editEntryName(e)}</span>
            </label>`).join('')}
        </div>
      </details>
      <div id="mep-pairs">${pairsHtml}</div>
      <div class="mep-actions">
        <button class="secondary" onclick="_closeMatchEditModal()">İptal</button>
        <button class="primary" onclick="_saveMatchEdit()">Kaydet</button>
      </div>
    </div>`;

  overlay.addEventListener('click', e => { if (e.target === overlay) _closeMatchEditModal(); });
  document.body.appendChild(overlay);
}

function _editEntryName(entry) {
  const p1 = state.players.find(p => p.id === entry.player1_id);
  const p2 = entry.player2_id ? state.players.find(p => p.id === entry.player2_id) : null;
  const n1 = p1 ? (p1.nickname || p1.name) : '?';
  return p2 ? `${n1} / ${p2.nickname || p2.name}` : n1;
}
function _editEntryChip(entry) {
  if (!entry) return `<span class="mep-chip mep-bye">BYE</span>`;
  const isSel = _editSelected === entry.id;
  const badge = entry.seed ? `<b style="color:var(--accent);margin-right:0.25rem">[${entry.seed}]</b>` : '';
  return `<span class="mep-chip${isSel ? ' mep-sel' : ''}" onclick="_editTap(${entry.id})">${badge}${_editEntryName(entry)}</span>`;
}
function _editSetSeed(entryId, value) {
  const e = _editEntries.find(x => x.id === entryId);
  if (!e) return;
  const n = parseInt(value, 10);
  e.seed = (n >= 1) ? n : null;
}
window._editSetSeed = _editSetSeed;

function _editTap(entryId) {
  if (_editSelected === null) {
    _editSelected = entryId;
  } else if (_editSelected === entryId) {
    _editSelected = null; // aynısına basınca iptal
  } else {
    // swap
    const ia = _editEntries.findIndex(e => e.id === _editSelected);
    const ib = _editEntries.findIndex(e => e.id === entryId);
    if (ia !== -1 && ib !== -1) {
      [_editEntries[ia], _editEntries[ib]] = [_editEntries[ib], _editEntries[ia]];
    }
    _editSelected = null;
  }
  _renderMatchEditModal();
}

function _editShuffle() {
  for (let i = _editEntries.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [_editEntries[i], _editEntries[j]] = [_editEntries[j], _editEntries[i]];
  }
  _editSelected = null;
  _renderMatchEditModal();
}

function _editSortSeq() {
  // Orijinal ekleniş sırasına dön (slot değerine göre sırala — sunucudaki mevcut slot)
  const t = state.tournaments.find(x => x.id === _editTournamentId);
  _editEntries = t.entries.map(e => ({ ...e })).sort((a, b) => a.slot - b.slot);
  _editSelected = null;
  _renderMatchEditModal();
}

function _editSortSeeded() {
  // Seri başlarını öne al: seed değeri olanlar küçükten büyüğe (seed 1, 2, ...),
  // ardından seed'siz oyuncular mevcut sıralarında.
  // Dağıtım (1-vs-N, BYE serpiştirme) artık _renderMatchEditModal'daki seedOrder
  // ile otomatik yapıldığı için burada SADECE sıralama listesi hazırlanır.
  // Seri başsızlar kura ile (rastgele) yerleştirilir.
  const seeded = _editEntries.filter(e => e && e.seed).slice().sort((a, b) => a.seed - b.seed);
  const unseeded = _editEntries.filter(e => !e || !e.seed);
  for (let i = unseeded.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [unseeded[i], unseeded[j]] = [unseeded[j], unseeded[i]];
  }
  _editEntries = [...seeded, ...unseeded];
  _editSelected = null;
  _renderMatchEditModal();
}

function _closeMatchEditModal() {
  document.getElementById('match-edit-overlay')?.remove();
  _editTournamentId = null;
  _editEntries = [];
  _editSelected = null;
}

async function _saveMatchEdit() {
  if (!_editTournamentId) return;
  const order = _editEntries.map(e => e.id);
  const seeds = {};
  _editEntries.forEach(e => { seeds[e.id] = e.seed || null; });
  const res = await api.put(`/api/tournaments/${_editTournamentId}/entries/reorder`, { order, seeds });
  if (res.error) { toast('Hata: ' + res.error); return; }
  toast('Eşleşmeler kaydedildi');
  _closeMatchEditModal();
}

// Initial render
render();


// ════════════════════════════════════════════════════════════════════
// 📟 KONTROL PANELİ (dashboard) — Ekim 2026
// Devam eden turnuvayı tek ekrandan izle/düzelt: durum özeti, board'lar,
// başlamamış turların leg sayısı, hükmen, sonuç düzeltme (maçı yeniden aç),
// oyuncu adı düzeltme, yeni maç atamayı duraklat/devam ettir.
// Canlı: socket 'state' geldikçe yeniden çizilir.
// ════════════════════════════════════════════════════════════════════
function openDashboard(tid) {
  window._dashTid = tid;
  let ov = document.getElementById('dash-overlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'dash-overlay';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);z-index:9000;overflow:auto;padding:1rem;';
    ov.addEventListener('click', (e) => { if (e.target === ov) closeDashboard(); });
    document.body.appendChild(ov);
  }
  renderDashboard();
}
function closeDashboard() {
  window._dashTid = null;
  const ov = document.getElementById('dash-overlay');
  if (ov) ov.remove();
}

function _dashRoundName(t, m, stageMatches) {
  if (m.bracket === 'rr') return m.group_index != null ? `Grup ${String.fromCharCode(65 + m.group_index)}` : 'Round robin';
  if (m.bracket === 'final') return m.is_reset_final ? 'Reset Final' : 'Büyük Final';
  if (m.bracket === 'losers') return `Alt taraf · Tur ${m.round}`;
  const cnt = stageMatches.filter(x => x.bracket === m.bracket && x.round === m.round).length;
  return _roundLabel(cnt);
}

function renderDashboard() {
  const ov = document.getElementById('dash-overlay');
  const t = state.tournaments.find(x => x.id === window._dashTid);
  if (!ov || !t) return closeDashboard();
  const tab = window._dashTab || 'boards';
  const E = (e) => escapeHtml(entryLabel(e) || '—');
  const ms = t.matches || [];
  const real = (m) => m.entry1_id && m.entry2_id;
  const boards = (state.boards || []).filter(b => b.tournament_id === t.id);
  const onBoard = new Set(boards.map(b => b.current_match_id).filter(Boolean));
  const fin = ms.filter(m => m.status === 'finished' && real(m));
  const live = ms.filter(m => m.status === 'live');
  const readyOn = ms.filter(m => m.status === 'ready' && onBoard.has(m.id));
  const waiting = ms.filter(m => (m.status === 'ready' && !onBoard.has(m.id)) || m.status === 'pending');
  const totalReal = ms.filter(m => real(m) || m.status !== 'finished').length;
  const hold = tourHold(t);
  const idleBoards = boards.filter(b => !b.current_match_id);
  const rname = (m) => escapeHtml(_dashRoundName(t, m, ms.filter(y => y.stage_id === m.stage_id)));
  const score = (m) => (m.sets_to_win || 1) > 1 ? `${m.p1_sets || 0}–${m.p2_sets || 0}` : `${m.p1_legs || 0}–${m.p2_legs || 0}`;

  const warn = [];
  if (hold) warn.push('Yeni maç ataması durduruldu — boşalan board\'lara yeni maç gitmiyor.');
  if (!boards.length) warn.push('Bu turnuvaya atanmış board yok.');
  if (idleBoards.length && waiting.some(m => m.status === 'ready') && !hold)
    warn.push(`${idleBoards.length} board boşta ama hazır maç bekliyor (oyuncular başka maçta olabilir).`);

  const pool = ms.filter(x => x.status === 'ready' && real(x) && !x.board_id && !onBoard.has(x.id));
  const swapSel = (b, label) => pool.length ? `<select class="ov2-swap" onchange="dashSwap(${b.id}, this)">
      <option value="">🔀 ${label}</option>${pool.map(x => `<option value="${x.id}">${E(x.entry1)} vs ${E(x.entry2)} · ${rname(x)}</option>`).join('')}</select>` : '';

  let body = '';
  if (tab === 'boards') {
    body = boards.length ? `<div class="ov2-boards">${boards.map(b => {
      const m = b.current_match_id ? ms.find(x => x.id === b.current_match_id) : null;
      const st = !m ? 'idle' : m.status === 'live' ? 'live' : 'ready';
      const lbl = { idle: '○ BOŞTA', live: '● CANLI', ready: '● HAZIR' }[st];
      return `<div class="ov2-bd ${st}">
        <div class="n"><span>${escapeHtml(b.name)}</span><span class="s">${lbl}</span></div>
        ${m ? `<div class="p">${E(m.entry1)}</div><div class="vs">vs</div><div class="p">${E(m.entry2)}</div>
               <div class="sc">${score(m)} <small>${rname(m)}</small></div>`
            : `<div class="p dim">Maç bekleniyor</div>`}
        ${st !== 'live' ? swapSel(b, m ? 'Maç değiştir' : 'Maç ata') : ''}
      </div>`;
    }).join('')}</div>` : '<div class="empty">Bu turnuvaya board atanmamış.</div>';
  } else if (tab === 'matches') {
    const row = (m, dot, extra, items) => `<div class="ov2-row">
        <span class="dot" style="background:${dot}"></span>
        <div class="x">${extra}</div>
        ${items ? `<div class="ov2-menuwrap"><button class="ov2-btn ghost ov2-more" onclick="ov2ToggleMenu(event,'m${m.id}')">⋯</button>
          <div class="ov2-menu" id="ov2-menu-m${m.id}" hidden>${items}</div></div>` : ''}
      </div>`;
    const it = (label, fn, cls = '') => `<div class="ov2-it ${cls}" onclick="ov2CloseMenus();${fn}">${label}</div>`;
    const act = [...live, ...ms.filter(m => m.status === 'ready' && real(m))].map(m => {
      const bd = boards.find(b => b.current_match_id === m.id);
      return row(m, m.status === 'live' ? 'var(--accent)' : '#ffbe00',
        `${E(m.entry1)} <span class="dim">vs</span> ${E(m.entry2)}<div class="d">${rname(m)} · ${m.status === 'live' ? 'canlı ' + score(m) : 'hazır'}${bd ? ' · ' + escapeHtml(bd.name) : ''}</div>`,
        `<div class="ov2-grp">Hükmen</div>${it(`🏳 ${E(m.entry1)} kazanır`, `dashWalkover(${m.id},1)`)}${it(`🏳 ${E(m.entry2)} kazanır`, `dashWalkover(${m.id},2)`)}`);
    }).join('');
    const finR = fin.slice().sort((a, b) => String(b.finished_at || '').localeCompare(String(a.finished_at || '')) || b.id - a.id).map(m => {
      const w = m.winner_entry_id === m.entry1_id ? 1 : 2;
      return row(m, '#22c55e',
        `${w === 1 ? '<b>' + E(m.entry1) + '</b>' : E(m.entry1)} <span class="dim">${score(m)}</span> ${w === 2 ? '<b>' + E(m.entry2) + '</b>' : E(m.entry2)}
         <div class="d">${rname(m)} · ${m.is_walkover ? 'hükmen' : 'bitti'}</div>`,
        it('↩ Yeniden aç (sonucu düzelt)', `dashReopen(${m.id})`));
    }).join('');
    const pend = ms.filter(m => m.status === 'pending').map(m => row(m, '#3a4155',
      `${m.entry1 ? E(m.entry1) : '<span class="dim">bekleniyor</span>'} <span class="dim">vs</span> ${m.entry2 ? E(m.entry2) : '<span class="dim">bekleniyor</span>'}<div class="d">${rname(m)} · Bo${(m.legs_to_win || t.legs_to_win) * 2 - 1}</div>`, '')).join('');
    body = `<div class="ov2-sub">Canlı / hazır</div>${act || '<div class="empty">Yok</div>'}
            <div class="ov2-sub">Bitenler (son biten üstte)</div>${finR || '<div class="empty">Henüz yok</div>'}
            ${pend ? `<div class="ov2-sub">Sırası gelecek</div>${pend}` : ''}`;
  } else if (tab === 'rounds') {
    const groups = {};
    for (const m of ms) {
      if (!(m.status === 'pending' || m.status === 'ready')) continue;
      const key = `${m.stage_id}|${m.bracket}|${m.bracket === 'rr' ? '' : m.round}`;
      if (!groups[key]) groups[key] = { stage_id: m.stage_id, bracket: m.bracket, round: m.bracket === 'rr' ? null : m.round,
        label: m.bracket === 'rr' ? 'Round robin' : _dashRoundName(t, m, ms.filter(x => x.stage_id === m.stage_id)),
        legs: m.legs_to_win || t.legs_to_win, sets: m.sets_to_win || t.sets_to_win || 1, n: 0 };
      groups[key].n++;
    }
    body = `<div class="ov2-hint">Sadece henüz başlamamış maçlar değişir.</div>` + (Object.values(groups).map((g, i) => `
      <div class="ov2-row">
        <div class="x">${escapeHtml(g.label)}<div class="d">${g.n} maç bekliyor</div></div>
        <label class="ov2-in">İlk <input id="dl-l-${i}" type="number" min="1" value="${g.legs}"> leg</label>
        <label class="ov2-in">Set <input id="dl-s-${i}" type="number" min="1" value="${g.sets}"></label>
        <button class="ov2-btn ghost" onclick='dashSetLegs(${t.id}, ${JSON.stringify({ stage_id: g.stage_id, bracket: g.bracket, round: g.round })}, ${i})'>Uygula</button>
      </div>`).join('') || '<div class="empty">Bekleyen tur yok</div>');
  } else {
    const players = [];
    for (const e of (t.entries || [])) for (const p of [e.player1, e.player2]) if (p && !players.some(x => x.id === p.id)) players.push(p);
    body = players.sort((a, b) => a.name.localeCompare(b.name, 'tr')).map(p => `
      <div class="ov2-row"><div class="x">${escapeHtml(p.name)}${p.nickname ? ` <span class="dim">(${escapeHtml(p.nickname)})</span>` : ''}</div>
      <button class="ov2-btn ghost" onclick="dashRename(${p.id})">✏️ Düzelt</button></div>`).join('');
  }

  const stat = (v, l, c) => `<div class="ov2-stat"><b style="color:${c}">${v}</b><small>${l}</small></div>`;
  const tabB = (k, l) => `<div class="ov2-tab ${tab === k ? 'on' : ''}" onclick="window._dashTab='${k}';renderDashboard()">${l}</div>`;
  const keepScroll = ov.scrollTop;
  ov.innerHTML = `<div class="ov2-panel">
    <div class="ov2-ph">
      <div class="t">${escapeHtml(t.name)}</div>
      ${t.status === 'running' ? (hold
        ? `<button class="ov2-btn primary" onclick="dashResume(${t.id})">▶ Maç atamaya devam</button>`
        : `<button class="ov2-btn ghost" onclick="dashPause(${t.id})">⏸ Yeni maç atamayı durdur</button>`) : ''}
      <button class="ov2-btn ghost" onclick="closeDashboard()">✕</button>
    </div>
    <div class="ov2-stats">
      ${stat(fin.length + ' / ' + totalReal, 'Biten', '#22c55e')}
      ${stat(live.length, 'Canlı', 'var(--accent)')}
      ${stat(readyOn.length, "Board'da hazır", '#ffbe00')}
      ${stat(waiting.length, 'Sırada', 'var(--text)')}
      ${stat((boards.length - idleBoards.length) + ' / ' + boards.length, 'Dolu board', 'var(--accent-2)')}
    </div>
    <div class="ov2-tabs">${tabB('boards', "Board'lar")}${tabB('matches', 'Maçlar')}${tabB('rounds', 'Turlar')}${tabB('players', 'Oyuncular')}</div>
    ${warn.map(w => `<div class="ov2-alert">⚠️ ${w}</div>`).join('')}
    <div class="ov2-body">${body}</div>
  </div>`;
  ov.scrollTop = keepScroll;
  if (window._ov2Open) { const mm = document.getElementById('ov2-menu-' + window._ov2Open); if (mm) mm.hidden = false; }
}

// ⋯ menüleri
function ov2CloseMenus() {
  window._ov2Open = null;
  document.querySelectorAll('.ov2-menu').forEach(m => { m.hidden = true; });
}
function ov2ToggleMenu(ev, id) {
  ev.stopPropagation();
  const m = document.getElementById('ov2-menu-' + id);
  if (!m) return;
  const wasOpen = !m.hidden;
  ov2CloseMenus();
  if (!wasOpen) { m.hidden = false; window._ov2Open = id; }
}
document.addEventListener('click', (e) => { if (!e.target.closest('.ov2-menu')) ov2CloseMenus(); });

// Yeni görünüm stilleri (organizer.html'e dokunmadan enjekte edilir)
(function ov2Styles() {
  if (document.getElementById('ov2-style')) return;
  const st = document.createElement('style');
  st.id = 'ov2-style';
  st.textContent = `
  .ov2-card{padding:1.1rem 1.25rem}
  .ov2-head{display:grid;grid-template-columns:1fr auto;gap:1rem;align-items:center}
  .ov2-title{font-size:1.1rem;font-weight:700;display:flex;align-items:center;gap:.6rem;flex-wrap:wrap}
  .ov2-meta{color:var(--text-dim);font-size:.85rem;margin-top:.15rem}
  .ov2-badge{font-size:.68rem;font-weight:700;letter-spacing:.05em;padding:.18rem .55rem;border-radius:99px}
  .b-draft{background:rgba(255,255,255,.08);color:#c3c9d8}.b-hold{background:rgba(255,190,0,.15);color:#ffbe00}
  .b-live{background:rgba(255,56,96,.15);color:var(--accent)}.b-done{background:rgba(34,197,94,.15);color:#22c55e}
  .ov2-steps{display:flex;gap:6px;margin-top:.75rem;max-width:420px}
  .ov2-steps span{flex:1;height:4px;border-radius:4px;background:rgba(255,255,255,.07)}
  .ov2-steps span.on{background:var(--accent-2)}
  .ov2-steplbl{display:flex;gap:6px;font-size:.68rem;color:var(--text-dim);margin-top:.3rem;max-width:420px}.ov2-steplbl span{flex:1}
  .ov2-actions{display:flex;gap:.5rem;align-items:center}
  .ov2-btn{border:0;border-radius:10px;padding:.6rem 1rem;font-weight:700;font-size:.9rem;cursor:pointer;font-family:inherit;white-space:nowrap}
  .ov2-btn.primary{background:var(--accent);color:#fff}
  .ov2-btn.ghost{background:transparent;border:1px solid var(--border);color:var(--text)}
  .ov2-btn.ghost:hover{background:rgba(255,255,255,.05)}
  .ov2-more{width:42px;padding:.6rem 0;text-align:center}
  .ov2-menuwrap{position:relative}
  .ov2-menu{position:absolute;right:0;top:calc(100% + 6px);z-index:50;width:260px;background:var(--surface-2,#1b2030);border:1px solid var(--border);border-radius:12px;padding:6px;box-shadow:0 14px 40px rgba(0,0,0,.55);text-align:left}
  .ov2-menu hr{border:0;border-top:1px solid var(--border);margin:6px 0}
  .ov2-grp{font-size:.68rem;color:var(--text-dim);text-transform:uppercase;letter-spacing:.08em;padding:.45rem .65rem .2rem}
  .ov2-it{padding:.45rem .65rem;border-radius:7px;font-size:.9rem;cursor:pointer}.ov2-it:hover{background:rgba(255,255,255,.06)}
  .ov2-it.danger{color:var(--accent)}
  .ov2-note{margin-top:.8rem;padding-top:.7rem;border-top:1px solid var(--border);font-size:.85rem;color:#ffbe00}
  .ov2-panel{max-width:1040px;margin:0 auto;background:var(--surface);border:1px solid var(--border);border-radius:16px;overflow:visible}
  .ov2-ph{display:flex;align-items:center;gap:.6rem;padding:1rem 1.2rem;border-bottom:1px solid var(--border);flex-wrap:wrap}
  .ov2-ph .t{flex:1;font-size:1.15rem;font-weight:700}
  .ov2-stats{display:grid;grid-template-columns:repeat(5,1fr);gap:1px;background:var(--border)}
  .ov2-stat{background:var(--surface);padding:.75rem 1.1rem}.ov2-stat b{font-size:1.35rem;display:block}.ov2-stat small{color:var(--text-dim);font-size:.75rem}
  .ov2-tabs{display:flex;gap:2px;padding:.5rem 1rem 0;border-bottom:1px solid var(--border);overflow-x:auto}
  .ov2-tab{padding:.55rem .9rem;font-size:.9rem;color:var(--text-dim);border-bottom:2px solid transparent;cursor:pointer;white-space:nowrap}
  .ov2-tab.on{color:var(--text);border-color:var(--accent);font-weight:600}
  .ov2-alert{margin:.8rem 1.1rem 0;padding:.55rem .75rem;border-radius:9px;background:rgba(255,190,0,.08);color:#ffbe00;font-size:.85rem}
  .ov2-body{padding:1rem 1.1rem 1.2rem}
  .ov2-boards{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:.75rem}
  .ov2-bd{background:var(--surface-2,#1b2030);border-radius:12px;padding:.85rem;border-left:4px solid #3a4155}
  .ov2-bd.live{border-color:var(--accent)}.ov2-bd.ready{border-color:#ffbe00}
  .ov2-bd .n{font-size:.75rem;color:var(--text-dim);display:flex;justify-content:space-between;text-transform:uppercase;letter-spacing:.04em}
  .ov2-bd.live .s{color:var(--accent)}.ov2-bd.ready .s{color:#ffbe00}
  .ov2-bd .p{font-weight:600;margin-top:.45rem}.ov2-bd .vs{color:var(--text-dim);font-size:.75rem}
  .ov2-bd .sc{font-size:1.25rem;font-weight:800;margin-top:.35rem}.ov2-bd .sc small{font-size:.72rem;font-weight:500;color:var(--text-dim);margin-left:.3rem}
  .ov2-swap{margin-top:.6rem;width:100%;background:transparent;color:var(--accent-2);border:1px solid var(--border);border-radius:8px;padding:.35rem;font-size:.82rem}
  .ov2-sub{font-size:.72rem;color:var(--text-dim);text-transform:uppercase;letter-spacing:.08em;margin:1rem 0 .2rem}.ov2-sub:first-child{margin-top:0}
  .ov2-row{display:flex;align-items:center;gap:.7rem;padding:.6rem 0;border-bottom:1px solid var(--border);flex-wrap:wrap}
  .ov2-row .x{flex:1;min-width:180px}.ov2-row .d{color:var(--text-dim);font-size:.78rem}
  .ov2-row .dot{width:8px;height:8px;border-radius:50%;flex:none}
  .ov2-in{font-size:.85rem;color:var(--text-dim)}.ov2-in input{width:56px;margin:0 .25rem}
  .ov2-hint{font-size:.8rem;color:var(--text-dim);margin-bottom:.4rem}
  .ov2-panel .dim,.ov2-card .dim{color:var(--text-dim)}
  @media (max-width:640px){.ov2-head{grid-template-columns:1fr}.ov2-actions{justify-content:flex-start}
    .ov2-stats{grid-template-columns:repeat(3,1fr)}.ov2-menu{position:fixed;left:8px;right:8px;bottom:8px;top:auto;width:auto;max-height:70vh;overflow:auto}}
  `;
  document.head.appendChild(st);
})();

async function dashPause(tid) {
  if (!await showOrgConfirm('Yeni maç ataması durdurulsun mu?\nDevam eden ve board\'a atanmış maçlar sürer, boşalan board\'lara yeni maç gitmez.', '⏸ Durdur', 'İptal')) return;
  const r = await api.post(`/api/tournaments/${tid}/pause`, {});
  if (r.error) return toast('Hata: ' + r.error);
  toast('Yeni maç ataması durduruldu');
}
async function dashResume(tid) {
  const r = await api.post(`/api/tournaments/${tid}/dispatch`, {});
  if (r.error) return toast('Hata: ' + r.error);
  toast('Maç ataması devam ediyor');
}
async function dashSetLegs(tid, g, i) {
  const legs = +document.getElementById('dl-l-' + i).value, sets = +document.getElementById('dl-s-' + i).value || 1;
  if (!(legs >= 1)) return toast('Leg sayısı en az 1 olmalı');
  if (!await showOrgConfirm(`Bu turda henüz başlamamış maçlar ${sets > 1 ? `ilk ${sets} set (set başı ilk ${legs} leg)` : `ilk ${legs} leg (Best of ${legs * 2 - 1})`} olacak. Onaylıyor musun?`, 'Uygula', 'İptal')) return;
  const r = await api.post(`/api/tournaments/${tid}/round-legs`, { ...g, legs, sets });
  if (r.error) return toast('Hata: ' + r.error);
  toast(`${r.updated} maç güncellendi`);
}
async function dashWalkover(mid, slot) {
  const t = state.tournaments.find(x => x.id === window._dashTid);
  const m = t && (t.matches || []).find(x => x.id === mid);
  if (!m) return;
  const win = entryLabel(slot === 1 ? m.entry1 : m.entry2), lose = entryLabel(slot === 1 ? m.entry2 : m.entry1);
  if (!await showOrgConfirm(`${lose} gelmedi / çekildi olarak işaretlensin mi?\n${win} hükmen kazanır. Maç istatistiklere sayılmaz.`, '🏳 Hükmen Ver', 'İptal')) return;
  const r = await api.post(`/api/matches/${mid}/walkover`, { winnerSlot: slot });
  if (r.error) return toast('Hata: ' + r.error);
  toast('Hükmen sonuç kaydedildi');
}
async function dashReopen(mid) {
  if (!await showOrgConfirm('Bu maç yeniden açılsın mı?\n\nSonuç ve atışlar silinir, maç tekrar "hazır" olur; kazananın ilerlediği sonraki maçtan çıkarılır. Sonra tekrar oynatabilir ya da "hükmen" ile doğru kazananı verebilirsin.\n\nSonraki maç başladıysa yapılamaz.', '↩ Yeniden Aç', 'İptal')) return;
  const r = await api.post(`/api/matches/${mid}/reopen-result`, {});
  if (r.error) return toast('Hata: ' + r.error);
  toast('Maç yeniden açıldı');
}
async function dashRename(pid) {
  const t = state.tournaments.find(x => x.id === window._dashTid);
  let cur = '';
  for (const e of (t?.entries || [])) for (const p of [e.player1, e.player2]) if (p && p.id === pid) cur = p.name;
  const name = prompt('Oyuncunun doğru adı:', cur);
  if (name == null) return;
  if (!name.trim()) return toast('İsim boş olamaz');
  const r = await api.patch(`/api/players/${pid}/name`, { name: name.trim() });
  if (r.error) return toast('Hata: ' + r.error);
  toast('İsim güncellendi');
}

async function dashSwap(boardId, sel) {
  const mid = +sel.value; if (!mid) return;
  const b = (state.boards || []).find(x => x.id === boardId);
  const ok = await showOrgConfirm(`${b ? b.name : 'Board'} için maç değiştirilsin mi?\n${sel.options[sel.selectedIndex].text}${b && b.current_match_id ? '\n\nŞu anki (başlamamış) maç sıraya geri döner.' : ''}`, '🔀 Değiştir', 'İptal');
  if (!ok) { sel.value = ''; return; }
  const r = await api.post(`/api/boards/${boardId}/swap-match`, { match_id: mid });
  if (r.error) { sel.value = ''; return toast('Hata: ' + r.error); }
  toast('Maç değiştirildi');
}
