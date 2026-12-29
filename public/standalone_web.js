// ============================================================================
// Browser Standalone ECS Engine (สำหรับรันบน GitHub Pages / Static Web Hosting)
// จำลองการทำงานของ Server, ไฟแสงสว่าง, คอมเครื่องเล่น, เทสลาคอยล์, QR และรหัสเสียงในเบราว์เซอร์ 100%
// ============================================================================

import { generateQrSvg } from './qrcode.js';

const STORAGE_KEY = 'ecs_web_standalone_state_v1';

function normalizeVoice(s) {
  return String(s || '').trim().toLowerCase().replace(/[\s.,!?'"\-_;:()[\]{}]/g, '');
}

export async function initStandaloneWebEngine() {
  const seedRes = await fetch('./data/ecs_seed.json');
  const seed = await seedRes.json();

  const listeners = { state: new Set(), alert: new Set() };
  const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('ecs_ghpages_sync') : null;

  const remoteHtmlUrl = new URL('./remote.html', window.location.href).href;

  let runtime = null;

  function buildDefaultState() {
    const zoneLighting = seed.zoneLighting.map((zl) => ({
      zoneId: zl.zoneId,
      zoneNameTh: zl.zoneNameTh,
      zoneSubTh: zl.zoneSubTh,
      accent: zl.accent,
      downlight: { ...zl.downlight, on: Boolean(zl.downlight.defaultOn) },
      tracklight: { ...zl.tracklight, on: Boolean(zl.tracklight.defaultOn) }
    }));

    const tsSeed = seed.teslaStage || {};
    const teslaStage = {
      id: tsSeed.id || 'tesla-coil-stage',
      nameTh: tsSeed.nameTh || 'เวทีสาธิตเทสลาคอยล์',
      controllerIp: tsSeed.controllerIp || '10.20.30.125',
      boardNameTh: tsSeed.boardNameTh || 'บอร์ด Arduino ตู้ควบคุมเวทีเทสลาคอยล์',
      safetyNoteTh: tsSeed.safetyNoteTh || '',
      demoActive: false,
      standbyPowerOn: false,
      backdropLightOn: true,
      narrationOn: false,
      narrationVolumePct: tsSeed.defaultNarrationVolumePct ?? 80,
      autoDimStageLight: true,
      roundsToday: 2,
      lastActionTh: 'โหมดปกติ',
      interlocks: { keySwitchReady: true, glassDoorClosed: true, eStopClear: true, allSafe: true }
    };

    const stations = seed.stations.map((st) => ({
      ...st,
      pcState: 'on',
      arduinoConnected: true,
      relayLastActionTh: 'สถานะปกติ (Power LED ติด)',
      appStatus: 'running',
      fullscreen: true,
      cpuPct: 20 + (st.order * 3) % 24,
      ramPct: 36 + (st.order * 4) % 25,
      tempC: +(40.5 + (st.order % 5) * 1.3).toFixed(1),
      uptimeMin: 120 + st.order * 4,
      peripherals: st.peripherals.map((p) => ({ ...p, connected: true, lastCheckedAt: Date.now() })),
      settings: { ...st.settings },
      overallStatus: 'ready',
      overallTextTh: 'พร้อมทำงานครบทุกอุปกรณ์',
      issues: []
    }));

    return {
      systemMode: 'operating',
      zoneLighting,
      teslaStage,
      stations,
      remoteConfig: {
        tcpEnabled: true,
        tcpPort: 4310,
        requireToken: false,
        accessToken: '',
        voiceAuthEnabled: true,
        voicePhrase: 'เปิดระบบเมืองไฟฟ้า',
        voiceLang: 'th-TH'
      },
      remoteCommandLog: [],
      alerts: [],
      activityLog: [],
      notifyConfig: { enabled: false, webhookUrl: '', telegramChatId: '' }
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.stations?.length === seed.stations.length) return parsed;
      }
    } catch {}
    return buildDefaultState();
  }

  runtime = loadState();

  function evaluateStation(st) {
    const issues = [];
    if (st.pcState === 'off') {
      st.overallStatus = 'off';
      st.overallTextTh = 'คอมพิวเตอร์ปิดอยู่';
      st.issues = [];
      return;
    }
    for (const mp of st.peripherals.filter((p) => !p.connected)) {
      issues.push(`ยังไม่เชื่อมต่อ: ${mp.nameTh}`);
    }
    if (st.id === 'st-tesla-stage') {
      if (!runtime.teslaStage.interlocks.glassDoorClosed) issues.push('ประตูกระจกนิรภัยเปิดอยู่');
      if (!runtime.teslaStage.interlocks.eStopClear) issues.push('ปุ่ม E-Stop ถูกกด');
    }
    if (st.appStatus === 'frozen') issues.push(`${st.app.nameTh} ค้างไม่ตอบสนอง`);
    else if (st.appStatus === 'stopped') issues.push(`${st.app.nameTh} ปิดอยู่`);

    st.issues = issues;
    if (issues.length > 0) {
      st.overallStatus = 'issue';
      st.overallTextTh = issues[0];
    } else {
      st.overallStatus = 'ready';
      st.overallTextTh = 'พร้อมทำงานครบทุกอุปกรณ์';
    }
  }

  function evaluateAll() {
    const il = runtime.teslaStage.interlocks;
    il.allSafe = Boolean(il.keySwitchReady && il.glassDoorClosed && il.eStopClear);
    for (const st of runtime.stations) evaluateStation(st);
  }

  function getRemotePortPublic() {
    const rc = runtime.remoteConfig;
    const hasVoice = Boolean(rc.voiceAuthEnabled && normalizeVoice(rc.voicePhrase));
    const hasPin = Boolean(rc.requireToken && rc.accessToken);
    return {
      tcpEnabled: rc.tcpEnabled,
      configuredTcpPort: rc.tcpPort,
      activeTcpPort: rc.tcpEnabled ? rc.tcpPort : null,
      httpPort: Number(window.location.port || (window.location.protocol === 'https:' ? 443 : 80)),
      lanIps: [window.location.hostname || 'github.io'],
      selectedLanIp: window.location.hostname || 'github.io',
      webRemoteUrl: remoteHtmlUrl,
      restEndpointUrl: new URL('./api/remote/command', window.location.href).href,
      tcpEndpoint: `Web Cloud (${window.location.hostname || 'GitHub Pages'})`,
      lockRequired: hasVoice || hasPin,
      voiceAuthEnabled: hasVoice,
      voiceLang: rc.voiceLang || 'th-TH',
      requireToken: hasPin,
      connectedClientsCount: 1,
      connectedClients: [{ id: 'WEB-1', ip: 'Web Browser', connectedAt: Date.now(), subscribed: true }]
    };
  }

  function getSnapshot() {
    evaluateAll();
    let lightsOnCount = 0;
    for (const z of runtime.zoneLighting) {
      if (z.downlight.on) lightsOnCount++;
      if (z.tracklight.on) lightsOnCount++;
    }
    const pcsOnCount = runtime.stations.filter((s) => s.pcState === 'on').length;
    const readyCount = runtime.stations.filter((s) => s.overallStatus === 'ready').length;
    const issueCount = runtime.stations.filter((s) => s.overallStatus === 'issue').length;

    return {
      ts: Date.now(),
      systemMode: runtime.systemMode,
      summary: {
        areasCount: runtime.zoneLighting.length,
        lightsOnCount,
        lightsTotalCount: runtime.zoneLighting.length * 2,
        pcsOnCount,
        pcsTotalCount: runtime.stations.length,
        stationsReadyCount: readyCount,
        stationsIssueCount: issueCount
      },
      controlAreas: seed.controlAreas,
      teslaStage: runtime.teslaStage,
      zoneLighting: runtime.zoneLighting,
      stations: runtime.stations,
      remotePort: getRemotePortPublic(),
      remoteCommandLog: runtime.remoteCommandLog,
      alerts: runtime.alerts,
      activityLog: runtime.activityLog,
      notifyConfig: runtime.notifyConfig
    };
  }

  function saveAndBroadcast(alertObj = null) {
    evaluateAll();
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(runtime)); } catch {}
    const snap = getSnapshot();
    for (const fn of listeners.state) fn({ data: JSON.stringify(snap) });
    if (alertObj) {
      for (const fn of listeners.alert) fn({ data: JSON.stringify(alertObj) });
    }
    channel?.postMessage({ type: 'sync', alertObj });
  }

  channel?.addEventListener('message', (ev) => {
    runtime = loadState();
    const snap = getSnapshot();
    for (const fn of listeners.state) fn({ data: JSON.stringify(snap) });
    if (ev.data?.alertObj) {
      for (const fn of listeners.alert) fn({ data: JSON.stringify(ev.data.alertObj) });
    }
  });

  window.addEventListener('storage', (ev) => {
    if (ev.key === STORAGE_KEY) {
      runtime = loadState();
      const snap = getSnapshot();
      for (const fn of listeners.state) fn({ data: JSON.stringify(snap) });
    }
  });

  setInterval(() => {
    for (const st of runtime.stations) {
      if (st.pcState === 'on') {
        st.cpuPct = Math.max(8, Math.min(90, Math.round(st.cpuPct + (Math.random() - 0.5) * 3)));
        st.tempC = +(Math.max(36, Math.min(65, st.tempC + (Math.random() - 0.5) * 0.5))).toFixed(1);
      }
    }
    const snap = getSnapshot();
    for (const fn of listeners.state) fn({ data: JSON.stringify(snap) });
  }, 3000);

  function raiseAlert(st, title) {
    const alt = {
      id: `ALT-${Date.now()}`,
      stationId: st.id,
      stationNameTh: st.nameTh,
      zoneId: st.zoneId,
      zoneNameTh: st.zoneNameTh,
      title,
      status: 'active',
      createdAt: Date.now()
    };
    runtime.alerts.unshift(alt);
    return alt;
  }

  // Handle virtual API calls inside the browser
  async function handleApiRequest(pathname, method, body = {}) {
    if (method === 'GET' && pathname === '/api/map-data') {
      return { status: 200, json: { meta: seed.meta, controlAreas: seed.controlAreas, zones: seed.zones, geometry: seed.geometry } };
    }
    if (method === 'GET' && pathname === '/api/state') {
      return { status: 200, json: getSnapshot() };
    }
    if (method === 'GET' && pathname === '/api/remote/admin-config') {
      const pub = getRemotePortPublic();
      return {
        status: 200,
        json: {
          ok: true,
          adminConfig: {
            ...pub,
            voicePhrase: runtime.remoteConfig.voicePhrase,
            accessToken: runtime.remoteConfig.accessToken,
            qrSvg: generateQrSvg(remoteHtmlUrl)
          }
        }
      };
    }
    if (method === 'GET' && pathname === '/api/remote/qr') {
      return { status: 200, json: { ok: true, ip: window.location.hostname, url: remoteHtmlUrl, qrSvg: generateQrSvg(remoteHtmlUrl) } };
    }

    if (method === 'POST' && pathname === '/api/remote/verify-auth') {
      const rc = runtime.remoteConfig;
      if (body.transcript) {
        const exp = normalizeVoice(rc.voicePhrase);
        const got = normalizeVoice(body.transcript);
        if (exp && (got === exp || (exp.length >= 4 && got.includes(exp)))) {
          return { status: 200, json: { ok: true, unlocked: true, sessionToken: 'WEB_SESSION_OK', message: 'ปลดล็อกรหัสเสียงสำเร็จ' } };
        }
        return { status: 401, json: { ok: false, error: `เสียงพูด "${body.transcript}" ไม่ตรงกับคำรหัสที่ตั้งไว้` } };
      }
      if (body.pin && rc.accessToken && String(body.pin).trim() === rc.accessToken) {
        return { status: 200, json: { ok: true, unlocked: true, sessionToken: 'WEB_SESSION_OK', message: 'ปลดล็อก PIN สำเร็จ' } };
      }
      return { status: 401, json: { ok: false, error: 'รหัสไม่ถูกต้อง' } };
    }

    if (method === 'POST' && pathname === '/api/remote/config') {
      runtime.remoteConfig = {
        ...runtime.remoteConfig,
        voiceAuthEnabled: Boolean(body.voiceAuthEnabled),
        voicePhrase: String(body.voicePhrase ?? runtime.remoteConfig.voicePhrase).trim(),
        voiceLang: String(body.voiceLang || 'th-TH'),
        tcpEnabled: Boolean(body.tcpEnabled),
        tcpPort: Number(body.tcpPort || 4310),
        requireToken: Boolean(body.requireToken),
        accessToken: String(body.accessToken ?? runtime.remoteConfig.accessToken).trim()
      };
      saveAndBroadcast();
      return {
        status: 200,
        json: {
          ok: true,
          remotePort: getRemotePortPublic(),
          adminConfig: { ...getRemotePortPublic(), qrSvg: generateQrSvg(remoteHtmlUrl) }
        }
      };
    }

    if (method === 'POST' && pathname === '/api/system/startup') {
      for (const zl of runtime.zoneLighting) {
        if (zl.zoneId === 'tesla') continue;
        zl.downlight.on = zl.zoneId !== 'zone-3';
        zl.tracklight.on = true;
      }
      for (const st of runtime.stations) {
        if (st.zoneId === 'tesla') continue;
        st.pcState = 'on';
        st.appStatus = 'running';
        st.fullscreen = true;
      }
      runtime.systemMode = 'operating';
      saveAndBroadcast();
      return { status: 200, json: { ok: true } };
    }

    if (method === 'POST' && pathname === '/api/system/shutdown') {
      runtime.teslaStage.demoActive = false;
      runtime.teslaStage.standbyPowerOn = false;
      runtime.teslaStage.narrationOn = false;
      for (const zl of runtime.zoneLighting) {
        zl.downlight.on = false;
        zl.tracklight.on = false;
      }
      for (const st of runtime.stations) {
        st.pcState = 'off';
        st.appStatus = 'stopped';
      }
      runtime.systemMode = 'standby';
      saveAndBroadcast();
      return { status: 200, json: { ok: true } };
    }

    if (method === 'POST' && pathname === '/api/lighting/all') {
      const mode = body.mode || 'exhibition';
      for (const zl of runtime.zoneLighting) {
        if (zl.zoneId === 'tesla') continue;
        if (mode === 'all_off') { zl.downlight.on = false; zl.tracklight.on = false; }
        else if (mode === 'all_on') { zl.downlight.on = true; zl.tracklight.on = true; }
        else { zl.downlight.on = zl.zoneId !== 'zone-3'; zl.tracklight.on = true; }
      }
      saveAndBroadcast();
      return { status: 200, json: { ok: true, mode } };
    }

    const lightMatch = pathname.match(/^\/api\/lighting\/([^/]+)$/);
    if (method === 'POST' && lightMatch) {
      const zl = runtime.zoneLighting.find((z) => z.zoneId === lightMatch[1]);
      if (!zl) return { status: 400, json: { ok: false, error: 'ไม่พบโซน' } };
      zl[body.lightType].on = Boolean(body.on);
      if (zl.zoneId === 'tesla' && body.lightType === 'tracklight') {
        runtime.teslaStage.backdropLightOn = Boolean(body.on);
      }
      saveAndBroadcast();
      return { status: 200, json: { ok: true } };
    }

    if (method === 'POST' && pathname === '/api/tesla') {
      const ts = runtime.teslaStage;
      const tl = runtime.zoneLighting.find((z) => z.zoneId === 'tesla');
      const st = runtime.stations.find((s) => s.id === 'st-tesla-stage');
      let alertToEmit = null;

      if (body.action === 'demo_start') {
        if (!ts.interlocks.glassDoorClosed || !ts.interlocks.eStopClear) {
          return { status: 400, json: { ok: false, error: 'วงจรนิรภัยไม่พร้อม' } };
        }
        ts.demoActive = true; ts.standbyPowerOn = true; ts.backdropLightOn = true; ts.narrationOn = true;
        if (tl) { if (ts.autoDimStageLight) tl.downlight.on = false; tl.tracklight.on = true; }
      } else if (body.action === 'demo_stop' || body.action === 'emergency_cutoff') {
        ts.demoActive = false; ts.standbyPowerOn = false; ts.narrationOn = false;
        if (tl) tl.downlight.on = true;
      } else if (body.action === 'toggle_standby') {
        ts.standbyPowerOn = !ts.standbyPowerOn;
        if (!ts.standbyPowerOn) ts.demoActive = false;
      } else if (body.action === 'toggle_backdrop') {
        ts.backdropLightOn = !ts.backdropLightOn;
        if (tl) tl.tracklight.on = ts.backdropLightOn;
      } else if (body.action === 'toggle_narration') {
        ts.narrationOn = !ts.narrationOn;
      } else if (body.action === 'set_volume') {
        ts.narrationVolumePct = Number(body.volumePct ?? 80);
      } else if (body.action === 'set_auto_dim') {
        ts.autoDimStageLight = Boolean(body.autoDimStageLight);
      } else if (body.action === 'set_interlock') {
        if (body.glassDoorClosed !== undefined) ts.interlocks.glassDoorClosed = Boolean(body.glassDoorClosed);
        if (body.eStopClear !== undefined) ts.interlocks.eStopClear = Boolean(body.eStopClear);
        if (!ts.interlocks.glassDoorClosed || !ts.interlocks.eStopClear) {
          ts.demoActive = false; ts.standbyPowerOn = false;
          if (tl) tl.downlight.on = true;
          if (st) alertToEmit = raiseAlert(st, 'วงจรนิรภัยเวทีเทสลาคอยล์ตัดการทำงานอัตโนมัติ');
        }
      }
      saveAndBroadcast(alertToEmit);
      return { status: 200, json: { ok: true, teslaStage: ts } };
    }

    const zonePcsMatch = pathname.match(/^\/api\/zones\/([^/]+)\/pcs$/);
    if (method === 'POST' && zonePcsMatch) {
      for (const st of runtime.stations.filter((s) => s.zoneId === zonePcsMatch[1])) {
        st.pcState = body.powerOn ? 'on' : 'off';
        st.appStatus = body.powerOn ? 'running' : 'stopped';
      }
      saveAndBroadcast();
      return { status: 200, json: { ok: true } };
    }

    const stPwrMatch = pathname.match(/^\/api\/stations\/([^/]+)\/power$/);
    if (method === 'POST' && stPwrMatch) {
      const st = runtime.stations.find((s) => s.id === stPwrMatch[1]);
      if (!st) return { status: 400, json: { ok: false, error: 'ไม่พบเครื่องเล่น' } };
      if (body.action === 'pc_off') {
        st.pcState = 'off'; st.appStatus = 'stopped';
        st.relayLastActionTh = 'ปิดเครื่องเรียบร้อย';
      } else {
        st.pcState = 'on'; st.appStatus = 'running'; st.fullscreen = true;
        st.relayLastActionTh = body.action === 'pc_force_reset' ? 'รีเซ็ตค้างรีเลย์ 5 วินาทีสำเร็จ' : 'เปิดเครื่องผ่านรีเลย์ Arduino สำเร็จ';
      }
      saveAndBroadcast();
      return { status: 200, json: { ok: true, message: `${st.nameTh}: ${st.relayLastActionTh}` } };
    }

    const stAppMatch = pathname.match(/^\/api\/stations\/([^/]+)\/app$/);
    if (method === 'POST' && stAppMatch) {
      const st = runtime.stations.find((s) => s.id === stAppMatch[1]);
      if (!st) return { status: 400, json: { ok: false, error: 'ไม่พบเครื่องเล่น' } };
      let alertToEmit = null;

      if (body.action === 'app_start' || body.action === 'app_restart') {
        st.appStatus = 'running'; st.fullscreen = true;
      } else if (body.action === 'app_stop') {
        st.appStatus = 'stopped';
      } else if (body.action === 'toggle_fullscreen') {
        st.fullscreen = !st.fullscreen;
      } else if (body.action === 'update_settings') {
        st.settings = { ...st.settings, ...(body.settings || {}) };
      } else if (body.action === 'toggle_peripheral') {
        const p = st.peripherals.find((x) => x.id === body.peripheralId);
        if (p) {
          p.connected = !p.connected;
          if (!p.connected) alertToEmit = raiseAlert(st, `อุปกรณ์ไม่เชื่อมต่อ: ${p.nameTh}`);
        }
      }
      saveAndBroadcast(alertToEmit);
      return { status: 200, json: { ok: true, message: `อัปเดต "${st.nameTh}" เรียบร้อย` } };
    }

    const drillMatch = pathname.match(/^\/api\/drills\/([^/]+)$/);
    if (method === 'POST' && drillMatch) {
      const sc = drillMatch[1];
      let alertToEmit = null;
      if (sc === 'clear_all') {
        runtime.teslaStage.interlocks = { keySwitchReady: true, glassDoorClosed: true, eStopClear: true, allSafe: true };
        for (const st of runtime.stations) {
          st.pcState = 'on'; st.appStatus = 'running'; st.fullscreen = true;
          for (const p of st.peripherals) p.connected = true;
        }
      } else if (sc === 'tesla_interlock_open') {
        runtime.teslaStage.interlocks.glassDoorClosed = false;
        runtime.teslaStage.demoActive = false;
        runtime.teslaStage.standbyPowerOn = false;
        const st = runtime.stations.find((s) => s.id === 'st-tesla-stage');
        if (st) alertToEmit = raiseAlert(st, 'ประตูกระจกนิรภัยเวทีเทสลาคอยล์เปิดอยู่');
      } else if (sc === 'ar_camera_unplugged') {
        const st = runtime.stations.find((s) => s.id === 'st-z2-ar');
        const p = st?.peripherals.find((x) => x.id === 'cam-ar');
        if (p) p.connected = false;
        if (st) alertToEmit = raiseAlert(st, 'กล้องจับท่าทาง AR ไม่เชื่อมต่อ');
      } else if (sc === 'z3_projector_disconnected') {
        const st = runtime.stations.find((s) => s.id === 'st-z3-immersive');
        const p = st?.peripherals.find((x) => x.id === 'pj-z3-wall');
        if (p) p.connected = false;
        if (st) alertToEmit = raiseAlert(st, 'โปรเจคเตอร์ตัวที่ 1 (Zone 3) ขาดการเชื่อมต่อ');
      } else if (sc === 'race_app_frozen') {
        const st = runtime.stations.find((s) => s.id === 'st-z1-race');
        if (st) { st.appStatus = 'frozen'; alertToEmit = raiseAlert(st, 'แอปเกมสนามแข่ง 4 เลน ค้างไม่ตอบสนอง'); }
      } else if (sc === 'kiosk_touch_unplugged') {
        const st = runtime.stations.find((s) => s.id === 'st-z2-plants');
        const p = st?.peripherals.find((x) => x.id === 'touch-43b');
        if (p) p.connected = false;
        if (st) alertToEmit = raiseAlert(st, 'สายระบบสัมผัส USB Touch หลุด');
      } else if (sc === 'vr_motion_unplugged') {
        const st = runtime.stations.find((s) => s.id === 'st-z4-vr');
        const p = st?.peripherals.find((x) => x.id === 'vr-motion');
        if (p) p.connected = false;
        if (st) alertToEmit = raiseAlert(st, 'ฐานเก้าอี้ VR Cinema ไม่เชื่อมต่อ');
      }
      saveAndBroadcast(alertToEmit);
      return { status: 200, json: { ok: true } };
    }

    if (method === 'POST' && pathname === '/api/remote/command') {
      const raw = String(body.rawCommand || body.cmd || 'STATUS').trim();
      runtime.remoteCommandLog.unshift({
        id: `R-${Date.now()}`,
        ts: Date.now(),
        transport: 'WEB',
        ip: 'Browser',
        command: raw,
        ok: true,
        summary: 'สำเร็จ'
      });
      saveAndBroadcast();
      return { status: 200, json: { ok: true, cmd: raw, summary: getSnapshot().summary } };
    }

    if (method === 'POST' && pathname === '/api/settings/notifications') {
      runtime.notifyConfig = {
        enabled: Boolean(body.enabled),
        webhookUrl: String(body.webhookUrl || ''),
        telegramChatId: String(body.telegramChatId || '')
      };
      saveAndBroadcast();
      return { status: 200, json: { ok: true, notifyConfig: runtime.notifyConfig } };
    }
    if (method === 'POST' && pathname === '/api/settings/notifications/test') {
      return { status: 200, json: { ok: true, deliveries: [] } };
    }

    return { status: 404, json: { ok: false, error: `Unknown route ${pathname}` } };
  }

  // Intercept window.fetch for /api/* calls transparently
  const origFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    const u = new URL(urlStr, window.location.origin);
    const apiIdx = u.pathname.indexOf('/api/');
    if (apiIdx !== -1) {
      const apiPath = u.pathname.slice(apiIdx);
      const method = (init.method || 'GET').toUpperCase();
      let body = {};
      if (init.body) {
        try { body = JSON.parse(init.body); } catch {}
      }
      const out = await handleApiRequest(apiPath, method, body);
      return new Response(JSON.stringify(out.json), {
        status: out.status,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      });
    }
    return origFetch(input, init);
  };

  // Virtual EventSource replacement
  const virtualStream = {
    addEventListener(type, fn) {
      if (listeners[type]) listeners[type].add(fn);
    },
    close() {}
  };

  return { virtualStream };
}
