// ============================================================================
// Exhibition Control Systems — Shared Controller for Main App (/) & Remote App (/remote)
// - Popup เทสลาคอยล์ในหน้าแอป (ไม่แยกหน้าต่าง) กระชับ ไม่ลายตา
// - ระบบแท็บมุมมองเดียวกันทั้ง App หลัก และ Remote App ควบคุม/ตั้งค่าได้ทุกอย่าง
// - เมนู Remote Port แบบแท็บ (QR Code | รหัสเสียง Voice Lock | TCP Port)
// ============================================================================

const SVG_NS = 'http://www.w3.org/2000/svg';
const IS_REMOTE_APP = document.body.dataset.appMode === 'remote';

const X_MIN = -2.4;
const Y_MAX = 16.2;
const SCALE = 64.0;
const PAD_L = 62;
const PAD_T = 46;

function sx(x) { return PAD_L + (x - X_MIN) * SCALE; }
function sy(y) { return PAD_T + (Y_MAX - y) * SCALE; }

function localToSu(cx, cy, rotDeg, lx, ly) {
  const a = ((rotDeg || 0) * Math.PI) / 180;
  const c = Math.cos(a), s = Math.sin(a);
  return [cx + lx * c - ly * s, cy + lx * s + ly * c];
}

function obbPtsAttr(cx, cy, w, d, rotDeg) {
  const hw = w * 0.5, hd = d * 0.5;
  return [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]]
    .map(([lx, ly]) => {
      const [px, py] = localToSu(cx, cy, rotDeg, lx, ly);
      return `${sx(px).toFixed(1)},${sy(py).toFixed(1)}`;
    })
    .join(' ');
}

function arcBandPath(cx, cy, r, t, a0, a1, n = 40) {
  const ro = r + t * 0.5;
  const ri = Math.max(0.02, r - t * 0.5);
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const ang = ((a0 + (a1 - a0) * (i / n)) * Math.PI) / 180;
    pts.push(`${sx(cx + ro * Math.cos(ang)).toFixed(1)},${sy(cy + ro * Math.sin(ang)).toFixed(1)}`);
  }
  for (let i = n; i >= 0; i--) {
    const ang = ((a0 + (a1 - a0) * (i / n)) * Math.PI) / 180;
    pts.push(`${sx(cx + ri * Math.cos(ang)).toFixed(1)},${sy(cy + ri * Math.sin(ang)).toFixed(1)}`);
  }
  return `M ${pts[0]} L ${pts.slice(1).join(' L ')} Z`;
}

function svgEl(tag, attrs = {}, text = null) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (text !== null) el.textContent = text;
  return el;
}

function escHtml(s) {
  const d = document.createElement('div');
  d.textContent = String(s ?? '');
  return d.innerHTML;
}

function normalizePhraseClient(s) {
  return String(s || '').trim().toLowerCase().replace(/[\s.,!?'"\-_;:()[\]{}]/g, '');
}

const MAIN_AREA_DEFS = [
  ['entrance', 'โถงทางเข้า'],
  ['zone-1', 'Zone 1 จุดประกายพลังงาน'],
  ['zone-2', 'Zone 2 แสงแรกแห่งสยาม & โครงข่ายไฟฟ้า'],
  ['zone-3', 'Zone 3 เส้นทางสู่ความยั่งยืน'],
  ['zone-4', 'Zone 4 อนาคตที่สมดุล']
];

const uiState = {
  mapData: null,
  snap: null,
  selectedZone: 'ALL',
  openStationId: null,
  searchQuery: '',
  pendingConfirmAction: null,
  collapsedSubGroups: new Set(),
  teslaArmed: false,
  teslaDemoStartTs: null,
  remoteSessionToken: sessionStorage.getItem('ecs_rmt_session') || '',
  alarmSoundEnabled: localStorage.getItem('ecs_alarm_sound_enabled') !== '0',
  alarmVolumePct: Number(localStorage.getItem('ecs_alarm_sound_vol') || 80),
  knownFaultKeys: new Set(),
  zoom: 1.0,
  panX: 0,
  panY: 0
};

// ---------------- ระบบเสียงแจ้งเตือนเหตุขัดข้อง (วนอัตโนมัติ 8 วินาที) ----------------
const ALARM_DURATION_MS = 8000;
let alarmAudioCtx = null;
let alarmLoopTimer = null;
let alarmCountdownTimer = null;
let alarmEndAt = 0;

function getAlarmAudioContext() {
  if (!alarmAudioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) alarmAudioCtx = new Ctx();
  }
  if (alarmAudioCtx && alarmAudioCtx.state === 'suspended') {
    alarmAudioCtx.resume().catch(() => {});
  }
  return alarmAudioCtx;
}

function playSingleAlarmPattern() {
  if (!uiState.alarmSoundEnabled) return;
  const ctx = getAlarmAudioContext();
  if (!ctx) return;

  const vol = Math.max(0.05, Math.min(1.0, (uiState.alarmVolumePct || 80) / 100)) * 0.32;
  const now = ctx.currentTime;
  // ชุดเสียงเตือน 3 จังหวะชัดเจน (A5 -> D6 -> A5) รอบละ 1 วินาที วนครบ 8 วินาที
  const notes = [
    [880.0, 0.0, 0.13],
    [1174.66, 0.17, 0.13],
    [880.0, 0.34, 0.17]
  ];

  for (const [freq, startOffset, dur] of notes) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, now + startOffset);

    gain.gain.setValueAtTime(0.0001, now + startOffset);
    gain.gain.exponentialRampToValueAtTime(vol, now + startOffset + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + dur);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now + startOffset);
    osc.stop(now + startOffset + dur + 0.02);
  }
}

function syncAlarmMuteButton() {
  const btn = document.getElementById('btn-mute-active-alarm');
  if (!btn) return;
  const remainMs = alarmEndAt - Date.now();
  if (remainMs > 0 && alarmLoopTimer) {
    const sec = Math.max(1, Math.ceil(remainMs / 1000));
    btn.hidden = false;
    btn.textContent = `🔇 หยุดเสียง (${sec}s)`;
  } else {
    btn.hidden = true;
  }
}

function stopFaultAlarm() {
  if (alarmLoopTimer) {
    clearInterval(alarmLoopTimer);
    alarmLoopTimer = null;
  }
  if (alarmCountdownTimer) {
    clearInterval(alarmCountdownTimer);
    alarmCountdownTimer = null;
  }
  alarmEndAt = 0;
  syncAlarmMuteButton();
}

function startFaultAlarm(durationMs = ALARM_DURATION_MS, forcePlay = false) {
  if (!uiState.alarmSoundEnabled && !forcePlay) return;
  alarmEndAt = Date.now() + durationMs;

  if (!alarmLoopTimer) {
    playSingleAlarmPattern();
    alarmLoopTimer = setInterval(() => {
      if (Date.now() >= alarmEndAt) {
        stopFaultAlarm();
        return;
      }
      playSingleAlarmPattern();
    }, 1000);
  }

  if (!alarmCountdownTimer) {
    alarmCountdownTimer = setInterval(() => {
      if (Date.now() >= alarmEndAt) {
        stopFaultAlarm();
        return;
      }
      syncAlarmMuteButton();
    }, 250);
  }
  syncAlarmMuteButton();
}

function checkSnapshotForNewFaults(snap, isInitialLoad = false) {
  if (!snap) return;
  const currentFaults = new Set();

  for (const st of snap.stations || []) {
    if (st.overallStatus === 'issue') {
      currentFaults.add(`st:${st.id}:${st.overallTextTh}`);
    }
  }
  if (snap.teslaStage && !snap.teslaStage.interlocks?.allSafe) {
    currentFaults.add('tesla:interlock_tripped');
  }

  if (currentFaults.size === 0) {
    uiState.knownFaultKeys.clear();
    // หากเคลียร์ปัญหาครบทุกจุดแล้ว ให้หยุดเสียงเตือนที่ยังดังค้างอยู่ทันที
    if (alarmLoopTimer) stopFaultAlarm();
    return;
  }

  let hasNewFault = false;
  for (const key of currentFaults) {
    if (!uiState.knownFaultKeys.has(key)) {
      hasNewFault = true;
    }
  }
  uiState.knownFaultKeys = currentFaults;

  if (hasNewFault && !isInitialLoad) {
    startFaultAlarm(ALARM_DURATION_MS);
  }
}

function authHeaders(extra = {}) {
  return {
    ...(uiState.remoteSessionToken ? { 'X-Remote-Session': uiState.remoteSessionToken } : {}),
    ...extra
  };
}

async function apiGet(url) {
  const res = await fetch(url, { headers: authHeaders() });
  return res.json();
}

async function apiPost(url, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (res.status === 401 && IS_REMOTE_APP) {
    uiState.remoteSessionToken = '';
    sessionStorage.removeItem('ecs_rmt_session');
    syncRemoteLockOverlay();
  }
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

// ---------------- ระบบล็อกรหัสผ่านด้วยเสียง (สำหรับ /remote) ----------------
function syncRemoteLockOverlay() {
  if (!IS_REMOTE_APP) return;
  const overlay = document.getElementById('voice-lock-overlay');
  if (!overlay) return;
  const needLock = Boolean(uiState.snap?.remotePort?.lockRequired);
  const pinBox = document.getElementById('pin-fallback-box');
  if (pinBox) pinBox.hidden = !uiState.snap?.remotePort?.requireToken;
  overlay.hidden = !needLock || Boolean(uiState.remoteSessionToken);
}

function initRemoteVoiceGate() {
  if (!IS_REMOTE_APP) return;
  const lockStatus = document.getElementById('voice-lock-status');
  const micBtn = document.getElementById('btn-mic-speak');

  async function tryUnlock(payload) {
    const res = await fetch('/api/remote/verify-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (data.ok && data.sessionToken) {
      uiState.remoteSessionToken = data.sessionToken;
      sessionStorage.setItem('ecs_rmt_session', data.sessionToken);
      lockStatus.textContent = '✓ ปลดล็อกสำเร็จ';
      syncRemoteLockOverlay();
      showToast('ปลดล็อกรีโมทเรียบร้อย', 'ok');
    } else {
      lockStatus.textContent = `⚠️ ${data.error || 'รหัสไม่ถูกต้อง'}`;
    }
  }

  micBtn?.addEventListener('click', () => {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      lockStatus.textContent = 'แตะช่องด้านล่างแล้วกดปุ่ม 🎤 บนคีย์บอร์ดมือถือเพื่อพูดรหัสเสียง';
      document.getElementById('voice-dictation-input')?.focus();
      return;
    }
    const rec = new SpeechRec();
    rec.lang = uiState.snap?.remotePort?.voiceLang || 'th-TH';
    rec.interimResults = false;
    micBtn.classList.add('is-listening');
    lockStatus.textContent = '🎙 กำลังฟังเสียงพูด...';

    rec.onresult = (ev) => {
      micBtn.classList.remove('is-listening');
      const transcript = ev.results?.[0]?.[0]?.transcript || '';
      document.getElementById('voice-dictation-input').value = transcript;
      tryUnlock({ transcript });
    };
    rec.onerror = () => {
      micBtn.classList.remove('is-listening');
      lockStatus.textContent = 'แตะช่องด้านล่างแล้วใช้ปุ่ม 🎤 บนคีย์บอร์ดมือถือพูดรหัสเสียงได้ทันที';
      document.getElementById('voice-dictation-input')?.focus();
    };
    rec.onend = () => micBtn.classList.remove('is-listening');
    try { rec.start(); } catch { micBtn.classList.remove('is-listening'); }
  });

  document.getElementById('dictation-unlock-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const transcript = document.getElementById('voice-dictation-input').value.trim();
    if (transcript) tryUnlock({ transcript });
  });

  document.getElementById('pin-unlock-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const pin = document.getElementById('pin-fallback-input').value.trim();
    if (pin) tryUnlock({ pin });
  });

  document.getElementById('btn-remote-relock')?.addEventListener('click', () => {
    uiState.remoteSessionToken = '';
    sessionStorage.removeItem('ecs_rmt_session');
    document.getElementById('voice-dictation-input').value = '';
    lockStatus.textContent = 'ล็อกรีโมทแล้ว แตะไมโครโฟนเพื่อพูดปลดล็อก';
    for (const d of document.querySelectorAll('dialog[open]')) d.close();
    syncRemoteLockOverlay();
  });
}

// ---------------- แจ้งข้อความ Toast ----------------
function announceScreenReader(msg) {
  if (typeof document.ariaNotify === 'function') {
    document.ariaNotify(msg);
  } else {
    const live = document.getElementById('sr-live');
    if (live) live.textContent = msg;
  }
}

function restackToasts() {
  const items = Array.from(document.querySelectorAll('#toast-region .toast-item'));
  let offset = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    items[i].style.setProperty('--toast-offset', `${offset}px`);
    offset += (items[i].offsetHeight || 44) + 7;
  }
}

function showToast(message, tone = 'info') {
  if (document.querySelector('dialog:modal')) {
    announceScreenReader(message);
    return;
  }
  const region = document.getElementById('toast-region');
  const item = document.createElement('div');
  item.className = 'toast-item';
  item.setAttribute('popover', 'manual');
  if (tone === 'error') item.style.borderInlineStartColor = '#dc2626';
  else if (tone === 'ok') item.style.borderInlineStartColor = '#16a34a';

  const span = document.createElement('span');
  span.textContent = message;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn btn--xs btn--ghost';
  closeBtn.textContent = '✕';

  const dismiss = () => {
    try { item.hidePopover?.(); } catch {}
    item.remove();
    restackToasts();
  };
  closeBtn.addEventListener('click', dismiss);

  item.append(span, closeBtn);
  region.appendChild(item);
  try { item.showPopover?.(); } catch {}
  restackToasts();
  announceScreenReader(message);

  setTimeout(() => { if (item.isConnected) dismiss(); }, 3500);
}

function installDialogLightDismissFallback() {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }
}

// ---------------- ระบบแท็บมุมมองหลัก & แท็บย่อยใน Remote Port Dialog ----------------
function initTabs() {
  const workspace = document.getElementById('workspace-root');
  const viewTabs = Array.from(document.querySelectorAll('.nav-tabs [role="tab"]'));

  function activateViewTab(tab) {
    const mode = tab.dataset.viewMode;
    workspace.dataset.activeView = mode;
    for (const t of viewTabs) {
      const active = t === tab;
      t.classList.toggle('is-active', active);
      t.setAttribute('aria-selected', String(active));
      t.tabIndex = active ? 0 : -1;
    }
    if (mode === 'lights') document.getElementById('block-lighting').open = true;
    if (mode === 'stations') document.getElementById('block-stations').open = true;
  }

  viewTabs.forEach((tab, idx) => {
    tab.addEventListener('click', () => activateViewTab(tab));
    tab.addEventListener('keydown', (e) => {
      if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const nextIdx =
        e.key === 'Home' ? 0 :
        e.key === 'End' ? viewTabs.length - 1 :
        (idx + (e.key === 'ArrowRight' ? 1 : -1) + viewTabs.length) % viewTabs.length;
      viewTabs[nextIdx].focus();
      activateViewTab(viewTabs[nextIdx]);
    });
  });

  // แท็บย่อยภายในเมนู Remote Port (QR | Voice | TCP)
  const subTabs = Array.from(document.querySelectorAll('.sub-tabs [role="tab"]'));
  function activateSubTab(tab) {
    for (const t of subTabs) {
      const active = t === tab;
      t.classList.toggle('is-active', active);
      t.setAttribute('aria-selected', String(active));
      t.tabIndex = active ? 0 : -1;
      const panel = document.getElementById(t.getAttribute('aria-controls'));
      if (panel) panel.hidden = !active;
    }
  }
  subTabs.forEach((tab, idx) => {
    tab.addEventListener('click', () => activateSubTab(tab));
    tab.addEventListener('keydown', (e) => {
      if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const nextIdx =
        e.key === 'Home' ? 0 :
        e.key === 'End' ? subTabs.length - 1 :
        (idx + (e.key === 'ArrowRight' ? 1 : -1) + subTabs.length) % subTabs.length;
      subTabs[nextIdx].focus();
      activateSubTab(subTabs[nextIdx]);
    });
  });
}

// ---------------- วาดผังโครงสร้าง Top View แบบลายเส้น (รุ่น v34) ----------------
function renderStaticCadMap(mapData) {
  const gGrid = document.getElementById('map-grid');
  const gBldg = document.getElementById('map-bldg');
  const gZones = document.getElementById('map-zones');
  const gPassive = document.getElementById('map-passive');
  const gWalls = document.getElementById('map-walls');
  const gCols = document.getElementById('map-columns');
  const gZLabels = document.getElementById('map-zone-labels');

  for (const [gx, lbl] of [[0, '1'], [7, '2'], [14, '3'], [21, '4'], [28, '5'], [35, '6']]) {
    const px = sx(gx);
    gGrid.appendChild(svgEl('line', {
      x1: px, y1: sy(15.7), x2: px, y2: sy(-3.0),
      stroke: 'var(--cad-grid)', 'stroke-width': 1, 'stroke-dasharray': '6,6'
    }));
    gGrid.appendChild(svgEl('circle', { cx: px, cy: 20, r: 11, fill: 'var(--bg-panel)', stroke: 'var(--cad-bldg-stroke)', 'stroke-width': 1.3 }));
    gGrid.appendChild(svgEl('text', { x: px, y: 24, 'text-anchor': 'middle', 'font-size': 11, 'font-weight': 800, fill: 'var(--cad-label)' }, lbl));
  }
  for (const [gy, lbl] of [[0, 'E'], [7, 'F'], [14, 'G']]) {
    const py = sy(gy);
    gGrid.appendChild(svgEl('line', {
      x1: sx(-1.8), y1: py, x2: sx(39.2), y2: py,
      stroke: 'var(--cad-grid)', 'stroke-width': 1, 'stroke-dasharray': '6,6'
    }));
    gGrid.appendChild(svgEl('circle', { cx: 24, cy: py, r: 11, fill: 'var(--bg-panel)', stroke: 'var(--cad-bldg-stroke)', 'stroke-width': 1.3 }));
    gGrid.appendChild(svgEl('text', { x: 24, y: py + 4, 'text-anchor': 'middle', 'font-size': 11, 'font-weight': 800, fill: 'var(--cad-label)' }, lbl));
  }

  const ax0 = sx(35.45), ay0 = sy(14.8), ax1 = sx(39.3), ay1 = sy(-2.78);
  gBldg.appendChild(svgEl('rect', {
    x: ax0, y: ay0, width: ax1 - ax0, height: ay1 - ay0,
    fill: 'none', stroke: 'var(--cad-bldg-stroke)', 'stroke-width': 1.1, 'stroke-dasharray': '5,4'
  }));
  gBldg.appendChild(svgEl('text', {
    x: (ax0 + ax1) * 0.5, y: sy(6.0), 'text-anchor': 'middle', 'font-size': 12.5, 'font-weight': 700,
    fill: 'var(--cad-sublabel)', transform: `rotate(-90 ${(ax0 + ax1) * 0.5} ${sy(6.0)})`
  }, 'โถงสูงกลางอาคาร 2'));

  const shellPolys = Array.isArray(mapData.geometry.buildingShell)
    ? mapData.geometry.buildingShell
    : (mapData.geometry.buildingShell?.['3'] || []);
  for (const poly of shellPolys) {
    const pts = poly.map(([x, y]) => `${sx(x).toFixed(1)},${sy(y).toFixed(1)}`).join(' ');
    gBldg.appendChild(svgEl('polygon', {
      points: pts, fill: 'var(--cad-bldg-fill)', stroke: 'var(--cad-bldg-stroke)', 'stroke-width': 1
    }));
  }

  for (const z of mapData.zones) {
    const pts = z.pts.map(([x, y]) => `${sx(x).toFixed(1)},${sy(y).toFixed(1)}`).join(' ');
    const poly = svgEl('polygon', {
      points: pts,
      'data-control-zone': z.controlZoneId,
      fill: z.accent,
      'fill-opacity': z.controlZoneId !== 'service' ? '0.07' : '0.03',
      stroke: z.accent,
      'stroke-opacity': '0.45',
      'stroke-width': 1.25,
      'stroke-dasharray': '4,3',
      style: z.controlZoneId !== 'service' ? 'cursor:pointer' : ''
    });
    if (z.controlZoneId === 'tesla') {
      poly.addEventListener('click', openTeslaPopup);
    } else if (z.controlZoneId !== 'service') {
      poly.addEventListener('click', () => selectZoneFilter(z.controlZoneId));
    }
    gZones.appendChild(poly);

    if (z.showLabel) {
      const lx = sx(z.labelX), ly = sy(z.labelY);
      const grp = svgEl('g', { 'pointer-events': 'none', opacity: '0.80' });
      grp.appendChild(svgEl('text', {
        x: lx, y: ly, 'text-anchor': 'middle', 'font-size': 12.5, 'font-weight': 800, fill: 'var(--cad-label)'
      }, z.nameTh));
      gZLabels.appendChild(grp);
    }
  }

  for (const tr of mapData.geometry.trackRails || []) {
    const pts = tr.pts.map(([x, y]) => `${sx(x).toFixed(1)},${sy(y).toFixed(1)}`).join(' ');
    gPassive.appendChild(svgEl('polygon', {
      points: pts, fill: 'none', stroke: '#0284c7', 'stroke-opacity': '0.45', 'stroke-width': 1.4, 'stroke-dasharray': '5,3'
    }));
  }

  for (const p of mapData.geometry.passiveShapes || []) {
    if (p.kind === 'z3acryl') {
      const pts = [];
      for (let a = -23; a <= 78.5; a += 3) {
        const rad = (a * Math.PI) / 180;
        pts.push(`${sx(11.03 + 5.05 * Math.cos(rad)).toFixed(1)},${sy(8.10 + 5.05 * Math.sin(rad)).toFixed(1)}`);
      }
      gPassive.appendChild(svgEl('path', {
        d: `M ${pts[0]} L ${pts.slice(1).join(' L ')}`,
        fill: 'none', stroke: 'var(--cad-passive-stroke)', 'stroke-width': 2.8, 'stroke-dasharray': '8,3'
      }));
    } else if (p.id === 'z1_tree') {
      gPassive.appendChild(svgEl('circle', {
        cx: sx(p.x), cy: sy(p.y), r: 2.15 * SCALE,
        fill: 'none', stroke: 'var(--cad-passive-stroke)', 'stroke-width': 1.2, 'stroke-dasharray': '5,3'
      }));
      gPassive.appendChild(svgEl('circle', {
        cx: sx(p.x), cy: sy(p.y), r: 0.68 * SCALE,
        fill: 'var(--cad-passive-fill)', stroke: 'var(--cad-passive-stroke)', 'stroke-width': 1.4
      }));
    } else if (p.kind === 'teslaroom') {
      gPassive.appendChild(svgEl('polygon', {
        points: obbPtsAttr(p.x, p.y, p.w, p.d, p.rot),
        fill: 'rgba(139, 92, 246, 0.14)', stroke: '#8b5cf6', 'stroke-width': 2.0
      }));
      gPassive.appendChild(svgEl('circle', {
        cx: sx(p.x), cy: sy(p.y), r: 0.34 * SCALE,
        fill: 'none', stroke: '#8b5cf6', 'stroke-width': 1.6, 'stroke-dasharray': '3,2'
      }));
    } else {
      gPassive.appendChild(svgEl('polygon', {
        points: obbPtsAttr(p.x, p.y, p.w, p.d, p.rot),
        fill: 'var(--cad-passive-fill)', stroke: 'var(--cad-passive-stroke)', 'stroke-width': 1.1
      }));
    }
  }

  for (const w of mapData.geometry.walls || []) {
    if (w.kind === 'wall') {
      gWalls.appendChild(svgEl('polygon', {
        points: obbPtsAttr(w.x, w.y, w.w, w.rail ? 0.08 : w.d, w.rot),
        fill: w.rail ? 'none' : 'var(--cad-wall-fill)',
        stroke: 'var(--cad-wall-stroke)',
        'stroke-width': w.rail ? 1.2 : 1.7,
        'stroke-dasharray': w.rail ? '4,2' : ''
      }));
    } else if (w.kind === 'arcwall') {
      gWalls.appendChild(svgEl('path', {
        d: arcBandPath(w.x, w.y, w.r, w.t, w.a0, w.a1, 44),
        fill: 'var(--cad-wall-fill)', stroke: 'var(--cad-wall-stroke)', 'stroke-width': 1.7
      }));
    } else if (w.kind === 'door') {
      gWalls.appendChild(svgEl('polygon', {
        points: obbPtsAttr(w.x, w.y, w.w, w.d + 0.08, w.rot),
        fill: 'var(--bg-map)'
      }));
      if (w.auto) {
        gWalls.appendChild(svgEl('polygon', {
          points: obbPtsAttr(w.x, w.y, w.w, 0.09, w.rot),
          fill: '#38bdf8', stroke: '#0284c7', 'stroke-width': 1.4
        }));
      }
    }
  }

  for (const [cx, cy] of mapData.geometry.columns || []) {
    const px = sx(cx), py = sy(cy), r = 0.255 * SCALE;
    gCols.appendChild(svgEl('circle', { cx: px, cy: py, r, fill: 'var(--cad-col-fill)' }));
    gCols.appendChild(svgEl('line', { x1: px - r + 3, y1: py, x2: px + r - 3, y2: py, stroke: 'var(--cad-col-cross)', 'stroke-width': 1 }));
    gCols.appendChild(svgEl('line', { x1: px, y1: py - r + 3, x2: px, y2: py + r - 3, stroke: 'var(--cad-col-cross)', 'stroke-width': 1 }));
  }
}

// ---------------- อัปเดตโคมไฟและหมุดบนผัง ----------------
function renderLiveMapLayers(snap) {
  if (!uiState.mapData) return;

  const gLight = document.getElementById('map-lighting');
  gLight.replaceChildren();
  for (const zl of snap.zoneLighting) {
    if (uiState.selectedZone !== 'ALL' && zl.zoneId !== uiState.selectedZone) continue;

    for (const [lx, ly] of zl.downlight.points || []) {
      const px = sx(lx), py = sy(ly);
      if (zl.downlight.on) {
        gLight.appendChild(svgEl('circle', { cx: px, cy: py, r: 34, fill: 'url(#glow-downlight)', 'pointer-events': 'none' }));
      }
      gLight.appendChild(svgEl('circle', {
        cx: px, cy: py, r: 4.8,
        fill: zl.downlight.on ? '#fef08a' : '#475569',
        stroke: '#ca8a04', 'stroke-width': 1.5
      }));
    }

    for (const [lx, ly] of zl.tracklight.points || []) {
      const px = sx(lx), py = sy(ly);
      if (zl.tracklight.on) {
        gLight.appendChild(svgEl('circle', { cx: px, cy: py, r: 26, fill: 'url(#glow-tracklight)', 'pointer-events': 'none' }));
      }
      gLight.appendChild(svgEl('rect', {
        x: px - 4.2, y: py - 4.2, width: 8.4, height: 8.4, rx: 2,
        fill: zl.tracklight.on ? '#7dd3fc' : '#475569',
        stroke: '#0284c7', 'stroke-width': 1.4
      }));
    }
  }

  if (snap.teslaStage?.demoActive && uiState.selectedZone === 'ALL') {
    gLight.appendChild(svgEl('circle', {
      cx: sx(31.15), cy: sy(12.8), r: 78, fill: 'url(#glow-tesla)', 'pointer-events': 'none'
    }));
  }

  const gSt = document.getElementById('map-stations');
  gSt.replaceChildren();

  for (const st of snap.stations) {
    const isTesla = st.zoneId === 'tesla';
    const dimmed = uiState.selectedZone !== 'ALL' && st.zoneId !== uiState.selectedZone;
    const px = sx(st.pinX), py = sy(st.pinY);
    const exX = sx(st.x), exY = sy(st.y);

    const grp = svgEl('g', { class: 'station-pin', opacity: dimmed ? '0.24' : '1' });

    if (Math.hypot(px - exX, py - exY) > 18) {
      grp.appendChild(svgEl('line', {
        x1: px, y1: py, x2: exX, y2: exY,
        stroke: '#94a3b8', 'stroke-width': 1.3, 'stroke-dasharray': '3,3'
      }));
      grp.appendChild(svgEl('circle', { cx: exX, cy: exY, r: 4, fill: '#38bdf8' }));
    }

    let bg = isTesla ? '#7c3aed' : '#15803d';
    if (st.overallStatus === 'issue') bg = '#d97706';
    else if (st.overallStatus === 'transition') bg = '#0284c7';
    else if (st.overallStatus === 'off') bg = '#475569';

    if (st.overallStatus === 'issue') {
      grp.appendChild(svgEl('rect', {
        x: px - 86, y: py - 15, width: 172, height: 30, rx: 15,
        fill: 'none', stroke: '#f59e0b', 'stroke-width': 3, class: 'issue-ring'
      }));
    }

    const labelText = isTesla ? '⚡ เทสลาคอยล์' : st.mapLabelTh;
    const boxW = Math.max(138, labelText.length * 7.1 + 20);
    const boxH = 24;
    grp.appendChild(svgEl('rect', {
      x: px - boxW * 0.5, y: py - boxH * 0.5, width: boxW, height: boxH, rx: 12,
      fill: bg, stroke: '#ffffff', 'stroke-width': 1.7
    }));
    grp.appendChild(svgEl('text', {
      x: px, y: py + 4.1, 'text-anchor': 'middle', 'font-size': 11, 'font-weight': 800, fill: '#ffffff'
    }, labelText));

    grp.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isTesla) openTeslaPopup();
      else openStationDialog(st.id);
    });
    gSt.appendChild(grp);
  }
}

// ---------------- อัปเดตแผงควบคุมแบบสั้นกระชับ ไม่ลายตา ----------------
function renderControlPanels(snap) {
  syncRemoteLockOverlay();

  const mainLights = snap.zoneLighting.filter((z) => z.zoneId !== 'tesla');
  const mainStations = snap.stations.filter((s) => s.zoneId !== 'tesla');

  let mainLightsOn = 0;
  for (const z of mainLights) {
    if (z.downlight.on) mainLightsOn++;
    if (z.tracklight.on) mainLightsOn++;
  }
  const mainLightsTotal = mainLights.length * 2;
  const mainPcsOn = mainStations.filter((s) => s.pcState === 'on').length;
  const mainReady = mainStations.filter((s) => s.overallStatus === 'ready').length;
  const mainIssues = mainStations.filter((s) => s.overallStatus === 'issue').length;

  document.getElementById('kpi-lights').textContent = `${mainLightsOn}/${mainLightsTotal}`;
  document.getElementById('kpi-pcs').textContent = `${mainPcsOn}/${mainStations.length}`;

  const kpiReady = document.getElementById('kpi-ready');
  if (mainIssues > 0) {
    kpiReady.textContent = `⚠️ ตรวจสอบ ${mainIssues} จุด`;
    kpiReady.classList.add('has-issue');
  } else {
    kpiReady.textContent = `✓ พร้อม ${mainReady}/${mainStations.length} จุด`;
    kpiReady.classList.remove('has-issue');
  }

  // สถานะปุ่มเทสลาคอยล์บนแถบด้านบน
  const ts = snap.teslaStage;
  if (ts.demoActive && !uiState.teslaDemoStartTs) uiState.teslaDemoStartTs = Date.now();
  if (!ts.demoActive) uiState.teslaDemoStartTs = null;

  const teslaTabBtn = document.getElementById('btn-open-tesla-dlg');
  const teslaLed = document.getElementById('tesla-top-led');
  teslaTabBtn.classList.toggle('is-alert', !ts.interlocks.allSafe);
  teslaLed.className = 'status-led' + (!ts.interlocks.allSafe ? ' is-alert' : ts.demoActive ? ' is-demo' : '');

  // สถานะปุ่ม Remote Port บนแถบด้านบน
  const rp = snap.remotePort;
  if (rp) {
    document.getElementById('remote-top-badge').textContent =
      rp.voiceAuthEnabled ? '🎙' : rp.requireToken ? '🔒' : 'QR';
  }

  // แถบแจ้งเตือนด้านบนสุด
  const issueBanner = document.getElementById('issue-banner');
  const firstIssueStation = snap.stations.find((s) => s.overallStatus === 'issue');
  if (firstIssueStation) {
    issueBanner.hidden = false;
    document.getElementById('issue-banner-title').textContent = firstIssueStation.nameTh;
    document.getElementById('issue-banner-detail').textContent = `— ${firstIssueStation.overallTextTh}`;
    document.getElementById('btn-inspect-first-issue').onclick = () => {
      if (firstIssueStation.zoneId === 'tesla') openTeslaPopup();
      else openStationDialog(firstIssueStation.id);
    };
  } else {
    issueBanner.hidden = true;
  }

  // Block 1: ไฟแสงสว่าง (สวิตช์คลีน ไม่มีข้อความซ้ำซ้อน)
  document.getElementById('summary-badge-lighting').textContent = `${mainLightsOn}/${mainLightsTotal}`;
  const lightGrid = document.getElementById('lighting-zones-grid');
  const visibleLightZones = mainLights.filter(
    (zl) => uiState.selectedZone === 'ALL' || zl.zoneId === uiState.selectedZone
  );
  lightGrid.innerHTML = visibleLightZones
    .map((zl) => `
      <div class="light-zone-card">
        <div class="light-zone-card__title">${escHtml(zl.zoneNameTh)}</div>
        <div class="light-switches-row">
          <button type="button"
            class="light-toggle-btn ${zl.downlight.on ? 'is-on' : ''}"
            data-light-zone="${escHtml(zl.zoneId)}"
            data-light-type="downlight"
            data-next-on="${!zl.downlight.on}">
            <strong>💡 Downlight (${zl.downlight.fixtureCount})</strong>
          </button>

          <button type="button"
            class="light-toggle-btn is-track ${zl.tracklight.on ? 'is-on' : ''}"
            data-light-zone="${escHtml(zl.zoneId)}"
            data-light-type="tracklight"
            data-next-on="${!zl.tracklight.on}">
            <strong>🔦 Tracklight (${zl.tracklight.fixtureCount})</strong>
          </button>
        </div>
      </div>
    `)
    .join('');

  // Block 2: เครื่องเล่น (แถวเดียวกระชับ อ่านง่าย ไม่ลายตา)
  const stBadge = document.getElementById('summary-badge-stations');
  stBadge.className = mainIssues > 0 ? 'badge badge--warn' : 'badge badge--ok';
  stBadge.textContent = mainIssues > 0 ? `⚠️ ${mainIssues}` : `${mainReady}/${mainStations.length}`;

  const q = uiState.searchQuery.trim().toLowerCase();
  const container = document.getElementById('stations-container');
  const groupsHtml = [];

  for (const [zid, zFullTitle] of MAIN_AREA_DEFS) {
    if (uiState.selectedZone !== 'ALL' && uiState.selectedZone !== zid) continue;
    const list = mainStations.filter((st) => {
      if (st.zoneId !== zid) return false;
      if (!q) return true;
      return st.nameTh.toLowerCase().includes(q) || st.app.nameTh.toLowerCase().includes(q);
    });
    if (list.length === 0) continue;

    const pcsOnInGroup = list.filter((s) => s.pcState === 'on').length;
    const issuesInGroup = list.filter((s) => s.overallStatus === 'issue').length;
    const isGroupOpen = !uiState.collapsedSubGroups.has(zid);

    const groupBadge = issuesInGroup > 0
      ? `<span class="badge badge--warn">⚠️ ${issuesInGroup}</span>`
      : `<span class="badge badge--ok">${pcsOnInGroup}/${list.length}</span>`;

    const rowsHtml = list
      .map((st) => {
        const connectedCnt = st.peripherals.filter((p) => p.connected).length;
        const totalCnt = st.peripherals.length;

        let rowCls = 'station-row';
        let dot = '🟢';
        let subInfo = `อุปกรณ์ ${connectedCnt}/${totalCnt} • เสียง ${st.settings.muted ? 'Mute' : `${st.settings.volumePct}%`}`;

        if (st.overallStatus === 'issue') {
          rowCls += ' is-issue';
          dot = '⚠️';
          subInfo = st.overallTextTh;
        } else if (st.overallStatus === 'off') {
          rowCls += ' is-off';
          dot = '⚪';
          subInfo = 'ปิดเครื่อง';
        } else if (st.overallStatus === 'transition') {
          dot = '🔄';
          subInfo = st.overallTextTh;
        }

        const pwrBtn = st.pcState === 'on'
          ? `<button type="button" class="btn btn--xs btn--secondary" data-pc-power="${escHtml(st.id)}" data-act="pc_off">ปิด</button>`
          : `<button type="button" class="btn btn--xs btn--success" data-pc-power="${escHtml(st.id)}" data-act="pc_on">เปิด</button>`;

        return `
          <div class="${rowCls}">
            <div class="station-row__info">
              <div class="station-row__title">${dot} ${st.order}. ${escHtml(st.nameTh)}</div>
              <div class="station-row__sub">${escHtml(subInfo)}</div>
            </div>
            <div class="station-row__btns">
              ${pwrBtn}
              ${st.pcState === 'on' ? `<button type="button" class="btn btn--xs btn--ghost" data-app-act="app_restart" data-st="${escHtml(st.id)}" title="รีสตาร์ทแอป">↻</button>` : ''}
              <button type="button" class="btn btn--xs btn--primary" data-open-station="${escHtml(st.id)}" title="ตั้งค่าหน้าเครื่อง">⚙ ตั้งค่า</button>
            </div>
          </div>
        `;
      })
      .join('');

    groupsHtml.push(`
      <details class="zone-group" data-group-id="${escHtml(zid)}" ${isGroupOpen ? 'open' : ''}>
        <summary class="zone-group__summary">
          <span class="zone-group__title">${escHtml(zFullTitle)}</span>
          ${groupBadge}
          <span class="fold-symbol" aria-hidden="true"></span>
        </summary>
        <div class="zone-group__toolbar">
          <button type="button" class="btn btn--xs btn--ghost" data-zone-pcs="${escHtml(zid)}" data-on="true">▶ เปิดทั้งหมด</button>
          <button type="button" class="btn btn--xs btn--ghost" data-zone-pcs="${escHtml(zid)}" data-on="false">⏹ ปิดทั้งหมด</button>
        </div>
        <div class="zone-group__list">${rowsHtml}</div>
      </details>
    `);
  }

  container.innerHTML = groupsHtml.join('') || `<div class="dlg-box">ไม่พบรายการ</div>`;
  syncZoneGroupsToggleButton();

  if (document.getElementById('tesla-dialog')?.open) refreshTeslaPopup(snap);
  if (document.getElementById('remote-dialog')?.open) refreshRemoteDialogLiveStatus(snap);
  if (uiState.openStationId) refreshOpenStationLiveStatus();
}

// ---------------- Popup เวทีสาธิตเทสลาคอยล์ (ในหน้าโปรแกรม ไม่แยกหน้าต่าง) ----------------
function openTeslaPopup() {
  const dlg = document.getElementById('tesla-dialog');
  uiState.teslaArmed = false;
  if (uiState.snap) refreshTeslaPopup(uiState.snap);
  if (!dlg.open) dlg.showModal();
}

function refreshTeslaPopup(snap) {
  const ts = snap.teslaStage;
  const tl = snap.zoneLighting.find((z) => z.zoneId === 'tesla');
  const st = snap.stations.find((s) => s.id === 'st-tesla-stage');
  if (!ts) return;

  const badge = document.getElementById('tsl-mode-badge');
  if (!ts.interlocks.allSafe) {
    badge.className = 'badge badge--warn';
    badge.textContent = '🚨 ตัดนิรภัย';
    uiState.teslaArmed = false;
  } else if (ts.demoActive) {
    badge.className = 'badge badge--purple';
    badge.textContent = '⚡ กำลังสาธิต';
  } else {
    badge.className = 'badge badge--ok';
    badge.textContent = 'พร้อม';
  }

  // Interlock 3 ปุ่มกะทัดรัด (คลิกจำลอง/ปลดล็อกได้)
  const il = ts.interlocks;
  document.getElementById('tsl-interlock-strip').innerHTML = `
    <span class="il-chip">🔑 กุญแจปกติ</span>
    <button type="button" class="il-chip ${il.glassDoorClosed ? '' : 'is-tripped'}" data-tsl-door="${!il.glassDoorClosed}">
      ${il.glassDoorClosed ? '🚪 ประตูปิดสนิท' : '🚨 ประตูเปิด! (แตะปิด)'}
    </button>
    <button type="button" class="il-chip ${il.eStopClear ? '' : 'is-tripped'}" data-tsl-estop="${!il.eStopClear}">
      ${il.eStopClear ? '🛑 E-Stop ปกติ' : '🚨 กด E-Stop! (แตะปลด)'}
    </button>
  `;

  const armChk = document.getElementById('chk-tsl-arm');
  armChk.checked = uiState.teslaArmed;
  armChk.disabled = !il.allSafe;
  document.getElementById('tsl-arm-box').classList.toggle('is-armed', uiState.teslaArmed);
  document.getElementById('tsl-arm-text').textContent = uiState.teslaArmed
    ? '🔓 ปลดล็อกพร้อมเริ่มสาธิตแล้ว'
    : '🔒 ปลดสลักก่อนเริ่มสาธิต';
  document.getElementById('btn-tsl-start').disabled = !uiState.teslaArmed || !il.allSafe || ts.demoActive;

  document.getElementById('btn-tsl-dl').classList.toggle('is-on', Boolean(tl?.downlight.on));
  document.getElementById('btn-tsl-tl').classList.toggle('is-on', Boolean(ts.backdropLightOn));
  document.getElementById('btn-tsl-pwr').classList.toggle('is-on', Boolean(ts.standbyPowerOn));
  document.getElementById('btn-tsl-aud').classList.toggle('is-on', Boolean(ts.narrationOn));

  document.getElementById('rng-tsl-vol').value = ts.narrationVolumePct;
  document.getElementById('lbl-tsl-vol').textContent = `${ts.narrationVolumePct}%`;
  document.getElementById('chk-tsl-autodim').checked = Boolean(ts.autoDimStageLight);

  if (st) {
    const pwrBtn = st.pcState === 'on'
      ? `<button type="button" class="btn btn--xs btn--secondary" data-pc-power="st-tesla-stage" data-act="pc_off">ปิดคอม</button>`
      : `<button type="button" class="btn btn--xs btn--success" data-pc-power="st-tesla-stage" data-act="pc_on">เปิดคอม</button>`;
    document.getElementById('tsl-pc-bar').innerHTML = `
      <span>🖥 คอมควบคุมเวที: <strong>${st.pcState === 'on' ? 'เปิดอยู่' : 'ปิดอยู่'}</strong></span>
      <div style="display:flex;gap:5px">
        ${pwrBtn}
        ${st.pcState === 'on' ? `<button type="button" class="btn btn--xs btn--ghost" data-app-act="app_restart" data-st="st-tesla-stage">↻ แอป</button>` : ''}
        <button type="button" class="btn btn--xs btn--primary" data-open-station-direct="st-tesla-stage">⚙ ตั้งค่าคิว</button>
      </div>
    `;
  }
}

// ---------------- Collapse / Expand (English & Symbol) ----------------
function syncAllBlocksToggleButton() {
  const blocks = Array.from(document.querySelectorAll('#collapsible-blocks-root > details.ui-block'));
  const anyClosed = blocks.some((d) => !d.open);
  const btn = document.getElementById('btn-toggle-all-blocks');
  if (!btn) return;
  btn.setAttribute('aria-expanded', String(!anyClosed));
  btn.innerHTML = anyClosed
    ? `<span aria-hidden="true">⊞</span> <span>Expand All</span>`
    : `<span aria-hidden="true">⊟</span> <span>Collapse All</span>`;
}

function syncZoneGroupsToggleButton() {
  const groups = Array.from(document.querySelectorAll('#stations-container > details.zone-group'));
  const btn = document.getElementById('btn-toggle-zone-groups');
  if (!btn || groups.length === 0) return;
  const anyClosed = groups.some((d) => !d.open);
  btn.setAttribute('aria-expanded', String(!anyClosed));
  btn.innerHTML = anyClosed
    ? `<span aria-hidden="true">⊞</span> <span>Expand</span>`
    : `<span aria-hidden="true">⊟</span> <span>Collapse</span>`;
}

function initCollapsibleBlocks() {
  document.addEventListener('toggle', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLDetailsElement)) return;
    if (target.classList.contains('ui-block')) {
      syncAllBlocksToggleButton();
    } else if (target.classList.contains('zone-group')) {
      const gid = target.dataset.groupId;
      if (gid) {
        if (target.open) uiState.collapsedSubGroups.delete(gid);
        else uiState.collapsedSubGroups.add(gid);
      }
      syncZoneGroupsToggleButton();
    }
  }, { capture: true });

  document.getElementById('btn-toggle-all-blocks').addEventListener('click', () => {
    const blocks = Array.from(document.querySelectorAll('#collapsible-blocks-root > details.ui-block'));
    const nextOpen = blocks.some((d) => !d.open);
    for (const d of blocks) d.open = nextOpen;
    syncAllBlocksToggleButton();
  });

  document.getElementById('btn-toggle-zone-groups').addEventListener('click', () => {
    const groups = Array.from(document.querySelectorAll('#stations-container > details.zone-group'));
    const nextOpen = groups.some((d) => !d.open);
    for (const d of groups) {
      d.open = nextOpen;
      const gid = d.dataset.groupId;
      if (gid) {
        if (nextOpen) uiState.collapsedSubGroups.delete(gid);
        else uiState.collapsedSubGroups.add(gid);
      }
    }
    syncZoneGroupsToggleButton();
  });
}

// ---------------- Popup Remote Port (QR Code + Voice Auth + TCP) ----------------
async function openRemotePortDialog() {
  const dlg = document.getElementById('remote-dialog');
  try {
    const data = await apiGet('/api/remote/admin-config');
    if (data.ok && data.adminConfig) {
      const cfg = data.adminConfig;
      document.getElementById('rmt-qr-box').innerHTML = cfg.qrSvg || '';
      document.getElementById('rmt-web-url').textContent = cfg.webRemoteUrl;
      document.getElementById('rmt-voice-enabled').checked = Boolean(cfg.voiceAuthEnabled);
      document.getElementById('rmt-voice-phrase').value = cfg.voicePhrase || '';
      document.getElementById('rmt-voice-lang').value = cfg.voiceLang || 'th-TH';
      document.getElementById('rmt-tcp-enabled').checked = Boolean(cfg.tcpEnabled);
      document.getElementById('rmt-tcp-port').value = cfg.configuredTcpPort || 4310;
      document.getElementById('rmt-req-token').checked = Boolean(cfg.requireToken);
      document.getElementById('rmt-token').value = cfg.accessToken || '';

      const ipSel = document.getElementById('rmt-ip-select');
      ipSel.innerHTML = (cfg.lanIps || ['127.0.0.1'])
        .map((ip) => `<option value="${escHtml(ip)}" ${ip === cfg.selectedLanIp ? 'selected' : ''}>IP: ${escHtml(ip)}</option>`)
        .join('');
    }
  } catch {}

  if (uiState.snap) refreshRemoteDialogLiveStatus(uiState.snap);
  if (!dlg.open) dlg.showModal();
}

function refreshRemoteDialogLiveStatus(snap) {
  const rp = snap.remotePort;
  if (!rp) return;

  document.getElementById('rmt-tcp-endpoint').textContent = rp.tcpEnabled && rp.tcpEndpoint
    ? `TCP ${rp.tcpEndpoint}`
    : `HTTP ${rp.restEndpointUrl}`;

  document.getElementById('rmt-clients-status').textContent =
    `เชื่อมต่อ TCP: ${rp.connectedClientsCount} เครื่อง`;

  const lockSummary = document.getElementById('rmt-lock-summary');
  lockSummary.textContent = rp.voiceAuthEnabled
    ? `🎙 ล็อกด้วยเสียงพูด (${rp.voiceLang === 'en-US' ? 'EN' : 'TH'})`
    : rp.requireToken
      ? '🔒 ล็อกด้วยรหัส PIN'
      : '🔓 ไม่ได้ล็อกรหัส';

  const logBox = document.getElementById('rmt-recent-log');
  const logs = snap.remoteCommandLog || [];
  logBox.innerHTML = logs.slice(0, 3).map((item) => `
    <div class="remote-log-item">
      <code>${escHtml(item.command)}</code>
      <span class="muted-small">${item.ok ? '✓' : '✕'} ${escHtml(item.summary)}</span>
    </div>
  `).join('');
}

function runMicrophoneCapture(lang, onResult, onStatus) {
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    onStatus('พิมพ์คำรหัสเสียงลงในช่องได้เลย (มือถือสแกน QR พูดปลดล็อกได้ทันที)');
    return;
  }
  const rec = new SpeechRec();
  rec.lang = lang || 'th-TH';
  rec.interimResults = false;
  onStatus('🎙 กำลังฟังเสียงพูด...');
  rec.onresult = (ev) => onResult(ev.results?.[0]?.[0]?.transcript || '');
  rec.onerror = (ev) => onStatus(`⚠️ (${ev.error}) พิมพ์คำรหัสในช่องได้โดยตรง`);
  try { rec.start(); } catch (err) { onStatus(`⚠️ ${err.message}`); }
}

// ---------------- Popup ตั้งค่าหน้าเครื่อง (ใช้ได้ทั้ง App หลัก และ Remote App) ----------------
function openStationDialog(stationId, allowTesla = false) {
  if (stationId === 'st-tesla-stage' && !allowTesla) {
    openTeslaPopup();
    return;
  }
  const tslDlg = document.getElementById('tesla-dialog');
  if (allowTesla && tslDlg?.open) tslDlg.close();

  const st = uiState.snap?.stations.find((s) => s.id === stationId);
  if (!st) return;
  uiState.openStationId = stationId;

  const dlg = document.getElementById('station-dialog');
  document.getElementById('st-dlg-zone').textContent = st.zoneNameTh;
  document.getElementById('st-dlg-title').textContent = `${st.order}. ${st.nameTh}`;
  document.getElementById('st-dlg-sub').textContent = `PC ${st.pcIp} • Arduino ${st.arduino.ip} • ${st.serviceLocationTh}`;

  renderStationDialogBody(st);
  if (!dlg.open) dlg.showModal();
}

function renderStationDialogBody(st) {
  const body = document.getElementById('st-dlg-body');

  const customFieldsHtml = (st.settingsSchema || [])
    .map((field) => {
      const val = st.settings[field.key];
      if (field.type === 'select') {
        const opts = field.options
          .map((op) => `<option value="${escHtml(op)}" ${val === op ? 'selected' : ''}>${escHtml(op)}</option>`)
          .join('');
        return `
          <div class="form-field">
            <label for="cfg-${escHtml(field.key)}">${escHtml(field.labelTh)}</label>
            <select id="cfg-${escHtml(field.key)}" data-cfg-key="${escHtml(field.key)}">${opts}</select>
          </div>
        `;
      }
      if (field.type === 'range') {
        return `
          <div class="form-field">
            <label for="cfg-${escHtml(field.key)}">${escHtml(field.labelTh)}: <strong id="lbl-${escHtml(field.key)}">${val}%</strong></label>
            <input type="range" id="cfg-${escHtml(field.key)}" min="${field.min}" max="${field.max}" step="${field.step}" value="${val}" data-cfg-key="${escHtml(field.key)}" data-cfg-type="number">
          </div>
        `;
      }
      return `
        <label class="form-inline">
          <span><strong>${escHtml(field.labelTh)}</strong></span>
          <input type="checkbox" switch ${val ? 'checked' : ''} data-cfg-key="${escHtml(field.key)}" data-cfg-type="boolean">
        </label>
      `;
    })
    .join('');

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:10px">
      <div class="dlg-box">
        <h3 class="dlg-box__title">แอปและหน้าจอ</h3>
        <div id="live-screen-box" class="screen-preview"></div>
        <div style="display:flex;flex-wrap:wrap;gap:5px">
          <button type="button" class="btn btn--xs btn--success" data-app-act="app_start" data-st="${escHtml(st.id)}">▶ เปิดแอป</button>
          <button type="button" class="btn btn--xs btn--primary" data-app-act="app_restart" data-st="${escHtml(st.id)}">↻ รีสตาร์ท</button>
          <button type="button" class="btn btn--xs btn--secondary" data-app-act="app_stop" data-st="${escHtml(st.id)}">⏹ ปิดแอป</button>
          <button type="button" class="btn btn--xs btn--ghost" data-app-act="toggle_fullscreen" data-st="${escHtml(st.id)}">⛶ เต็มจอ</button>
          <button type="button" class="btn btn--xs btn--secondary" data-quick-cmd="reset_round" data-st="${escHtml(st.id)}">🔄 เริ่มรอบใหม่</button>
          <button type="button" class="btn btn--xs btn--secondary" data-quick-cmd="calibrate" data-st="${escHtml(st.id)}">🎯 ปรับเทียบ</button>
        </div>
      </div>

      <div class="dlg-box">
        <div style="display:flex;align-items:center;justify-content:space-between">
          <h3 class="dlg-box__title">อุปกรณ์ต่อพ่วง</h3>
          <button type="button" class="btn btn--xs btn--ghost" data-quick-cmd="rescan_peripherals" data-st="${escHtml(st.id)}">🔍 เช็กใหม่</button>
        </div>
        <div id="live-periph-list" class="periph-list"></div>
      </div>

      <div class="dlg-box">
        <h3 class="dlg-box__title">บอร์ด Arduino รีเลย์คอมพิวเตอร์</h3>
        <div id="live-relay-status" class="muted-small" style="color:var(--accent);font-weight:700"></div>
        <div style="display:flex;flex-wrap:wrap;gap:5px">
          <button type="button" class="btn btn--xs btn--success" data-pc-power="${escHtml(st.id)}" data-act="pc_on">▶ เปิดคอม</button>
          <button type="button" class="btn btn--xs btn--secondary" data-pc-power="${escHtml(st.id)}" data-act="pc_off">⏹ ปิดคอม</button>
          <button type="button" class="btn btn--xs btn--danger" data-pc-power="${escHtml(st.id)}" data-act="pc_force_reset">⚡ รีเซ็ตค้าง 5 วินาที</button>
        </div>
      </div>
    </div>

    <form id="station-settings-form" class="dlg-box">
      <h3 class="dlg-box__title">ตั้งค่าหน้าเครื่อง</h3>
      <div class="form-grid">
        <div class="form-field">
          <label for="cfg-vol">ระดับเสียง: <strong id="lbl-vol">${st.settings.volumePct}%</strong></label>
          <input type="range" id="cfg-vol" min="0" max="100" step="5" value="${st.settings.volumePct}" data-cfg-key="volumePct" data-cfg-type="number">
        </div>

        <label class="form-inline">
          <span>ปิดเสียง (Mute)</span>
          <input type="checkbox" switch ${st.settings.muted ? 'checked' : ''} data-cfg-key="muted" data-cfg-type="boolean">
        </label>

        <div class="field-two">
          <div class="form-field">
            <label for="cfg-lang">ภาษา</label>
            <select id="cfg-lang" data-cfg-key="language">
              ${['ภาษาไทย', 'ภาษาอังกฤษ', 'สองภาษา (ไทย-อังกฤษ)']
                .map((l) => `<option value="${l}" ${st.settings.language === l ? 'selected' : ''}>${l}</option>`)
                .join('')}
            </select>
          </div>
          <div class="form-field">
            <label for="cfg-idle">รีเซ็ตเมื่อว่าง</label>
            <select id="cfg-idle" data-cfg-key="idleTimeoutSec" data-cfg-type="number">
              ${[30, 45, 60, 90, 120]
                .map((sec) => `<option value="${sec}" ${Number(st.settings.idleTimeoutSec) === sec ? 'selected' : ''}>${sec} วินาที</option>`)
                .join('')}
            </select>
          </div>
        </div>

        <label class="form-inline">
          <span>เปิดแอปอัตโนมัติเมื่อเปิดเครื่อง</span>
          <input type="checkbox" switch ${st.settings.autoStartApp ? 'checked' : ''} data-cfg-key="autoStartApp" data-cfg-type="boolean">
        </label>

        <hr style="border:none;border-top:1px solid var(--border);margin:2px 0">
        ${customFieldsHtml}
      </div>

      <div style="margin-top:auto;padding-top:10px;display:flex;justify-content:flex-end">
        <button type="submit" class="btn btn--primary">💾 บันทึกค่าลงเครื่อง</button>
      </div>
    </form>
  `;

  body.querySelectorAll('input[type="range"]').forEach((rng) => {
    rng.addEventListener('input', () => {
      const key = rng.dataset.cfgKey;
      const lbl = document.getElementById(key === 'volumePct' ? 'lbl-vol' : `lbl-${key}`);
      if (lbl) lbl.textContent = `${rng.value}%`;
    });
  });

  body.querySelector('#station-settings-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const newSettings = {};
    form.querySelectorAll('[data-cfg-key]').forEach((el) => {
      const key = el.dataset.cfgKey;
      const dtype = el.dataset.cfgType;
      if (dtype === 'boolean') newSettings[key] = el.checked;
      else if (dtype === 'number') newSettings[key] = Number(el.value);
      else newSettings[key] = el.value;
    });
    try {
      const out = await apiPost(`/api/stations/${st.id}/app`, {
        action: 'update_settings',
        settings: newSettings
      });
      document.getElementById('station-dialog').close();
      showToast(out.message || 'บันทึกการตั้งค่าแล้ว', 'ok');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  refreshOpenStationLiveStatus();
}

function refreshOpenStationLiveStatus() {
  if (!uiState.openStationId || !uiState.snap) return;
  const st = uiState.snap.stations.find((s) => s.id === uiState.openStationId);
  if (!st) return;

  const screenBox = document.getElementById('live-screen-box');
  const periphBox = document.getElementById('live-periph-list');
  const relayBox = document.getElementById('live-relay-status');
  if (!screenBox || !periphBox || !relayBox) return;

  const stateMap = {
    running: st.fullscreen ? '🟢 ทำงานปกติ (เต็มจอ)' : '🟡 ทำงาน (หน้าต่างย่อ)',
    starting: '🔵 กำลังเปิด...',
    stopped: '⚪ ปิดอยู่',
    frozen: '🔴 แอปค้าง'
  };

  screenBox.innerHTML = `
    <div class="screen-preview__status">${st.pcState === 'on' ? stateMap[st.appStatus] : '⚪ คอมพิวเตอร์ปิดอยู่'}</div>
    <div style="font-weight:800;font-size:13.2px">${escHtml(st.app.nameTh)}</div>
    <div style="font-size:11.5px;color:#cbd5e1">
      ${st.pcState === 'on' ? `CPU ${st.cpuPct}% • RAM ${st.ramPct}% • ${st.tempC}°C` : 'กดเปิดคอมด้านล่างเพื่อเริ่มทำงาน'}
    </div>
  `;

  periphBox.innerHTML = st.peripherals
    .map((p) => `
      <div class="periph-item ${p.connected ? '' : 'is-missing'}">
        <div>
          <strong>${p.connected ? '🟢' : '🔴'} ${escHtml(p.nameTh)}</strong>
          <div class="muted-small">${escHtml(p.port)}</div>
        </div>
        <button type="button" class="btn btn--xs ${p.connected ? 'btn--ghost' : 'btn--success'}"
          data-toggle-periph="${escHtml(p.id)}"
          data-st="${escHtml(st.id)}">
          ${p.connected ? 'จำลองหลุด' : 'ต่อกลับ'}
        </button>
      </div>
    `)
    .join('');

  relayBox.textContent = st.relayLastActionTh;
}

// ---------------- กรองโซน ซูมผัง และผูกเหตุการณ์ทั้งหมด ----------------
function selectZoneFilter(zoneId) {
  uiState.selectedZone = zoneId;
  document.querySelectorAll('.zone-chip').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.zone === zoneId);
  });
  document.querySelectorAll('[data-control-zone]').forEach((poly) => {
    const cz = poly.getAttribute('data-control-zone');
    const highlight = zoneId !== 'ALL' && cz === zoneId;
    poly.setAttribute('fill-opacity', highlight ? '0.20' : (cz === 'service' ? '0.03' : '0.07'));
    poly.setAttribute('stroke-width', highlight ? '2.6' : '1.25');
  });

  if (uiState.snap) {
    renderLiveMapLayers(uiState.snap);
    renderControlPanels(uiState.snap);
  }
}

function applyViewportTransform() {
  document.getElementById('viewport-transform').setAttribute(
    'transform',
    `translate(${uiState.panX.toFixed(1)} ${uiState.panY.toFixed(1)}) scale(${uiState.zoom.toFixed(3)})`
  );
  document.getElementById('svg-stage')?.classList.toggle('is-zoomed', uiState.zoom > 1.05);
}

function initSvgPanZoom() {
  const stage = document.getElementById('svg-stage');
  const svg = document.getElementById('topview-svg');
  const workspace = document.getElementById('workspace-root');
  let dragging = false;
  let startX = 0, startY = 0;

  stage.addEventListener('wheel', (e) => {
    // ในโหมดจอแนวตั้ง/รีโมท หากไม่ได้กด Ctrl ให้เลื่อนหน้าจอตามปกติ ไม่ดักล้อเมาส์ค้างไว้ที่ผัง
    const isStacked = window.innerWidth <= 1180 || window.innerHeight >= window.innerWidth;
    if (isStacked && workspace?.dataset.activeView === 'split' && !e.ctrlKey) {
      return;
    }
    e.preventDefault();
    uiState.zoom = Math.max(0.65, Math.min(3.2, uiState.zoom * (e.deltaY < 0 ? 1.12 : 0.89)));
    applyViewportTransform();
  }, { passive: false });

  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.station-pin') || e.target.closest('.map-legend')) return;
    // บนจอมือถือ/ทัชสกรีน เมื่อไม่ได้ซูมขยายผังในโหมด Split ให้ปล่อยนิ้วปัดเลื่อนหน้าเมนูขึ้น-ลงได้อิสระ
    if (e.pointerType === 'touch' && uiState.zoom <= 1.05 && workspace?.dataset.activeView === 'split') {
      return;
    }
    dragging = true;
    startX = e.clientX - uiState.panX;
    startY = e.clientY - uiState.panY;
    stage.classList.add('is-panning');
  });
  window.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    uiState.panX = e.clientX - startX;
    uiState.panY = e.clientY - startY;
    applyViewportTransform();
  });
  window.addEventListener('pointerup', () => {
    dragging = false;
    stage.classList.remove('is-panning');
  });

  document.getElementById('btn-zoom-in').addEventListener('click', () => {
    uiState.zoom = Math.min(3.2, uiState.zoom * 1.2);
    applyViewportTransform();
  });
  document.getElementById('btn-zoom-out').addEventListener('click', () => {
    uiState.zoom = Math.max(0.65, uiState.zoom / 1.2);
    applyViewportTransform();
  });
  document.getElementById('btn-zoom-reset').addEventListener('click', () => {
    uiState.zoom = 1.0; uiState.panX = 0; uiState.panY = 0;
    applyViewportTransform();
  });

  document.getElementById('chk-layer-lights').addEventListener('change', (e) => {
    document.getElementById('map-lighting').style.display = e.target.checked ? '' : 'none';
  });

  document.getElementById('btn-export-svg').addEventListener('click', async () => {
    const raw = '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(svg);
    const defaultName = `ผังสถานะนิทรรศการเมืองไฟฟ้า_${uiState.selectedZone}.svg`;
    if (window.ecsDesktop?.isElectron) {
      const res = await window.ecsDesktop.saveSvgFile(raw, defaultName);
      if (res?.ok) showToast(`บันทึกไฟล์ SVG แล้ว`, 'ok');
      return;
    }
    const blob = new Blob([raw], { type: 'image/svg+xml;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = defaultName;
    a.click();
    URL.revokeObjectURL(a.href);
  });
}

function wireUiActions() {
  document.querySelectorAll('.zone-chip').forEach((btn) => {
    btn.addEventListener('click', () => selectZoneFilter(btn.dataset.zone));
  });

  document.getElementById('btn-open-tesla-dlg').addEventListener('click', openTeslaPopup);
  document.getElementById('btn-open-remote-dlg').addEventListener('click', openRemotePortDialog);

  // นาฬิกานับเวลารอบสาธิตใน Popup เทสลาคอยล์
  setInterval(() => {
    const el = document.getElementById('tsl-timer');
    if (!el) return;
    if (!uiState.teslaDemoStartTs) {
      el.textContent = '00:00';
      return;
    }
    const sec = Math.max(0, Math.floor((Date.now() - uiState.teslaDemoStartTs) / 1000));
    el.textContent = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  }, 500);

  // ปุ่มใน Popup เทสลาคอยล์
  document.getElementById('chk-tsl-arm').addEventListener('change', (e) => {
    uiState.teslaArmed = e.target.checked;
    if (uiState.snap) refreshTeslaPopup(uiState.snap);
  });
  document.getElementById('btn-tsl-cutoff').addEventListener('click', async () => {
    uiState.teslaArmed = false;
    await apiPost('/api/tesla', { action: 'emergency_cutoff' });
  });
  document.getElementById('btn-tsl-start').addEventListener('click', async () => {
    if (!uiState.teslaArmed) return;
    uiState.teslaArmed = false;
    await apiPost('/api/tesla', { action: 'demo_start' });
  });
  document.getElementById('btn-tsl-stop').addEventListener('click', async () => {
    uiState.teslaArmed = false;
    await apiPost('/api/tesla', { action: 'demo_stop' });
  });
  document.getElementById('btn-tsl-dl').addEventListener('click', async () => {
    const tl = uiState.snap?.zoneLighting?.find((z) => z.zoneId === 'tesla');
    if (tl) await apiPost('/api/lighting/tesla', { lightType: 'downlight', on: !tl.downlight.on });
  });
  document.getElementById('btn-tsl-tl').addEventListener('click', () => apiPost('/api/tesla', { action: 'toggle_backdrop' }));
  document.getElementById('btn-tsl-pwr').addEventListener('click', () => apiPost('/api/tesla', { action: 'toggle_standby' }));
  document.getElementById('btn-tsl-aud').addEventListener('click', () => apiPost('/api/tesla', { action: 'toggle_narration' }));
  document.getElementById('rng-tsl-vol').addEventListener('input', (e) => {
    document.getElementById('lbl-tsl-vol').textContent = `${e.target.value}%`;
  });
  document.getElementById('rng-tsl-vol').addEventListener('change', (e) => {
    apiPost('/api/tesla', { action: 'set_volume', volumePct: Number(e.target.value) });
  });
  document.getElementById('chk-tsl-autodim').addEventListener('change', (e) => {
    apiPost('/api/tesla', { action: 'set_auto_dim', autoDimStageLight: e.target.checked });
  });

  document.getElementById('station-dialog').addEventListener('close', () => {
    uiState.openStationId = null;
  });

  const confirmDialog = document.getElementById('confirm-dialog');
  function openConfirm(title, desc, fn) {
    document.getElementById('confirm-dialog-title').textContent = title;
    document.getElementById('confirm-dialog-desc').textContent = desc;
    uiState.pendingConfirmAction = fn;
    confirmDialog.returnValue = '';
    confirmDialog.showModal();
  }
  confirmDialog.addEventListener('close', async () => {
    const choice = confirmDialog.returnValue;
    confirmDialog.returnValue = '';
    if (choice === 'confirm' && uiState.pendingConfirmAction) {
      const fn = uiState.pendingConfirmAction;
      uiState.pendingConfirmAction = null;
      await fn();
    }
  });

  document.getElementById('btn-morning-start').addEventListener('click', () => {
    openConfirm(
      'เปิดระบบนิทรรศการหลัก',
      'เปิดไฟและคอมพิวเตอร์โถงทางเข้า + Zone 1–4 ทั้ง 13 จุด (เวทีเทสลาคอยล์แยกควบคุมใน Popup)',
      async () => {
        await apiPost('/api/system/startup');
        showToast('เปิดระบบหลักเรียบร้อย', 'ok');
      }
    );
  });

  document.getElementById('btn-evening-stop').addEventListener('click', () => {
    openConfirm(
      'ปิดระบบนิทรรศการทั้งหมด',
      'Shutdown คอมพิวเตอร์ทุกจุด ตัดไฟเวทีเทสลาคอยล์ และปิดไฟแสงสว่างทุกพื้นที่',
      async () => {
        await apiPost('/api/system/shutdown');
        showToast('ปิดระบบทั้งหมดเรียบร้อย', 'ok');
      }
    );
  });

  document.getElementById('btn-lights-exh').addEventListener('click', async () => {
    await apiPost('/api/lighting/all', { mode: 'exhibition' });
    showToast('เปิดไฟโหมดจัดแสดงแล้ว', 'ok');
  });
  document.getElementById('btn-lights-all-on').addEventListener('click', async () => {
    await apiPost('/api/lighting/all', { mode: 'all_on' });
    showToast('เปิดไฟครบทุกดวงแล้ว', 'ok');
  });
  document.getElementById('btn-lights-all-off').addEventListener('click', async () => {
    await apiPost('/api/lighting/all', { mode: 'all_off' });
    showToast('ปิดไฟทั้งหมดแล้ว');
  });

  document.getElementById('station-search').addEventListener('input', (e) => {
    uiState.searchQuery = e.target.value;
    if (uiState.snap) renderControlPanels(uiState.snap);
  });

  // Remote Port Dialog Events
  document.getElementById('rmt-ip-select').addEventListener('change', async (e) => {
    const data = await apiGet(`/api/remote/qr?ip=${encodeURIComponent(e.target.value)}`);
    if (data.ok) {
      document.getElementById('rmt-qr-box').innerHTML = data.qrSvg;
      document.getElementById('rmt-web-url').textContent = data.url;
    }
  });
  document.getElementById('btn-open-web-remote').addEventListener('click', () => {
    window.open(uiState.isStandaloneWeb ? './remote.html' : '/remote', '_blank');
  });
  document.getElementById('btn-copy-web-remote').addEventListener('click', async () => {
    const url = document.getElementById('rmt-web-url').textContent;
    try { await navigator.clipboard.writeText(url); } catch {}
    document.getElementById('rmt-lock-summary').textContent = `✓ คัดลอกแล้ว: ${url}`;
  });

  document.querySelectorAll('[data-voice-preset]').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.getElementById('rmt-voice-phrase').value = chip.dataset.voicePreset;
      document.getElementById('rmt-voice-lang').value = chip.dataset.lang || 'th-TH';
    });
  });

  document.getElementById('btn-dictate-phrase').addEventListener('click', () => {
    const lang = document.getElementById('rmt-voice-lang').value;
    const fb = document.getElementById('voice-test-feedback');
    runMicrophoneCapture(lang, (spoken) => {
      document.getElementById('rmt-voice-phrase').value = spoken.trim();
      fb.textContent = `✓ ตั้งคำใหม่: "${spoken.trim()}" (กดบันทึกเพื่อใช้งาน)`;
    }, (msg) => { fb.textContent = msg; });
  });

  document.getElementById('btn-test-voice-match').addEventListener('click', () => {
    const lang = document.getElementById('rmt-voice-lang').value;
    const targetPhrase = document.getElementById('rmt-voice-phrase').value;
    const fb = document.getElementById('voice-test-feedback');
    runMicrophoneCapture(lang, (spoken) => {
      const exp = normalizePhraseClient(targetPhrase);
      const got = normalizePhraseClient(spoken);
      fb.textContent = exp && (got === exp || (exp.length >= 4 && got.includes(exp)))
        ? `🟢 ตรงกัน ("${spoken}")`
        : `🟠 ไม่ตรง ได้ยินว่า "${spoken}"`;
    }, (msg) => { fb.textContent = msg; });
  });

  document.getElementById('remote-config-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      const out = await apiPost('/api/remote/config', {
        voiceAuthEnabled: document.getElementById('rmt-voice-enabled').checked,
        voicePhrase: document.getElementById('rmt-voice-phrase').value.trim(),
        voiceLang: document.getElementById('rmt-voice-lang').value,
        selectedLanIp: document.getElementById('rmt-ip-select').value,
        tcpEnabled: document.getElementById('rmt-tcp-enabled').checked,
        tcpPort: Number(document.getElementById('rmt-tcp-port').value),
        requireToken: document.getElementById('rmt-req-token').checked,
        accessToken: document.getElementById('rmt-token').value.trim()
      });
      if (out.adminConfig?.qrSvg) {
        document.getElementById('rmt-qr-box').innerHTML = out.adminConfig.qrSvg;
        document.getElementById('rmt-web-url').textContent = out.adminConfig.webRemoteUrl;
      }
      document.getElementById('voice-test-feedback').textContent = '✓ บันทึกเรียบร้อย';
    } catch (err) {
      document.getElementById('voice-test-feedback').textContent = `⚠️ ${err.message}`;
    }
  });

  document.querySelectorAll('[data-rmt-cmd]').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.getElementById('rmt-test-input').value = chip.dataset.rmtCmd;
    });
  });

  document.getElementById('btn-run-rmt-test').addEventListener('click', async () => {
    const rawCommand = document.getElementById('rmt-test-input').value.trim();
    if (!rawCommand) return;
    const outPre = document.getElementById('rmt-test-output');
    try {
      const json = await apiPost('/api/remote/command', { rawCommand, adminTest: true });
      outPre.hidden = false;
      outPre.textContent = JSON.stringify(json, null, 2);
    } catch (err) {
      outPre.hidden = false;
      outPre.textContent = err.message;
    }
  });

  // Drills
  const drillDialog = document.getElementById('drill-dialog');
  document.getElementById('btn-open-drills').addEventListener('click', () => drillDialog.showModal());
  drillDialog.querySelectorAll('[data-drill]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      drillDialog.close();
      await apiPost(`/api/drills/${btn.dataset.drill}`);
      showToast('จำลองเหตุการณ์แล้ว', 'error');
    });
  });
  document.getElementById('btn-drill-clear').addEventListener('click', async () => {
    drillDialog.close();
    await apiPost('/api/drills/clear_all');
    showToast('คืนค่าปกติทุกจุดแล้ว', 'ok');
  });

  // Delegated Clicks
  document.body.addEventListener('click', async (e) => {
    const tslDoor = e.target.closest('[data-tsl-door]');
    if (tslDoor) {
      await apiPost('/api/tesla', { action: 'set_interlock', glassDoorClosed: tslDoor.dataset.tslDoor === 'true' });
      return;
    }
    const tslEstop = e.target.closest('[data-tsl-estop]');
    if (tslEstop) {
      await apiPost('/api/tesla', { action: 'set_interlock', eStopClear: tslEstop.dataset.tslEstop === 'true' });
      return;
    }
    const directSt = e.target.closest('[data-open-station-direct]');
    if (directSt) {
      openStationDialog(directSt.dataset.openStationDirect, true);
      return;
    }

    const lgtBtn = e.target.closest('[data-light-zone]');
    if (lgtBtn) {
      try {
        await apiPost(`/api/lighting/${lgtBtn.dataset.lightZone}`, {
          lightType: lgtBtn.dataset.lightType,
          on: lgtBtn.dataset.nextOn === 'true'
        });
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }

    const zonePcsBtn = e.target.closest('[data-zone-pcs]');
    if (zonePcsBtn) {
      const powerOn = zonePcsBtn.dataset.on === 'true';
      await apiPost(`/api/zones/${zonePcsBtn.dataset.zonePcs}/pcs`, { powerOn });
      showToast(`${powerOn ? 'เปิด' : 'ปิด'}คอมทั้งกลุ่มแล้ว`, 'ok');
      return;
    }

    const pcBtn = e.target.closest('[data-pc-power]');
    if (pcBtn) {
      try {
        const out = await apiPost(`/api/stations/${pcBtn.dataset.pcPower}/power`, { action: pcBtn.dataset.act });
        showToast(out.message || 'ส่งคำสั่งรีเลย์แล้ว', 'ok');
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }

    const appBtn = e.target.closest('[data-app-act]');
    if (appBtn) {
      try {
        const out = await apiPost(`/api/stations/${appBtn.dataset.st}/app`, { action: appBtn.dataset.appAct });
        showToast(out.message || 'สำเร็จ', 'ok');
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }

    const quickBtn = e.target.closest('[data-quick-cmd]');
    if (quickBtn) {
      try {
        const out = await apiPost(`/api/stations/${quickBtn.dataset.st}/app`, {
          action: 'quick_command',
          command: quickBtn.dataset.quickCmd
        });
        showToast(out.message, 'ok');
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }

    const periphBtn = e.target.closest('[data-toggle-periph]');
    if (periphBtn) {
      try {
        await apiPost(`/api/stations/${periphBtn.dataset.st}/app`, {
          action: 'toggle_peripheral',
          peripheralId: periphBtn.dataset.togglePeriph
        });
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }

    const openStBtn = e.target.closest('[data-open-station]');
    if (openStBtn) openStationDialog(openStBtn.dataset.openStation);
  });

  // System Settings Dialog
  const settingsDialog = document.getElementById('settings-dialog');
  const metaScheme = document.querySelector('meta[name="color-scheme"]');

  function syncSchemeRadios() {
    let stored = null;
    try { stored = localStorage.getItem('color-scheme'); } catch {}
    const val = stored === 'dark' || stored === 'light' ? stored : 'system';
    const radio = settingsDialog.querySelector(`input[name="scheme-opt"][value="${val}"]`);
    if (radio) radio.checked = true;
    document.getElementById('os-scheme-hint').textContent =
      window.matchMedia('(prefers-color-scheme: dark)').matches ? 'Dark' : 'Light';
  }

  settingsDialog.querySelectorAll('input[name="scheme-opt"]').forEach((r) => {
    r.addEventListener('change', () => {
      if (r.value === 'system') {
        try { localStorage.removeItem('color-scheme'); } catch {}
        metaScheme.content = 'light dark';
      } else {
        try { localStorage.setItem('color-scheme', r.value); } catch {}
        metaScheme.content = r.value;
      }
    });
  });

  // ปลดล็อก AudioContext อัตโนมัติเมื่อผู้ใช้คลิกหรือแตะหน้าจอครั้งแรก
  document.addEventListener('pointerdown', () => { getAlarmAudioContext(); }, { once: true });
  document.getElementById('btn-mute-active-alarm')?.addEventListener('click', stopFaultAlarm);

  // ตั้งค่าเสียงแจ้งเตือน 8 วินาที ในหน้าต่าง Settings
  const chkSound = document.getElementById('cfg-sound-enabled');
  const rngSoundVol = document.getElementById('cfg-sound-vol');
  const lblSoundVol = document.getElementById('lbl-sound-vol');

  chkSound?.addEventListener('change', () => {
    uiState.alarmSoundEnabled = chkSound.checked;
    try { localStorage.setItem('ecs_alarm_sound_enabled', chkSound.checked ? '1' : '0'); } catch {}
    if (!chkSound.checked) stopFaultAlarm();
  });
  rngSoundVol?.addEventListener('input', () => {
    uiState.alarmVolumePct = Number(rngSoundVol.value);
    if (lblSoundVol) lblSoundVol.textContent = `${rngSoundVol.value}%`;
    try { localStorage.setItem('ecs_alarm_sound_vol', String(rngSoundVol.value)); } catch {}
  });
  document.getElementById('btn-test-alarm')?.addEventListener('click', () => {
    startFaultAlarm(ALARM_DURATION_MS, true);
  });
  document.getElementById('btn-stop-test-alarm')?.addEventListener('click', stopFaultAlarm);

  document.getElementById('btn-open-settings').addEventListener('click', () => {
    syncSchemeRadios();
    if (chkSound) chkSound.checked = Boolean(uiState.alarmSoundEnabled);
    if (rngSoundVol) rngSoundVol.value = uiState.alarmVolumePct;
    if (lblSoundVol) lblSoundVol.textContent = `${uiState.alarmVolumePct}%`;
    const cfg = uiState.snap?.notifyConfig || {};
    document.getElementById('cfg-notify-enabled').checked = Boolean(cfg.enabled);
    document.getElementById('cfg-webhook-url').value = cfg.webhookUrl || '';
    document.getElementById('cfg-tg-chat').value = cfg.telegramChatId || '';
    document.getElementById('webhook-test-status').textContent = '';
    settingsDialog.showModal();
  });

  document.getElementById('btn-save-settings').addEventListener('click', async () => {
    await apiPost('/api/settings/notifications', {
      enabled: document.getElementById('cfg-notify-enabled').checked,
      webhookUrl: document.getElementById('cfg-webhook-url').value,
      telegramBotToken: document.getElementById('cfg-tg-token').value,
      telegramChatId: document.getElementById('cfg-tg-chat').value
    });
    settingsDialog.close();
    showToast('บันทึกการตั้งค่าแล้ว', 'ok');
  });

  document.getElementById('btn-test-webhook').addEventListener('click', async () => {
    const statusEl = document.getElementById('webhook-test-status');
    statusEl.textContent = 'กำลังส่ง...';
    const out = await apiPost('/api/settings/notifications/test');
    statusEl.textContent = out.deliveries?.length ? 'ส่งแล้ว' : 'พร้อมใช้งาน (ยังไม่ได้ผูก URL)';
  });
}

// ---------------- Bootstrap (รองรับทั้ง Electron/Node Server และ GitHub Pages Static Web) ----------------
async function bootstrap() {
  installDialogLightDismissFallback();
  initTabs();
  initCollapsibleBlocks();
  initRemoteVoiceGate();
  initSvgPanZoom();
  wireUiActions();

  let virtualStream = null;
  let hasLiveServer = false;
  try {
    const probe = await fetch('/api/state', { cache: 'no-store' });
    const ct = probe.headers.get('content-type') || '';
    if (probe.ok && ct.includes('application/json')) {
      hasLiveServer = true;
    }
  } catch {}

  if (!hasLiveServer) {
    const { initStandaloneWebEngine } = await import('./standalone_web.js');
    const standalone = await initStandaloneWebEngine();
    virtualStream = standalone.virtualStream;
    uiState.isStandaloneWeb = true;
  }

  const [mapRes, stateRes] = await Promise.all([
    fetch('/api/map-data'),
    fetch('/api/state')
  ]);
  uiState.mapData = await mapRes.json();
  uiState.snap = await stateRes.json();
  checkSnapshotForNewFaults(uiState.snap, true);

  renderStaticCadMap(uiState.mapData);
  renderLiveMapLayers(uiState.snap);
  renderControlPanels(uiState.snap);

  if (window.ecsDesktop?.isElectron) {
    const btnCsv = document.getElementById('btn-export-csv');
    const btnFs = document.getElementById('btn-fullscreen');
    const btnFpFolder = document.getElementById('btn-open-fp-folder');
    const rtInfo = document.getElementById('desktop-runtime-info');

    if (btnCsv) btnCsv.hidden = false;
    if (btnFs) btnFs.hidden = false;
    if (btnFpFolder) btnFpFolder.hidden = false;

    window.ecsDesktop.getAppInfo().then((info) => {
      const lan = info.lanUrls?.[0] || `http://127.0.0.1:${info.port}`;
      if (rtInfo) {
        rtInfo.hidden = false;
        rtInfo.innerHTML = `Electron Desktop • Remote: <code>${escHtml(lan)}/remote</code>`;
      }
    });

    btnFs?.addEventListener('click', () => window.ecsDesktop.toggleFullscreen());
    btnCsv?.addEventListener('click', async () => {
      const res = await window.ecsDesktop.exportIncidentCsv();
      if (res?.ok) showToast(`บันทึกรายงาน CSV แล้ว`, 'ok');
    });
    btnFpFolder?.addEventListener('click', () => window.ecsDesktop.openFloorplansFolder());

    window.ecsDesktop.onFocusNode(({ sourceCode }) => {
      if (sourceCode === 'st-tesla-stage') openTeslaPopup();
      else if (sourceCode) openStationDialog(sourceCode);
    });
    window.ecsDesktop.onDesktopToast(({ message, tone }) => showToast(message, tone || 'info'));

    window.ecsDesktop.notifyRendererReady({
      svgCount: document.querySelectorAll('#topview-svg *').length,
      stationsCount: uiState.snap?.stations?.length || 0
    });
  }

  const connPill = document.getElementById('conn-pill');
  if (uiState.isStandaloneWeb) {
    connPill.textContent = 'Web Demo';
  }
  const es = virtualStream || new EventSource('/api/stream');
  es.addEventListener('state', (ev) => {
    connPill.textContent = uiState.isStandaloneWeb ? 'Web Demo' : 'ออนไลน์';
    connPill.classList.remove('is-offline');
    uiState.snap = JSON.parse(ev.data);
    checkSnapshotForNewFaults(uiState.snap, false);
    renderLiveMapLayers(uiState.snap);
    renderControlPanels(uiState.snap);
  });
  es.addEventListener('alert', (ev) => {
    const alt = JSON.parse(ev.data);
    startFaultAlarm(ALARM_DURATION_MS);
    showToast(`⚠️ ${alt.stationNameTh}: ${alt.title}`, 'error');
  });
  if (!virtualStream) {
    es.onerror = () => {
      connPill.textContent = 'ต่อใหม่...';
      connPill.classList.add('is-offline');
    };
  }
}

bootstrap().catch((err) => console.error('ECS Bootstrap Error:', err));
