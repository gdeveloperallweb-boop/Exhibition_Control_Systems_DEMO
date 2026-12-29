import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  sendArduinoLightingRelay,
  sendTeslaStageRelay,
  sendArduinoPcRelay,
  sendStationAgentCommand,
  dispatchExternalAlert
} from './protocols.mjs';

export class EcsEngine extends EventEmitter {
  constructor(dataDir) {
    super();
    this.dataDir = dataDir;
    this.seedPath = path.join(dataDir, 'ecs_seed.json');
    this.savedSettingsPath = path.join(dataDir, 'station_settings.json');
    this.configPath = path.join(dataDir, 'notify_config.json');

    this.isTestMode = process.env.ECS_SELFTEST === '1' || process.env.ECS_SMOKE_TEST === '1';
    this.seed = JSON.parse(fs.readFileSync(this.seedPath, 'utf-8'));
    this.persistedSettings = !this.isTestMode && fs.existsSync(this.savedSettingsPath)
      ? JSON.parse(fs.readFileSync(this.savedSettingsPath, 'utf-8'))
      : {};
    this.notifyConfig = fs.existsSync(this.configPath)
      ? JSON.parse(fs.readFileSync(this.configPath, 'utf-8'))
      : { enabled: false, webhookUrl: '', telegramBotToken: '', telegramChatId: '' };

    this.remoteInfoProvider = null;
    this.alertSeq = 100;
    this.tickTimer = null;
    this.initRuntimeState();
  }

  setRemoteInfoProvider(fn) {
    this.remoteInfoProvider = fn;
  }

  emitState() {
    this.emit('state', this.getSnapshot());
  }

  initRuntimeState() {
    this.systemMode = 'operating'; // 'operating' | 'starting' | 'shutting_down' | 'standby'

    // 1. ไฟแสงสว่างแยก 6 พื้นที่ (โถงทางเข้า, เวทีสาธิตเทสลาคอยล์, Zone 1 - Zone 4)
    this.zoneLighting = new Map();
    for (const zl of this.seed.zoneLighting) {
      this.zoneLighting.set(zl.zoneId, {
        zoneId: zl.zoneId,
        zoneNameTh: zl.zoneNameTh,
        zoneSubTh: zl.zoneSubTh,
        accent: zl.accent,
        downlight: {
          ...zl.downlight,
          on: Boolean(zl.downlight.defaultOn)
        },
        tracklight: {
          ...zl.tracklight,
          on: Boolean(zl.tracklight.defaultOn)
        }
      });
    }

    // 2. สถานะชุดควบคุมเวทีสาธิตเทสลาคอยล์โดยเฉพาะ
    const tsSeed = this.seed.teslaStage || {};
    this.teslaStage = {
      id: tsSeed.id || 'tesla-coil-stage',
      nameTh: tsSeed.nameTh || 'เวทีสาธิตเทสลาคอยล์',
      controllerIp: tsSeed.controllerIp || '10.20.30.125',
      boardNameTh: tsSeed.boardNameTh || 'บอร์ด Arduino ตู้ควบคุมเวทีเทสลาคอยล์',
      safetyNoteTh: tsSeed.safetyNoteTh || '',
      demoActive: false, // โหมดกำลังเดินรอบสาธิต
      standbyPowerOn: false, // ไฟเลี้ยงชุดเตรียมพร้อมหน้าตู้กุญแจ
      backdropLightOn: true, // ไฟฉากเมืองกลางคืน & หลอดเรืองแสง
      narrationOn: false, // ระบบเสียงบรรยายรอบสาธิต
      narrationVolumePct: tsSeed.defaultNarrationVolumePct ?? 80,
      autoDimStageLight: true, // ปิดไฟเพดานเวทีอัตโนมัติขณะเดินเครื่องสาธิต
      roundsToday: 2,
      lastActionTh: 'โหมดปกติ (เปิดไฟส่องสว่างเวที ตัดไฟเตรียมพร้อมหน้าตู้เพื่อความปลอดภัย)',
      interlocks: {
        keySwitchReady: true,
        glassDoorClosed: true,
        eStopClear: true,
        allSafe: true
      }
    };

    // 3. เครื่องคอมพิวเตอร์และชุดควบคุมจัดแสดง 14 จุด (โถงทางเข้า, เวทีเทสลาคอยล์, Zone 1 - Zone 4)
    this.stations = new Map();
    for (const st of this.seed.stations) {
      const savedCfg = this.persistedSettings[st.id] || {};
      const mergedSettings = { ...st.settings, ...savedCfg };
      const peripherals = st.peripherals.map((p) => ({
        ...p,
        connected: true,
        lastCheckedAt: Date.now()
      }));
      const stationState = {
        ...st,
        pcState: 'on', // 'on' | 'booting' | 'shutting_down' | 'off'
        arduinoConnected: true,
        relayLastActionTh: 'สถานะปกติ (บอร์ด Arduino อ่านไฟสถานะคอมพิวเตอร์ติด)',
        appStatus: 'running', // 'running' | 'starting' | 'stopped' | 'frozen'
        fullscreen: true,
        cpuPct: 20 + (st.order * 3) % 24,
        ramPct: 36 + (st.order * 4) % 25,
        tempC: +(40.5 + (st.order % 5) * 1.3).toFixed(1),
        uptimeMin: 120 + st.order * 4,
        peripherals,
        settings: mergedSettings,
        overallStatus: 'ready',
        overallTextTh: 'พร้อมทำงานครบทุกอุปกรณ์',
        issues: []
      };
      this.evaluateStationReadiness(stationState);
      this.stations.set(st.id, stationState);
    }

    this.alerts = [];
    this.activityLog = [];
    this.remoteCommandLog = [];
    this.logEvent('ระบบควบคุมกลาง', 'เริ่มต้นโปรแกรมควบคุมนิทรรศการเมืองไฟฟ้า พร้อมใช้งานครบทุกพื้นที่');
  }

  evaluateStationReadiness(st) {
    const issues = [];

    if (st.pcState === 'booting') {
      st.overallStatus = 'transition';
      st.overallTextTh = 'กำลังเปิดเครื่องคอมพิวเตอร์ (ทริกรีเลย์ Arduino)...';
      st.issues = [];
      return;
    }
    if (st.pcState === 'shutting_down') {
      st.overallStatus = 'transition';
      st.overallTextTh = 'กำลังปิดโปรแกรมและสั่ง Shutdown คอมพิวเตอร์...';
      st.issues = [];
      return;
    }
    if (st.pcState === 'off') {
      st.overallStatus = 'off';
      st.overallTextTh = 'คอมพิวเตอร์ปิดอยู่';
      st.issues = [];
      return;
    }

    if (!st.arduinoConnected) {
      issues.push('บอร์ด Arduino รีเลย์เปิด-ปิดคอม ขาดการเชื่อมต่อ');
    }

    const missingPeripherals = st.peripherals.filter((p) => !p.connected);
    for (const mp of missingPeripherals) {
      issues.push(`ยังไม่เชื่อมต่อ: ${mp.nameTh}`);
    }

    if (st.id === 'st-tesla-stage') {
      if (!this.teslaStage.interlocks.glassDoorClosed) {
        issues.push('ประตูกระจกนิรภัยเวทีเทสลาคอยล์เปิดอยู่ (ระบบตัดไฟเตรียมพร้อมอัตโนมัติ)');
      }
      if (!this.teslaStage.interlocks.eStopClear) {
        issues.push('ปุ่มหยุดฉุกเฉิน E-Stop เวทีเทสลาคอยล์ถูกกดค้าง');
      }
    }

    if (st.appStatus === 'frozen') {
      issues.push(`${st.app.nameTh} ค้างไม่ตอบสนอง`);
    } else if (st.appStatus === 'stopped') {
      issues.push(`${st.app.nameTh} ปิดอยู่ (ยังไม่ได้เปิดแอป)`);
    } else if (st.appStatus === 'starting') {
      st.overallStatus = 'transition';
      st.overallTextTh = `กำลังเปิด ${st.app.nameTh}...`;
      st.issues = issues;
      return;
    }

    st.issues = issues;
    if (issues.length > 0) {
      st.overallStatus = 'issue';
      st.overallTextTh = issues[0] + (issues.length > 1 ? ` (และอีก ${issues.length - 1} รายการ)` : '');
    } else {
      st.overallStatus = 'ready';
      st.overallTextTh =
        st.id === 'st-tesla-stage' && this.teslaStage.demoActive
          ? 'กำลังอยู่ในโหมดรอบสาธิตเทสลาคอยล์'
          : 'พร้อมทำงานครบทุกอุปกรณ์';
    }
  }

  startTelemetryLoop() {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = setInterval(() => this.tick(), 3000);
  }

  stopTelemetryLoop() {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
  }

  tick() {
    for (const st of this.stations.values()) {
      if (st.pcState === 'on') {
        const delta = (Math.random() - 0.5) * 3;
        st.cpuPct = Math.max(8, Math.min(92, Math.round(st.cpuPct + delta)));
        st.tempC = +(Math.max(36, Math.min(68, st.tempC + (Math.random() - 0.5) * 0.6))).toFixed(1);
        st.uptimeMin += 1;
      } else if (st.pcState === 'off') {
        st.cpuPct = 0;
        st.tempC = 28.0;
        st.uptimeMin = 0;
      }
      this.evaluateStationReadiness(st);
    }
    this.emitState();
  }

  logEvent(actor, message) {
    this.activityLog.unshift({
      id: `LOG-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      ts: Date.now(),
      actor,
      message
    });
    if (this.activityLog.length > 60) this.activityLog.length = 60;
  }

  raiseStationAlert(st, title, detail) {
    const existing = this.alerts.find(
      (a) => a.status === 'active' && a.stationId === st.id && a.title === title
    );
    if (existing) return existing;

    const alertObj = {
      id: `ALT-${++this.alertSeq}`,
      stationId: st.id,
      stationNameTh: st.nameTh,
      zoneId: st.zoneId,
      zoneNameTh: st.zoneNameTh,
      title,
      detail,
      serviceLocationTh: st.serviceLocationTh,
      status: 'active',
      createdAt: Date.now()
    };
    this.alerts.unshift(alertObj);
    this.logEvent(st.nameTh, `แจ้งเตือน: ${title}`);
    dispatchExternalAlert(alertObj, this.notifyConfig).catch(() => {});
    this.emit('alert', alertObj);
    return alertObj;
  }

  resolveStationAlerts(stationId) {
    for (const a of this.alerts) {
      if (a.stationId === stationId && a.status === 'active') {
        a.status = 'resolved';
        a.resolvedAt = Date.now();
      }
    }
  }

  // ---------------- 1. ควบคุมไฟแสงสว่าง (โถงทางเข้า, เวทีเทสลาคอยล์, Zone 1 - Zone 4) ----------------
  async setZoneLightingSwitch(zoneId, lightType, turnOn) {
    const zl = this.zoneLighting.get(zoneId);
    if (!zl) return { ok: false, error: `ไม่พบพื้นที่แสงสว่าง ${zoneId}` };
    if (!['downlight', 'tracklight'].includes(lightType)) {
      return { ok: false, error: `ประเภทโคมไฟไม่ถูกต้อง (${lightType})` };
    }

    const circuit = zl[lightType];
    circuit.on = Boolean(turnOn);
    await sendArduinoLightingRelay(circuit.relayChannel, circuit.on);

    if (zoneId === 'tesla' && lightType === 'tracklight') {
      this.teslaStage.backdropLightOn = circuit.on;
    }

    this.logEvent(
      zl.zoneNameTh,
      `${circuit.on ? 'เปิด' : 'ปิด'}${circuit.nameTh} (${circuit.relayChannel})`
    );
    this.emitState();
    return { ok: true, zoneId, lightType, on: circuit.on };
  }

  async setAllZonesLighting(mode, includeTesla = false) {
    // mode: 'exhibition' | 'all_on' | 'all_off'
    // แยกเวทีเทสลาคอยล์ออกจากคำสั่งไฟรวมทั่วไป เว้นแต่สั่งจากหน้าต่างพิเศษของเวทีโดยตรง
    for (const zl of this.zoneLighting.values()) {
      if (zl.zoneId === 'tesla' && !includeTesla) continue;

      if (mode === 'all_off') {
        zl.downlight.on = false;
        zl.tracklight.on = false;
      } else if (mode === 'all_on') {
        zl.downlight.on = true;
        zl.tracklight.on = true;
      } else {
        const shouldTurnOffDownlight =
          zl.zoneId === 'zone-3' ||
          (zl.zoneId === 'tesla' && this.teslaStage.demoActive && this.teslaStage.autoDimStageLight);
        zl.downlight.on = !shouldTurnOffDownlight;
        zl.tracklight.on = true;
      }
      await sendArduinoLightingRelay(zl.downlight.relayChannel, zl.downlight.on);
      await sendArduinoLightingRelay(zl.tracklight.relayChannel, zl.tracklight.on);
    }

    this.teslaStage.backdropLightOn = Boolean(this.zoneLighting.get('tesla')?.tracklight.on);

    const msgMap = {
      exhibition: 'เปิดไฟแสงสว่างโหมดจัดแสดง (โถงทางเข้า และ Zone 1–4 • แยกเวทีเทสลาคอยล์ไว้ที่หน้าต่างพิเศษ)',
      all_on: 'เปิดไฟเพดาน Downlight และไฟ Tracklight ครบทุกดวง (โถงทางเข้า และ Zone 1–4)',
      all_off: 'ปิดไฟแสงสว่างโถงทางเข้า และ Zone 1–4 เรียบร้อย'
    };
    this.logEvent('ระบบไฟแสงสว่าง', msgMap[mode] || 'อัปเดตสถานะไฟแสงสว่าง');
    this.emitState();
    return { ok: true, mode };
  }

  // ---------------- 2. ควบคุมเวทีสาธิตเทสลาคอยล์ (Tesla Coil Stage Control) ----------------
  recomputeTeslaInterlocks() {
    const il = this.teslaStage.interlocks;
    il.allSafe = Boolean(il.keySwitchReady && il.glassDoorClosed && il.eStopClear);
    return il.allSafe;
  }

  async controlTeslaStage(action, payload = {}) {
    const ts = this.teslaStage;
    const teslaLight = this.zoneLighting.get('tesla');
    const teslaStation = this.stations.get('st-tesla-stage');

    if (action === 'demo_start') {
      if (!this.recomputeTeslaInterlocks()) {
        return {
          ok: false,
          error: 'ไม่สามารถเริ่มโหมดรอบสาธิตได้: กรุณาปิดประตูกระจกนิรภัยและปลดปุ่มหยุดฉุกเฉิน E-Stop ก่อน'
        };
      }
      ts.demoActive = true;
      ts.standbyPowerOn = true;
      ts.backdropLightOn = true;
      ts.narrationOn = true;
      ts.roundsToday += 1;
      ts.lastActionTh = 'เข้าสู่โหมดรอบสาธิต: ปิดไฟเพดานเวที เปิดไฟฉากเมืองและเสียงบรรยาย พร้อมให้เจ้าหน้าที่บิดกุญแจหน้าตู้';

      if (teslaLight) {
        if (ts.autoDimStageLight) {
          teslaLight.downlight.on = false;
          await sendArduinoLightingRelay(teslaLight.downlight.relayChannel, false);
        }
        teslaLight.tracklight.on = true;
        await sendArduinoLightingRelay(teslaLight.tracklight.relayChannel, true);
      }

      await sendTeslaStageRelay(ts.controllerIp, 'demo_start', {
        volumePct: ts.narrationVolumePct,
        autoDimStageLight: ts.autoDimStageLight
      });

      if (teslaStation) this.evaluateStationReadiness(teslaStation);
      this.logEvent('เวทีสาธิตเทสลาคอยล์', 'เริ่มโหมดรอบสาธิต (หรี่ไฟเพดานเวที + เปิดฉากเมืองกลางคืน + เปิดเสียงบรรยาย)');
      this.emitState();
      return { ok: true, teslaStage: ts, message: 'เตรียมเวทีเข้าสู่โหมดรอบสาธิตเทสลาคอยล์เรียบร้อย' };
    }

    if (action === 'emergency_cutoff') {
      ts.demoActive = false;
      ts.standbyPowerOn = false;
      ts.narrationOn = false;
      ts.lastActionTh = '🛑 สั่งตัดไฟเตรียมพร้อมฉุกเฉิน (Emergency Cutoff) และเปิดไฟส่องสว่างเวทีเต็มกำลังแล้ว';
      if (teslaLight) {
        teslaLight.downlight.on = true;
        teslaLight.tracklight.on = true;
        await sendArduinoLightingRelay(teslaLight.downlight.relayChannel, true);
        await sendArduinoLightingRelay(teslaLight.tracklight.relayChannel, true);
      }
      await sendTeslaStageRelay(ts.controllerIp, 'emergency_cutoff');
      if (teslaStation) this.evaluateStationReadiness(teslaStation);
      this.logEvent('เวทีสาธิตเทสลาคอยล์', '🛑 สั่งตัดไฟเตรียมพร้อมฉุกเฉิน (EMERGENCY CUTOFF)');
      this.emitState();
      return { ok: true, teslaStage: ts, message: 'ตัดไฟชุดเตรียมพร้อมฉุกเฉินและเปิดไฟส่องสว่างเวทีเรียบร้อย' };
    }

    if (action === 'demo_stop') {
      ts.demoActive = false;
      ts.standbyPowerOn = false;
      ts.narrationOn = false;
      ts.lastActionTh = 'จบรอบสาธิต: ตัดไฟเตรียมพร้อมหน้าตู้และเปิดไฟส่องสว่างเวทีตามปกติแล้ว';

      if (teslaLight) {
        teslaLight.downlight.on = true;
        await sendArduinoLightingRelay(teslaLight.downlight.relayChannel, true);
      }
      await sendTeslaStageRelay(ts.controllerIp, 'demo_stop');

      if (teslaStation) this.evaluateStationReadiness(teslaStation);
      this.logEvent('เวทีสาธิตเทสลาคอยล์', 'จบรอบสาธิต คืนค่าไฟส่องสว่างเวทีปกติและตัดไฟเตรียมพร้อมหน้าตู้แล้ว');
      this.emitState();
      return { ok: true, teslaStage: ts, message: 'จบรอบสาธิตและคืนค่าไฟส่องสว่างเวทีปกติแล้ว' };
    }

    if (action === 'toggle_standby') {
      const next = payload.on !== undefined ? Boolean(payload.on) : !ts.standbyPowerOn;
      if (next && !this.recomputeTeslaInterlocks()) {
        return { ok: false, error: 'วงจรนิรภัยยังไม่พร้อม ไม่สามารถจ่ายไฟเตรียมพร้อมหน้าตู้ได้' };
      }
      ts.standbyPowerOn = next;
      if (!next) ts.demoActive = false;
      ts.lastActionTh = next
        ? 'จ่ายไฟชุดเตรียมพร้อมหน้าตู้กุญแจแล้ว (รอยืนยันหน้าเวที)'
        : 'ตัดไฟชุดเตรียมพร้อมหน้าตู้กุญแจเรียบร้อย';
      await sendTeslaStageRelay(ts.controllerIp, 'standby_power', { on: next });
      if (teslaStation) this.evaluateStationReadiness(teslaStation);
      this.logEvent('เวทีสาธิตเทสลาคอยล์', ts.lastActionTh);
      this.emitState();
      return { ok: true, teslaStage: ts, message: ts.lastActionTh };
    }

    if (action === 'toggle_backdrop') {
      const next = payload.on !== undefined ? Boolean(payload.on) : !ts.backdropLightOn;
      ts.backdropLightOn = next;
      if (teslaLight) {
        teslaLight.tracklight.on = next;
        await sendArduinoLightingRelay(teslaLight.tracklight.relayChannel, next);
      }
      await sendTeslaStageRelay(ts.controllerIp, 'backdrop_light', { on: next });
      this.logEvent('เวทีสาธิตเทสลาคอยล์', `${next ? 'เปิด' : 'ปิด'}ไฟฉากเมืองกลางคืนและหลอดเรืองแสง`);
      this.emitState();
      return { ok: true, teslaStage: ts };
    }

    if (action === 'toggle_narration') {
      const next = payload.on !== undefined ? Boolean(payload.on) : !ts.narrationOn;
      ts.narrationOn = next;
      await sendTeslaStageRelay(ts.controllerIp, 'narration_audio', {
        on: next,
        volumePct: ts.narrationVolumePct
      });
      this.logEvent('เวทีสาธิตเทสลาคอยล์', `${next ? 'เปิด' : 'ปิด'}ระบบเสียงบรรยายรอบสาธิต`);
      this.emitState();
      return { ok: true, teslaStage: ts };
    }

    if (action === 'set_volume') {
      const vol = Math.max(0, Math.min(100, Number(payload.volumePct ?? ts.narrationVolumePct)));
      ts.narrationVolumePct = vol;
      if (teslaStation) teslaStation.settings.volumePct = vol;
      await sendTeslaStageRelay(ts.controllerIp, 'narration_volume', { volumePct: vol });
      this.emitState();
      return { ok: true, teslaStage: ts };
    }

    if (action === 'set_auto_dim') {
      ts.autoDimStageLight = Boolean(payload.autoDimStageLight);
      if (teslaStation) teslaStation.settings.autoDimStageLight = ts.autoDimStageLight;
      this.emitState();
      return { ok: true, teslaStage: ts };
    }

    if (action === 'set_interlock') {
      if (payload.glassDoorClosed !== undefined) {
        ts.interlocks.glassDoorClosed = Boolean(payload.glassDoorClosed);
      }
      if (payload.eStopClear !== undefined) {
        ts.interlocks.eStopClear = Boolean(payload.eStopClear);
      }
      const safe = this.recomputeTeslaInterlocks();
      if (!safe) {
        ts.demoActive = false;
        ts.standbyPowerOn = false;
        ts.lastActionTh = 'ระบบนิรภัยตัดไฟเตรียมพร้อมอัตโนมัติ (ตรวจพบประตูกระจกเปิดหรือกดปุ่ม E-Stop)';
        if (teslaLight) teslaLight.downlight.on = true;
        if (teslaStation) {
          this.evaluateStationReadiness(teslaStation);
          this.raiseStationAlert(
            teslaStation,
            !ts.interlocks.glassDoorClosed
              ? 'ประตูกระจกนิรภัยเวทีเทสลาคอยล์เปิดอยู่'
              : 'ปุ่มหยุดฉุกเฉิน E-Stop เวทีเทสลาคอยล์ถูกกด',
            'ระบบตัดไฟเลี้ยงชุดเตรียมพร้อมหน้าตู้อัตโนมัติ กรุณาตรวจสอบความปลอดภัยหน้าเวทีก่อนเริ่มรอบสาธิต'
          );
        }
      } else if (teslaStation) {
        const doorPeriph = teslaStation.peripherals.find((p) => p.id === 'tsl-door');
        const keyPeriph = teslaStation.peripherals.find((p) => p.id === 'tsl-key');
        if (doorPeriph) doorPeriph.connected = true;
        if (keyPeriph) keyPeriph.connected = true;
        this.resolveStationAlerts(teslaStation.id);
        this.evaluateStationReadiness(teslaStation);
        ts.lastActionTh = 'วงจรนิรภัยเวทีเทสลาคอยล์พร้อมทำงานครบทุกจุด';
      }
      this.emitState();
      return { ok: true, teslaStage: ts };
    }

    return { ok: false, error: `ไม่รู้จักคำสั่งควบคุมเวทีเทสลาคอยล์ (${action})` };
  }

  // ---------------- 3. ควบคุมเปิด-ปิดคอมพิวเตอร์ด้วย Arduino + Relay Module ----------------
  async controlStationPower(stationId, action) {
    const st = this.stations.get(stationId);
    if (!st) return { ok: false, error: `ไม่พบจุดเครื่องเล่น ${stationId}` };

    if (action === 'pc_on') {
      if (st.pcState === 'on') return { ok: true, message: `${st.nameTh} เปิดทำงานอยู่แล้ว` };
      st.pcState = 'booting';
      st.relayLastActionTh = 'ส่งสัญญาณทริกรีเลย์ Arduino 0.5 วินาที กดปุ่มเปิดคอมพิวเตอร์...';
      this.evaluateStationReadiness(st);
      this.emitState();

      await sendArduinoPcRelay(st.arduino.ip, st.pcIp, 'pulse_on');

      setTimeout(() => {
        st.pcState = 'on';
        st.uptimeMin = 1;
        st.tempC = 39.5;
        st.cpuPct = 24;
        st.appStatus = st.settings.autoStartApp ? 'running' : 'stopped';
        st.fullscreen = true;
        st.relayLastActionTh = 'เปิดเครื่องสำเร็จ (บอร์ด Arduino ยืนยันไฟสถานะ Power LED ติด)';
        this.evaluateStationReadiness(st);
        this.logEvent(st.nameTh, `เปิดคอมพิวเตอร์ผ่าน ${st.arduino.boardNameTh} สำเร็จ`);
        this.emitState();
      }, 650);

      return { ok: true, message: `สั่ง Arduino รีเลย์เปิดคอมพิวเตอร์ "${st.nameTh}" แล้ว` };
    }

    if (action === 'pc_off') {
      if (st.pcState === 'off') return { ok: true, message: `${st.nameTh} ปิดอยู่แล้ว` };
      st.pcState = 'shutting_down';
      st.appStatus = 'stopped';
      st.relayLastActionTh = 'สั่งปิดแอปจัดแสดงและ Shutdown Windows อย่างปลอดภัย...';
      if (st.id === 'st-tesla-stage') {
        this.teslaStage.demoActive = false;
        this.teslaStage.standbyPowerOn = false;
        this.teslaStage.narrationOn = false;
      }
      this.evaluateStationReadiness(st);
      this.emitState();

      await sendArduinoPcRelay(st.arduino.ip, st.pcIp, 'safe_shutdown');

      setTimeout(() => {
        st.pcState = 'off';
        st.relayLastActionTh = 'ปิดเครื่องเรียบร้อย (ไฟสถานะ Power LED ดับ)';
        this.evaluateStationReadiness(st);
        this.logEvent(st.nameTh, 'ปิดเครื่องคอมพิวเตอร์อย่างปลอดภัยเรียบร้อย');
        this.emitState();
      }, 600);

      return { ok: true, message: `สั่งปิดคอมพิวเตอร์ "${st.nameTh}" แล้ว` };
    }

    if (action === 'pc_force_reset') {
      st.pcState = 'booting';
      st.appStatus = 'starting';
      st.relayLastActionTh = 'ค้างรีเลย์ Arduino 5 วินาที เพื่อบังคับตัดดับและกดเปิดเครื่องใหม่...';
      this.evaluateStationReadiness(st);
      this.emitState();

      await sendArduinoPcRelay(st.arduino.ip, st.pcIp, 'force_hold_5s');

      setTimeout(() => {
        st.pcState = 'on';
        st.appStatus = 'running';
        st.fullscreen = true;
        st.uptimeMin = 1;
        st.relayLastActionTh = 'รีเซ็ตฮาร์ดแวร์ผ่านรีเลย์ Arduino และเปิดแอปกลับมาพร้อมใช้งานแล้ว';
        this.resolveStationAlerts(st.id);
        this.evaluateStationReadiness(st);
        this.logEvent(st.nameTh, 'บังคับรีเซ็ตเครื่องด้วยรีเลย์ Arduino (5 วินาที) และบูตใหม่สำเร็จ');
        this.emitState();
      }, 950);

      return { ok: true, message: `สั่งรีเลย์ Arduino บังคับรีเซ็ตเครื่อง "${st.nameTh}" แล้ว` };
    }

    return { ok: false, error: `ไม่รู้จักคำสั่ง ${action}` };
  }

  async setZoneStationsPower(zoneId, powerOn) {
    const targets = Array.from(this.stations.values()).filter((s) => s.zoneId === zoneId);
    if (targets.length === 0) return { ok: false, error: `ไม่พบจุดเครื่องเล่นในพื้นที่ ${zoneId}` };
    for (const st of targets) {
      await this.controlStationPower(st.id, powerOn ? 'pc_on' : 'pc_off');
    }
    return { ok: true, zoneId, count: targets.length };
  }

  // ---------------- 4. ควบคุมตัว App สื่อจัดแสดง & ตั้งค่าเสมือนหน้าเครื่อง ----------------
  async controlStationApp(stationId, action, payload = {}) {
    const st = this.stations.get(stationId);
    if (!st) return { ok: false, error: `ไม่พบจุดเครื่องเล่น ${stationId}` };

    if (st.pcState !== 'on' && !['update_settings', 'toggle_peripheral'].includes(action)) {
      return { ok: false, error: `คอมพิวเตอร์ของ "${st.nameTh}" ยังปิดอยู่ กรุณาสั่งเปิดคอมพิวเตอร์ก่อน` };
    }

    if (action === 'app_start') {
      await sendStationAgentCommand(st.pcIp, 'start_app', { exe: st.app.exeName });
      st.appStatus = 'running';
      st.fullscreen = true;
      this.resolveStationAlerts(st.id);
      this.evaluateStationReadiness(st);
      this.logEvent(st.nameTh, `สั่งเปิดโปรแกรม ${st.app.nameTh}`);
      this.emitState();
      return { ok: true, message: `เปิด ${st.app.nameTh} แล้ว` };
    }

    if (action === 'app_stop') {
      await sendStationAgentCommand(st.pcIp, 'stop_app', { exe: st.app.exeName });
      st.appStatus = 'stopped';
      this.evaluateStationReadiness(st);
      this.logEvent(st.nameTh, `สั่งปิดโปรแกรม ${st.app.nameTh}`);
      this.emitState();
      return { ok: true, message: `ปิด ${st.app.nameTh} แล้ว` };
    }

    if (action === 'app_restart') {
      st.appStatus = 'starting';
      this.evaluateStationReadiness(st);
      this.emitState();
      await sendStationAgentCommand(st.pcIp, 'restart_app', { exe: st.app.exeName });

      setTimeout(() => {
        st.appStatus = 'running';
        st.fullscreen = true;
        this.resolveStationAlerts(st.id);
        this.evaluateStationReadiness(st);
        this.logEvent(st.nameTh, `รีสตาร์ทโปรแกรม ${st.app.nameTh} กลับมาทำงานเต็มจอสำเร็จ`);
        this.emitState();
      }, 650);
      return { ok: true, message: `กำลังรีสตาร์ท ${st.app.nameTh}...` };
    }

    if (action === 'toggle_fullscreen') {
      st.fullscreen = !st.fullscreen;
      await sendStationAgentCommand(st.pcIp, 'set_fullscreen', { fullscreen: st.fullscreen });
      this.logEvent(st.nameTh, st.fullscreen ? 'สลับแอปเป็นโหมดเต็มจอ (Fullscreen)' : 'ออกจากโหมดเต็มจอชั่วคราว');
      this.emitState();
      return { ok: true, fullscreen: st.fullscreen };
    }

    if (action === 'update_settings') {
      const incoming = payload.settings || {};
      st.settings = { ...st.settings, ...incoming };
      this.persistedSettings[st.id] = st.settings;
      if (st.id === 'st-tesla-stage') {
        if (incoming.volumePct !== undefined) this.teslaStage.narrationVolumePct = Number(incoming.volumePct);
        if (incoming.autoDimStageLight !== undefined) {
          this.teslaStage.autoDimStageLight = Boolean(incoming.autoDimStageLight);
        }
      }
      if (!this.isTestMode) {
        try {
          fs.writeFileSync(this.savedSettingsPath, JSON.stringify(this.persistedSettings, null, 2), 'utf-8');
        } catch {}
      }

      await sendStationAgentCommand(st.pcIp, 'apply_settings', st.settings);
      this.logEvent(st.nameTh, 'บันทึกและส่งค่าตั้งค่าใหม่ไปยังโปรแกรมหน้าเครื่องเรียบร้อย');
      this.emitState();
      return { ok: true, settings: st.settings, message: `บันทึกการตั้งค่าลงเครื่อง "${st.nameTh}" สำเร็จ` };
    }

    if (action === 'quick_command') {
      const cmd = payload.command;
      await sendStationAgentCommand(st.pcIp, cmd);
      const labelMap = {
        reset_round: 'สั่งรีเซ็ตหน้าจอสื่อ / เริ่มรอบการเล่นใหม่ทันที',
        calibrate: 'สั่งปรับเทียบศูนย์เซนเซอร์ / กล้องจับมือ-AR ใหม่เรียบร้อย',
        clear_cache: 'รีเฟรชหน้าจอทัชสกรีนกลับสู่หน้าแรกเรียบร้อย',
        rescan_peripherals: 'สแกนตรวจสอบการเชื่อมต่ออุปกรณ์ต่อพ่วงทั้งหมดใหม่แล้ว'
      };
      if (cmd === 'rescan_peripherals') {
        for (const p of st.peripherals) p.lastCheckedAt = Date.now();
      }
      const msg = labelMap[cmd] || `ส่งคำสั่ง ${cmd} ไปยังหน้าเครื่องแล้ว`;
      this.logEvent(st.nameTh, msg);
      this.emitState();
      return { ok: true, message: `${st.nameTh}: ${msg}` };
    }

    if (action === 'toggle_peripheral') {
      const p = st.peripherals.find((x) => x.id === payload.peripheralId);
      if (!p) return { ok: false, error: 'ไม่พบอุปกรณ์ต่อพ่วงที่ระบุ' };
      p.connected = typeof payload.connected === 'boolean' ? payload.connected : !p.connected;
      p.lastCheckedAt = Date.now();
      this.evaluateStationReadiness(st);

      if (!p.connected) {
        this.raiseStationAlert(
          st,
          `อุปกรณ์ต่อพ่วงไม่เชื่อมต่อ: ${p.nameTh}`,
          `ตรวจไม่พบสัญญาณจาก ${p.nameTh} (${p.port}) กรุณาตรวจสอบสายเชื่อมต่อที่จุดเครื่องเล่น`
        );
      } else {
        const stillHasMissing = st.peripherals.some((x) => !x.connected) || st.appStatus === 'frozen';
        if (!stillHasMissing) this.resolveStationAlerts(st.id);
        this.logEvent(st.nameTh, `เชื่อมต่อ ${p.nameTh} กลับมาพร้อมใช้งานแล้ว`);
      }
      this.emitState();
      return { ok: true, peripheral: p };
    }

    return { ok: false, error: `ไม่รองรับคำสั่ง ${action}` };
  }

  // ---------------- 5. ปุ่มหลักเปิด-ปิดทั้งระบบประจำวัน (แยกเวทีเทสลาคอยล์ออกเพื่อความปลอดภัยไฟฟ้าแรงสูง) ----------------
  async startupExhibition() {
    this.systemMode = 'starting';
    this.logEvent('ผู้ดูแลระบบ', 'สั่งเปิดระบบนิทรรศการหลัก (โถงทางเข้า และ Zone 1–4 • แยกเวทีเทสลาคอยล์ควบคุมเฉพาะในหน้าต่างพิเศษ)...');
    await this.setAllZonesLighting('exhibition', false);

    for (const st of this.stations.values()) {
      if (st.zoneId === 'tesla') continue;
      st.pcState = 'on';
      st.arduinoConnected = true;
      st.appStatus = 'running';
      st.fullscreen = true;
      st.uptimeMin = Math.max(1, st.uptimeMin);
      st.relayLastActionTh = 'เปิดเครื่องผ่านรีเลย์ Arduino และรันแอปจัดแสดงอัตโนมัติแล้ว';
      this.evaluateStationReadiness(st);
    }

    this.systemMode = 'operating';
    this.logEvent('ระบบควบคุมกลาง', 'เปิดไฟแสงสว่างและคอมพิวเตอร์โถงทางเข้า + Zone 1–4 พร้อมเปิดให้เข้าชม (เวทีเทสลาคอยล์อยู่ในโหมดปลอดภัย)');
    this.emitState();
    return { ok: true };
  }

  async shutdownExhibition() {
    this.systemMode = 'shutting_down';
    this.logEvent('ผู้ดูแลระบบ', 'สั่งปิดระบบนิทรรศการทั้งหมดหลังจบเวลาทำการ...');

    // ตัดไฟเตรียมพร้อมเวทีเทสลาคอยล์เข้าสู่สถานะปลอดภัยเสมอเมื่อปิดระบบจบวัน
    this.teslaStage.demoActive = false;
    this.teslaStage.standbyPowerOn = false;
    this.teslaStage.backdropLightOn = false;
    this.teslaStage.narrationOn = false;
    this.teslaStage.lastActionTh = 'ตัดไฟเข้าสู่โหมดปลอดภัยหลังจบเวลาทำการ';

    for (const st of this.stations.values()) {
      st.appStatus = 'stopped';
      st.pcState = 'off';
      st.relayLastActionTh = 'สั่ง Shutdown Windows ปลอดภัยและยืนยันเครื่องดับแล้ว';
      this.evaluateStationReadiness(st);
    }
    await this.setAllZonesLighting('all_off', true);

    this.systemMode = 'standby';
    this.logEvent('ระบบควบคุมกลาง', 'ปิดคอมพิวเตอร์ทุกจุด ตัดไฟเตรียมพร้อมเวทีเทสลาคอยล์ และปิดไฟแสงสว่างทุกพื้นที่เรียบร้อย');
    this.emitState();
    return { ok: true };
  }

  // ---------------- 6. ตัวประมวลผลคำสั่งจากพอร์ตรีโมท (TCP Socket & HTTP Remote API) ----------------
  recordRemoteCommand(sourceInfo, rawCmd, result) {
    this.remoteCommandLog.unshift({
      id: `RCMD-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      ts: Date.now(),
      transport: sourceInfo.transport || 'HTTP',
      ip: sourceInfo.ip || '127.0.0.1',
      command: typeof rawCmd === 'string' ? rawCmd : JSON.stringify(rawCmd),
      ok: Boolean(result?.ok),
      summary: result?.message || result?.error || result?.cmd || 'สำเร็จ'
    });
    if (this.remoteCommandLog.length > 25) this.remoteCommandLog.length = 25;
  }

  async executeRemoteCommand(input, sourceInfo = { transport: 'HTTP', ip: '127.0.0.1' }) {
    let cmd = '';
    let args = {};
    const displayRaw = typeof input === 'string' ? input.trim() : input;

    if (typeof input === 'string') {
      const tokens = input.trim().split(/\s+/);
      cmd = (tokens[0] || '').toUpperCase();
      args = { tokens: tokens.slice(1) };
    } else if (input && typeof input === 'object') {
      cmd = String(input.cmd || input.command || '').toUpperCase();
      args = input;
    }

    let result;
    try {
        if (!cmd || cmd === 'HELP') {
        result = {
          ok: true,
          cmd: 'HELP',
          commands: [
            'PING',
            'STATUS',
            'SYSTEM ON | SYSTEM OFF',
            'LIGHT <entrance|tesla|zone-1|zone-2|zone-3|zone-4|ALL> <downlight|tracklight|all|exhibition> <ON|OFF>',
            'TESLA <DEMO_START|DEMO_STOP|EMERGENCY_CUTOFF|STANDBY_ON|STANDBY_OFF|BACKDROP_ON|BACKDROP_OFF|AUDIO_ON|AUDIO_OFF|VOLUME>',
            'PC <stationId|areaId> <ON|OFF|RESET|APP_START|APP_STOP|APP_RESTART|FULLSCREEN|RESET_ROUND|CALIBRATE>',
            'SETTINGS <stationId> <JSON>',
            'DRILL <scenario|clear_all>'
          ]
        };
      } else if (cmd === 'PING') {
        result = { ok: true, cmd: 'PING', pong: true, ts: Date.now(), systemMode: this.systemMode };
      } else if (cmd === 'STATUS') {
        const snap = this.getSnapshot();
        result = {
          ok: true,
          cmd: 'STATUS',
          systemMode: snap.systemMode,
          summary: snap.summary,
          teslaStage: {
            demoActive: snap.teslaStage.demoActive,
            standbyPowerOn: snap.teslaStage.standbyPowerOn,
            backdropLightOn: snap.teslaStage.backdropLightOn,
            narrationOn: snap.teslaStage.narrationOn,
            allSafe: snap.teslaStage.interlocks.allSafe
          },
          lighting: snap.zoneLighting.map((z) => ({
            areaId: z.zoneId,
            nameTh: z.zoneNameTh,
            downlightOn: z.downlight.on,
            tracklightOn: z.tracklight.on
          })),
          stations: snap.stations.map((s) => ({
            id: s.id,
            areaId: s.zoneId,
            nameTh: s.nameTh,
            pcState: s.pcState,
            appStatus: s.appStatus,
            overallStatus: s.overallStatus
          }))
        };
      } else if (cmd === 'SYSTEM') {
        const sub = String(args.action || args.mode || args.tokens?.[0] || '').toUpperCase();
        if (sub === 'ON' || sub === 'STARTUP' || sub === 'START') {
          await this.startupExhibition();
          result = { ok: true, cmd: 'SYSTEM', message: 'รีโมทสั่งเปิดระบบนิทรรศการทั้งหมดเรียบร้อย' };
        } else if (sub === 'OFF' || sub === 'SHUTDOWN' || sub === 'STOP') {
          await this.shutdownExhibition();
          result = { ok: true, cmd: 'SYSTEM', message: 'รีโมทสั่งปิดระบบนิทรรศการทั้งหมดเรียบร้อย' };
        } else {
          result = { ok: false, error: 'รูปแบบคำสั่ง: SYSTEM ON หรือ SYSTEM OFF' };
        }
      } else if (cmd === 'LIGHT') {
        const areaRaw = String(args.areaId || args.zoneId || args.tokens?.[0] || '').toLowerCase();
        const typeRaw = String(args.lightType || args.type || args.tokens?.[1] || 'all').toLowerCase();
        const stateRaw =
          args.on !== undefined
            ? (args.on ? 'ON' : 'OFF')
            : String(args.state || args.tokens?.[2] || 'ON').toUpperCase();
        const turnOn = stateRaw === 'ON' || stateRaw === '1' || stateRaw === 'TRUE';

        if (areaRaw === 'all') {
          const mode = typeRaw === 'exhibition' ? 'exhibition' : turnOn ? 'all_on' : 'all_off';
          await this.setAllZonesLighting(mode);
          result = { ok: true, cmd: 'LIGHT', areaId: 'all', mode, message: `รีโมทสั่งไฟทุกพื้นที่ (${mode})` };
        } else if (typeRaw === 'all') {
          const r1 = await this.setZoneLightingSwitch(areaRaw, 'downlight', turnOn);
          if (!r1.ok) result = r1;
          else {
            await this.setZoneLightingSwitch(areaRaw, 'tracklight', turnOn);
            result = {
              ok: true,
              cmd: 'LIGHT',
              areaId: areaRaw,
              on: turnOn,
              message: `รีโมทสั่ง${turnOn ? 'เปิด' : 'ปิด'}ไฟทั้งหมดของ ${areaRaw}`
            };
          }
        } else {
          const r = await this.setZoneLightingSwitch(areaRaw, typeRaw, turnOn);
          result = r.ok
            ? { ...r, cmd: 'LIGHT', message: `รีโมทสั่ง${turnOn ? 'เปิด' : 'ปิด'}ไฟ ${typeRaw} ของ ${areaRaw}` }
            : r;
        }
      } else if (cmd === 'TESLA') {
        const sub = String(args.action || args.tokens?.[0] || '').toUpperCase();
        const mapAction = {
          DEMO_START: ['demo_start', {}],
          START: ['demo_start', {}],
          DEMO_STOP: ['demo_stop', {}],
          STOP: ['demo_stop', {}],
          EMERGENCY_CUTOFF: ['emergency_cutoff', {}],
          CUTOFF: ['emergency_cutoff', {}],
          STANDBY_ON: ['toggle_standby', { on: true }],
          STANDBY_OFF: ['toggle_standby', { on: false }],
          POWER_ON: ['toggle_standby', { on: true }],
          POWER_OFF: ['toggle_standby', { on: false }],
          BACKDROP_ON: ['toggle_backdrop', { on: true }],
          BACKDROP_OFF: ['toggle_backdrop', { on: false }],
          AUDIO_ON: ['toggle_narration', { on: true }],
          AUDIO_OFF: ['toggle_narration', { on: false }],
          VOLUME: ['set_volume', { volumePct: Number(args.volumePct ?? args.tokens?.[1] ?? 80) }],
          AUTO_DIM_ON: ['set_auto_dim', { autoDimStageLight: true }],
          AUTO_DIM_OFF: ['set_auto_dim', { autoDimStageLight: false }],
          RESET_SAFETY: ['set_interlock', { glassDoorClosed: true, eStopClear: true }]
        }[sub];
        if (!mapAction) {
          result = {
            ok: false,
            error: 'รูปแบบคำสั่ง TESLA: DEMO_START | DEMO_STOP | STANDBY_ON | STANDBY_OFF | BACKDROP_ON | BACKDROP_OFF | AUDIO_ON | AUDIO_OFF'
          };
        } else {
          result = await this.controlTeslaStage(mapAction[0], mapAction[1]);
        }
      } else if (cmd === 'PC' || cmd === 'STATION') {
        const target = String(args.stationId || args.areaId || args.target || args.tokens?.[0] || '').toLowerCase();
        const act = String(args.action || args.tokens?.[1] || '').toUpperCase();

        if (this.zoneLighting.has(target) && (act === 'ON' || act === 'OFF')) {
          const out = await this.setZoneStationsPower(target, act === 'ON');
          result = out.ok
            ? { ...out, cmd: 'PC', message: `รีโมทสั่ง${act === 'ON' ? 'เปิด' : 'ปิด'}คอมทั้งกลุ่ม ${target} (${out.count} เครื่อง)` }
            : out;
        } else if (act === 'ON' || act === 'PC_ON') {
          result = await this.controlStationPower(target, 'pc_on');
        } else if (act === 'OFF' || act === 'PC_OFF') {
          result = await this.controlStationPower(target, 'pc_off');
        } else if (act === 'RESET' || act === 'FORCE_RESET') {
          result = await this.controlStationPower(target, 'pc_force_reset');
        } else if (act === 'APP_START') {
          result = await this.controlStationApp(target, 'app_start');
        } else if (act === 'APP_STOP') {
          result = await this.controlStationApp(target, 'app_stop');
        } else if (act === 'APP_RESTART' || act === 'RESTART_APP') {
          result = await this.controlStationApp(target, 'app_restart');
        } else if (act === 'FULLSCREEN') {
          result = await this.controlStationApp(target, 'toggle_fullscreen');
        } else if (act === 'RESET_ROUND' || act === 'CALIBRATE' || act === 'RESCAN_PERIPHERALS') {
          result = await this.controlStationApp(target, 'quick_command', { command: act.toLowerCase() });
        } else {
          result = { ok: false, error: 'รูปแบบคำสั่ง: PC <รหัสเครื่องหรือชื่อพื้นที่> <ON|OFF|RESET|APP_START|APP_STOP|APP_RESTART|FULLSCREEN|RESET_ROUND|CALIBRATE>' };
        }
      } else if (cmd === 'SETTINGS') {
        const stId = String(args.stationId || args.tokens?.[0] || '').toLowerCase();
        let settingsObj = args.settings;
        if (!settingsObj && args.tokens?.length > 1) {
          settingsObj = JSON.parse(args.tokens.slice(1).join(' '));
        }
        result = await this.controlStationApp(stId, 'update_settings', { settings: settingsObj || {} });
      } else if (cmd === 'DRILL') {
        const sc = String(args.scenario || args.tokens?.[0] || 'clear_all');
        const out = await this.triggerDrill(sc);
        result = { ok: true, cmd: 'DRILL', scenario: sc, result: out };
      } else {
        result = { ok: false, error: `ไม่รู้จักคำสั่งรีโมท "${cmd}" (พิมพ์ HELP เพื่อดูคำสั่งทั้งหมด)` };
      }
    } catch (err) {
      result = { ok: false, error: err.message };
    }

    if (cmd !== 'STATUS' && cmd !== 'PING' && cmd !== 'HELP') {
      this.recordRemoteCommand(sourceInfo, displayRaw, result);
      if (result?.ok) {
        this.logEvent(
          `พอร์ตรีโมท (${sourceInfo.transport} ${sourceInfo.ip})`,
          result.message || `รับคำสั่ง ${typeof displayRaw === 'string' ? displayRaw : cmd}`
        );
      }
      this.emitState();
    }
    return result;
  }

  // ---------------- 7. จำลองสถานการณ์ทดสอบความพร้อมของแอปและอุปกรณ์ต่อพ่วง ----------------
  async triggerDrill(scenario) {
    if (scenario === 'clear_all') {
      this.teslaStage.interlocks.glassDoorClosed = true;
      this.teslaStage.interlocks.eStopClear = true;
      this.teslaStage.interlocks.keySwitchReady = true;
      this.recomputeTeslaInterlocks();
      this.teslaStage.demoActive = false;
      this.teslaStage.standbyPowerOn = false;
      this.teslaStage.narrationOn = false;
      this.teslaStage.lastActionTh = 'โหมดปกติ (วงจรนิรภัยเวทีเทสลาคอยล์พร้อมครบทุกจุด)';

      for (const st of this.stations.values()) {
        st.pcState = 'on';
        st.arduinoConnected = true;
        st.appStatus = 'running';
        st.fullscreen = true;
        for (const p of st.peripherals) p.connected = true;
        this.resolveStationAlerts(st.id);
        this.evaluateStationReadiness(st);
      }
      await this.setAllZonesLighting('exhibition');
      this.systemMode = 'operating';
      this.logEvent('ระบบทดสอบ', 'คืนค่าอุปกรณ์ต่อพ่วง วงจรนิรภัยเทสลาคอยล์ และแอปจัดแสดงทุกจุดกลับมาพร้อมทำงาน 100%');
      this.emitState();
      return { ok: true };
    }

    if (scenario === 'tesla_interlock_open') {
      await this.controlTeslaStage('set_interlock', { glassDoorClosed: false });
      const st = this.stations.get('st-tesla-stage');
      const door = st?.peripherals.find((p) => p.id === 'tsl-door');
      if (door) door.connected = false;
      if (st) this.evaluateStationReadiness(st);
      this.emitState();
      return { ok: true, scenario };
    }

    if (scenario === 'ar_camera_unplugged') {
      const st = this.stations.get('st-z2-ar');
      const cam = st.peripherals.find((p) => p.id === 'cam-ar');
      cam.connected = false;
      this.evaluateStationReadiness(st);
      const alt = this.raiseStationAlert(
        st,
        'กล้องจับท่าทางผู้เล่น AR บนขอบจอ ยังไม่เชื่อมต่อ (สาย USB หลุด)',
        'เครื่องคอมพิวเตอร์และแอปเกม AR ใน Zone 2 เปิดทำงานอยู่ แต่มองไม่เห็นกล้อง USB 3.0 บนขอบจอ 55 นิ้ว'
      );
      this.emitState();
      return alt;
    }

    if (scenario === 'z3_projector_disconnected') {
      const st = this.stations.get('st-z3-immersive');
      const pj = st.peripherals.find((p) => p.id === 'pj-z3-wall');
      pj.connected = false;
      this.evaluateStationReadiness(st);
      const alt = this.raiseStationAlert(
        st,
        'เครื่องฉายโปรเจคเตอร์ตัวที่ 1 (ฉายผนังโค้ง) ขาดการเชื่อมต่อ',
        'Media Server ใน Zone 3 ตรวจไม่พบสัญญาณตอบกลับจากโปรเจคเตอร์ผนังโค้ง กรุณาตรวจสายสัญญาณหรือไฟเลี้ยงโปรเจคเตอร์'
      );
      this.emitState();
      return alt;
    }

    if (scenario === 'race_app_frozen') {
      const st = this.stations.get('st-z1-race');
      st.appStatus = 'frozen';
      this.evaluateStationReadiness(st);
      const alt = this.raiseStationAlert(
        st,
        'แอปเกมแข่งขันปั่น เขย่า โยก 4 เลน ค้างไม่ตอบสนอง',
        'สามารถกดปุ่ม "รีสตาร์ทแอป" หรือ "บังคับรีเซ็ตด้วยรีเลย์ Arduino" จากหน้าต่างตั้งค่าเครื่องเล่นใน Zone 1 ได้ทันที'
      );
      this.emitState();
      return alt;
    }

    if (scenario === 'kiosk_touch_unplugged') {
      const st = this.stations.get('st-z2-plants');
      const tch = st.peripherals.find((p) => p.id === 'touch-43b');
      tch.connected = false;
      this.evaluateStationReadiness(st);
      const alt = this.raiseStationAlert(
        st,
        'สายสัญญาณระบบสัมผัสหน้าจอ (USB Touch) ไม่เชื่อมต่อ',
        'จอภาพ 43 นิ้วใน Zone 2 แสดงผลปกติ แต่ผู้ชมแตะหน้าจอไม่ได้ กรุณาตรวจสาย USB Touch ในช่องเซอร์วิสหลังผนังตะวันตก'
      );
      this.emitState();
      return alt;
    }

    if (scenario === 'vr_motion_unplugged') {
      const st = this.stations.get('st-z4-vr');
      const mot = st.peripherals.find((p) => p.id === 'vr-motion');
      mot.connected = false;
      this.evaluateStationReadiness(st);
      const alt = this.raiseStationAlert(
        st,
        'ชุดควบคุมฐานเก้าอี้เคลื่อนไหว (Motion Platform) ยังไม่เชื่อมต่อ',
        'สามารถเข้าไปที่ "ตั้งค่าหน้าเครื่อง" ของ VR Cinema ใน Zone 4 เพื่อสลับเป็นโหมด "ปิดการขยับเก้าอี้ (ชมเฉพาะภาพ VR)" ให้เปิดบริการต่อชั่วคราวได้'
      );
      this.emitState();
      return alt;
    }

    return { ok: false, error: `ไม่รู้จักรายการทดสอบ ${scenario}` };
  }

  updateNotifyConfig(cfg) {
    this.notifyConfig = {
      enabled: Boolean(cfg.enabled),
      webhookUrl: String(cfg.webhookUrl || '').trim(),
      telegramBotToken: String(cfg.telegramBotToken || '').trim(),
      telegramChatId: String(cfg.telegramChatId || '').trim()
    };
    fs.writeFileSync(this.configPath, JSON.stringify(this.notifyConfig, null, 2), 'utf-8');
    this.logEvent('ตั้งค่าระบบ', 'บันทึกช่องทางการส่งแจ้งเตือนเข้ามือถือทีมดูแลแล้ว');
    return this.notifyConfig;
  }

  getStaticMapData() {
    return {
      meta: this.seed.meta,
      controlAreas: this.seed.controlAreas,
      zones: this.seed.zones,
      geometry: this.seed.geometry
    };
  }

  getSnapshot() {
    const zlArr = Array.from(this.zoneLighting.values());
    const stArr = Array.from(this.stations.values());

    let lightsOnCount = 0;
    for (const z of zlArr) {
      if (z.downlight.on) lightsOnCount++;
      if (z.tracklight.on) lightsOnCount++;
    }

    const pcsOnCount = stArr.filter((s) => s.pcState === 'on').length;
    const readyCount = stArr.filter((s) => s.overallStatus === 'ready').length;
    const issueCount = stArr.filter((s) => s.overallStatus === 'issue').length;

    return {
      ts: Date.now(),
      systemMode: this.systemMode,
      summary: {
        areasCount: zlArr.length,
        lightsOnCount,
        lightsTotalCount: zlArr.length * 2,
        pcsOnCount,
        pcsTotalCount: stArr.length,
        stationsReadyCount: readyCount,
        stationsIssueCount: issueCount
      },
      controlAreas: this.seed.controlAreas,
      teslaStage: this.teslaStage,
      zoneLighting: zlArr,
      stations: stArr,
      remotePort: this.remoteInfoProvider ? this.remoteInfoProvider() : null,
      remoteCommandLog: this.remoteCommandLog,
      alerts: this.alerts.slice(0, 40),
      activityLog: this.activityLog.slice(0, 40),
      notifyConfig: {
        enabled: this.notifyConfig.enabled,
        webhookUrl: this.notifyConfig.webhookUrl,
        telegramChatId: this.notifyConfig.telegramChatId,
        hasTelegramToken: Boolean(this.notifyConfig.telegramBotToken)
      }
    };
  }
}
