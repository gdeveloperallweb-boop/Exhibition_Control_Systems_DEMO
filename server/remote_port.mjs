import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { generateQrSvg } from './qrcode.mjs';

export function getLanIpList() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) {
        ips.push(ni.address);
      }
    }
  }
  if (ips.length === 0) ips.push('127.0.0.1');
  return ips;
}

/**
 * ปรับข้อความเสียงพูดให้เปรียบเทียบได้แม่นยำ (ตัดช่องว่าง เครื่องหมายวรรคตอน และแปลงเป็นตัวพิมพ์เล็ก)
 */
export function normalizeVoicePhrase(phrase) {
  return String(phrase || '')
    .trim()
    .toLowerCase()
    .replace(/[\s.,!?'"\-_;:()[\]{}]/g, '');
}

export class RemotePortManager {
  constructor(engine, dataDir) {
    this.engine = engine;
    this.configPath = path.join(dataDir, 'remote_config.json');
    this.tcpServer = null;
    this.activeTcpPort = null;
    this.lastBindError = null;
    this.clients = new Map();
    this.clientSeq = 0;
    this.httpPort = Number(process.env.PORT || 4300);

    // รายการ Session Token ที่ปลดล็อกผ่านเสียงพูดหรือ PIN สำเร็จแล้ว (อายุ 12 ชั่วโมง)
    this.unlockedSessions = new Map(); // sessionToken -> { createdAt, method, ip }

    const defaultTcpPort =
      process.env.ECS_REMOTE_TCP_PORT !== undefined
        ? Number(process.env.ECS_REMOTE_TCP_PORT)
        : 4310;

    const isTestMode = process.env.ECS_SELFTEST === '1' || process.env.ECS_SMOKE_TEST === '1';
    this.isTestMode = isTestMode;

    const saved = !isTestMode && fs.existsSync(this.configPath)
      ? JSON.parse(fs.readFileSync(this.configPath, 'utf-8'))
      : {};

    this.config = {
      tcpEnabled: saved.tcpEnabled !== undefined ? Boolean(saved.tcpEnabled) : true,
      tcpPort: Number.isInteger(saved.tcpPort) ? saved.tcpPort : defaultTcpPort,
      requireToken: Boolean(saved.requireToken),
      accessToken: String(saved.accessToken || ''),
      voiceAuthEnabled: saved.voiceAuthEnabled !== undefined ? Boolean(saved.voiceAuthEnabled) : true,
      voicePhrase: String(saved.voicePhrase || 'เปิดระบบเมืองไฟฟ้า'),
      voiceLang: String(saved.voiceLang || 'th-TH'),
      selectedLanIp: String(saved.selectedLanIp || '')
    };

    if (process.env.ECS_REMOTE_TCP_PORT !== undefined) {
      this.config.tcpPort = Number(process.env.ECS_REMOTE_TCP_PORT);
    }

    this.engine.setRemoteInfoProvider(() => this.getPublicStatus());

    this.engine.on('alert', (alt) => {
      this.broadcastTcpEvent('ALERT', alt);
    });
  }

  setHttpPort(port) {
    this.httpPort = port;
  }

  isLockActive() {
    const hasVoice = Boolean(this.config.voiceAuthEnabled && normalizeVoicePhrase(this.config.voicePhrase));
    const hasPin = Boolean(this.config.requireToken && this.config.accessToken);
    return hasVoice || hasPin;
  }

  issueSessionToken(method, ip) {
    const tok = `RMT_SES_${crypto.randomBytes(18).toString('hex')}`;
    this.unlockedSessions.set(tok, {
      createdAt: Date.now(),
      method,
      ip
    });
    return tok;
  }

  isValidSession(sessionToken) {
    if (!sessionToken) return false;
    const rec = this.unlockedSessions.get(sessionToken);
    if (!rec) return false;
    if (Date.now() - rec.createdAt > 12 * 60 * 60 * 1000) {
      this.unlockedSessions.delete(sessionToken);
      return false;
    }
    return true;
  }

  /**
   * ตรวจสอบการปลดล็อกด้วยเสียงพูด (Voice Passphrase) หรือรหัส PIN สำรอง
   */
  verifyVoiceOrPin({ transcript, pin }, clientIp = '127.0.0.1') {
    if (!this.isLockActive()) {
      const sessionToken = this.issueSessionToken('open', clientIp);
      return { ok: true, unlocked: true, method: 'open', sessionToken };
    }

    // 1. ตรวจสอบคำรหัสเสียงพูด (Voice Passphrase)
    if (transcript !== undefined && String(transcript).trim() !== '') {
      if (!this.config.voiceAuthEnabled || !normalizeVoicePhrase(this.config.voicePhrase)) {
        return { ok: false, error: 'ระบบยังไม่ได้เปิดใช้งานรหัสผ่านด้วยเสียง' };
      }
      const expected = normalizeVoicePhrase(this.config.voicePhrase);
      const spoken = normalizeVoicePhrase(transcript);
      // อนุญาตทั้งตรงกัน 100% หรือพูดประโยคที่มีคำรหัสเสียงครบถ้วนชัดเจน
      if (spoken === expected || (expected.length >= 4 && spoken.includes(expected))) {
        const sessionToken = this.issueSessionToken('voice', clientIp);
        this.engine.logEvent(
          'พอร์ตรีโมท (Voice Auth)',
          `อุปกรณ์รีโมท (${clientIp}) ยืนยันรหัสผ่านด้วยเสียงสำเร็จ`
        );
        this.engine.emitState();
        return {
          ok: true,
          unlocked: true,
          method: 'voice',
          sessionToken,
          message: 'ยืนยันรหัสผ่านด้วยเสียงถูกต้อง ปลดล็อกรีโมทแล้ว'
        };
      }
      return {
        ok: false,
        unlocked: false,
        error: `เสียงพูด "${String(transcript).trim()}" ยังไม่ตรงกับคำรหัสที่ตั้งไว้ กรุณาลองพูดใหม่อีกครั้ง`
      };
    }

    // 2. ตรวจสอบรหัส Token / PIN สำรอง
    if (pin !== undefined && String(pin).trim() !== '') {
      if (this.config.accessToken && String(pin).trim() === this.config.accessToken) {
        const sessionToken = this.issueSessionToken('pin', clientIp);
        this.engine.logEvent(
          'พอร์ตรีโมท (PIN Auth)',
          `อุปกรณ์รีโมท (${clientIp}) ยืนยันรหัส PIN สำเร็จ`
        );
        this.engine.emitState();
        return {
          ok: true,
          unlocked: true,
          method: 'pin',
          sessionToken,
          message: 'ยืนยันรหัสผ่าน PIN สำเร็จ ปลดล็อกรีโมทแล้ว'
        };
      }
      return { ok: false, unlocked: false, error: 'รหัส PIN / Access Token ไม่ถูกต้อง' };
    }

    return { ok: false, unlocked: false, error: 'กรุณาพูดรหัสผ่านเสียงเพื่อปลดล็อกการใช้งาน' };
  }

  /**
   * ตรวจสอบสิทธิ์คำสั่ง HTTP / TCP Remote
   */
  validateRemoteAuth({ token, sessionToken, voicePhrase } = {}) {
    if (!this.isLockActive()) return true;
    if (sessionToken && this.isValidSession(sessionToken)) return true;
    if (token && this.isValidSession(token)) return true;
    if (token && this.config.accessToken && String(token).trim() === this.config.accessToken) {
      return true;
    }
    if (this.config.voiceAuthEnabled && this.config.voicePhrase) {
      const candidate = voicePhrase || token;
      if (candidate) {
        const exp = normalizeVoicePhrase(this.config.voicePhrase);
        const got = normalizeVoicePhrase(candidate);
        if (exp && (got === exp || (exp.length >= 4 && got.includes(exp)))) return true;
      }
    }
    return false;
  }

  async start() {
    await this.stopTcpServer();
    if (!this.config.tcpEnabled) {
      this.activeTcpPort = null;
      this.lastBindError = null;
      this.engine.emitState();
      return this.getPublicStatus();
    }

    const desiredPort = this.config.tcpPort;
    const server = net.createServer((socket) => this.handleSocket(socket));
    this.tcpServer = server;

    try {
      const boundPort = await new Promise((resolve, reject) => {
        const onErr = (err) => {
          if (err.code === 'EADDRINUSE' && desiredPort !== 0) {
            server.listen(0, '0.0.0.0', () => resolve(server.address().port));
          } else {
            reject(err);
          }
        };
        server.once('error', onErr);
        server.listen(desiredPort, '0.0.0.0', () => {
          server.removeListener('error', onErr);
          resolve(server.address().port);
        });
      });

      this.activeTcpPort = boundPort;
      this.lastBindError =
        desiredPort !== 0 && boundPort !== desiredPort
          ? `พอร์ต ${desiredPort} ถูกใช้งานอยู่ ระบบจึงสลับเปิดพอร์ตสำรอง ${boundPort} อัตโนมัติ`
          : null;
    } catch (err) {
      this.activeTcpPort = null;
      this.lastBindError = err.message;
    }

    this.engine.emitState();
    return this.getPublicStatus();
  }

  async stopTcpServer() {
    for (const c of this.clients.values()) {
      try {
        c.socket.destroy();
      } catch {}
    }
    this.clients.clear();

    if (this.tcpServer) {
      const srv = this.tcpServer;
      this.tcpServer = null;
      await new Promise((resolve) => {
        try {
          srv.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    this.activeTcpPort = null;
  }

  handleSocket(socket) {
    const clientId = `RMT-${++this.clientSeq}`;
    const remoteIp = (socket.remoteAddress || '127.0.0.1').replace(/^::ffff:/, '');
    // TCP Socket สำหรับ PLC / Touch Panel ตรวจสอบเฉพาะ requireToken (หากไม่ได้ล็อก PIN ให้สั่งงานได้เลย)
    const tcpNeedsPin = Boolean(this.config.requireToken && this.config.accessToken);
    const clientMeta = {
      id: clientId,
      socket,
      ip: remoteIp,
      port: socket.remotePort || 0,
      connectedAt: Date.now(),
      authed: !tcpNeedsPin,
      subscribed: false
    };
    this.clients.set(clientId, clientMeta);
    this.engine.logEvent('พอร์ตรีโมท TCP', `อุปกรณ์ภายนอกเชื่อมต่อเข้ามาจาก ${remoteIp}`);
    this.engine.emitState();

    socket.setEncoding('utf-8');
    socket.write(
      JSON.stringify({
        ok: true,
        hello: 'ELECTRIC_CITY_ECS_REMOTE_V3',
        requireToken: tcpNeedsPin,
        hint: 'พิมพ์ HELP เพื่อดูรายการคำสั่ง หรือส่ง JSON บรรทัดเดียวคั่นด้วย \\n'
      }) + '\n'
    );

    let buffer = '';
    socket.on('data', async (chunk) => {
      buffer += chunk;
      if (buffer.length > 65536) {
        socket.write(JSON.stringify({ ok: false, error: 'Payload line too long' }) + '\n');
        buffer = '';
        return;
      }

      let nlIdx;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx).trim();
        buffer = buffer.slice(nlIdx + 1);
        if (!line) continue;

        const resp = await this.processTcpLine(clientMeta, line);
        if (resp && !socket.destroyed) {
          socket.write(JSON.stringify(resp) + '\n');
          if (resp._closeAfter) {
            socket.end();
          }
        }
      }
    });

    const cleanup = () => {
      if (this.clients.delete(clientId)) {
        this.engine.emitState();
      }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  async processTcpLine(clientMeta, line) {
    if (line.startsWith('{')) {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        return { ok: false, error: 'รูปแบบ JSON ไม่ถูกต้อง' };
      }
      if (!clientMeta.authed) {
        if (this.validateRemoteAuth({ token: parsed.token, voicePhrase: parsed.voicePhrase })) {
          clientMeta.authed = true;
        } else {
          return { ok: false, error: 'ต้องระบุรหัสผ่านพอร์ตรีโมท (token) ให้ถูกต้อง' };
        }
      }
      return this.engine.executeRemoteCommand(parsed, {
        transport: 'TCP',
        ip: clientMeta.ip
      });
    }

    const parts = line.trim().split(/\s+/);
    const verb = (parts[0] || '').toUpperCase();

    if (verb === 'QUIT' || verb === 'EXIT') {
      return { ok: true, message: 'ปิดการเชื่อมต่อพอร์ตรีโมทเรียบร้อย', _closeAfter: true };
    }

    if (verb === 'AUTH') {
      const token = parts.slice(1).join(' ');
      if (this.validateRemoteAuth({ token, voicePhrase: token })) {
        clientMeta.authed = true;
        return { ok: true, authed: true, message: 'ยืนยันรหัสพอร์ตรีโมทสำเร็จ' };
      }
      return { ok: false, authed: false, error: 'รหัสพอร์ตรีโมทไม่ถูกต้อง' };
    }

    if (!clientMeta.authed) {
      return { ok: false, error: 'กรุณายืนยันสิทธิ์ด้วยคำสั่ง AUTH <รหัสพอร์ตรีโมท> ก่อนสั่งงาน' };
    }

    if (verb === 'SUBSCRIBE') {
      clientMeta.subscribed = true;
      return { ok: true, subscribed: true, message: 'เปิดรับแจ้งเตือนเหตุการณ์สดผ่าน TCP แล้ว' };
    }

    return this.engine.executeRemoteCommand(line, {
      transport: 'TCP',
      ip: clientMeta.ip
    });
  }

  broadcastTcpEvent(eventType, payload) {
    const line = JSON.stringify({ event: eventType, ts: Date.now(), data: payload }) + '\n';
    for (const c of this.clients.values()) {
      if (c.subscribed && c.authed && !c.socket.destroyed) {
        try {
          c.socket.write(line);
        } catch {}
      }
    }
  }

  async updateConfig(newCfg) {
    const nextPort =
      newCfg.tcpPort !== undefined ? Number(newCfg.tcpPort) : this.config.tcpPort;
    if (!Number.isInteger(nextPort) || (nextPort !== 0 && (nextPort < 1024 || nextPort > 65535))) {
      return { ok: false, error: 'หมายเลขพอร์ต TCP ต้องอยู่ระหว่าง 1024 ถึง 65535' };
    }

    if (newCfg.voiceAuthEnabled && newCfg.voicePhrase !== undefined) {
      if (!normalizeVoicePhrase(newCfg.voicePhrase)) {
        return { ok: false, error: 'กรุณากำหนดคำรหัสเสียงอย่างน้อย 1 คำเมื่อเปิดใช้งานล็อกด้วยเสียง' };
      }
    }

    const prevPhrase = this.config.voicePhrase;
    const prevToken = this.config.accessToken;

    this.config = {
      tcpEnabled:
        newCfg.tcpEnabled !== undefined ? Boolean(newCfg.tcpEnabled) : this.config.tcpEnabled,
      tcpPort: nextPort,
      requireToken:
        newCfg.requireToken !== undefined ? Boolean(newCfg.requireToken) : this.config.requireToken,
      accessToken:
        newCfg.accessToken !== undefined
          ? String(newCfg.accessToken).trim()
          : this.config.accessToken,
      voiceAuthEnabled:
        newCfg.voiceAuthEnabled !== undefined
          ? Boolean(newCfg.voiceAuthEnabled)
          : this.config.voiceAuthEnabled,
      voicePhrase:
        newCfg.voicePhrase !== undefined
          ? String(newCfg.voicePhrase).trim()
          : this.config.voicePhrase,
      voiceLang:
        newCfg.voiceLang !== undefined
          ? String(newCfg.voiceLang).trim()
          : this.config.voiceLang,
      selectedLanIp:
        newCfg.selectedLanIp !== undefined
          ? String(newCfg.selectedLanIp).trim()
          : this.config.selectedLanIp
    };

    // หากรหัสเสียงหรือรหัส PIN เปลี่ยน ให้ล้าง Session เดิมของอุปกรณ์รีโมทเพื่อให้ยืนยันใหม่ทันที
    if (this.config.voicePhrase !== prevPhrase || this.config.accessToken !== prevToken) {
      this.unlockedSessions.clear();
    }

    if (!this.isTestMode) {
      fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), 'utf-8');
    }
    await this.start();

    this.engine.logEvent(
      'ตั้งค่าพอร์ตรีโมท',
      `อัปเดตพอร์ตรีโมท TCP :${this.activeTcpPort || this.config.tcpPort} • รหัสเสียง: ${this.config.voiceAuthEnabled ? 'เปิดใช้งาน' : 'ปิด'}`
    );
    this.engine.emitState();
    return { ok: true, remotePort: this.getPublicStatus(), adminConfig: this.getAdminConfig() };
  }

  /**
   * ข้อมูลสำหรับหน้าเครื่องควบคุมหลัก (localhost) เพื่อดู/แก้ไขคำรหัสเสียงและสร้าง QR Code
   */
  getAdminConfig() {
    const status = this.getPublicStatus();
    const qrSvg = generateQrSvg(status.webRemoteUrl);
    return {
      ...status,
      voicePhrase: this.config.voicePhrase,
      accessToken: this.config.accessToken,
      qrSvg
    };
  }

  generateQrForIp(ip) {
    const lanIps = getLanIpList();
    const chosen = lanIps.includes(ip) ? ip : lanIps[0] || '127.0.0.1';
    const url = `http://${chosen}:${this.httpPort}/remote`;
    return {
      ip: chosen,
      url,
      qrSvg: generateQrSvg(url)
    };
  }

  /**
   * ข้อมูลสถานะทั่วไป (ไม่เปิดเผยคำเฉลยรหัสเสียงหรือรหัส PIN ออกสู่เครือข่ายสาธารณะ)
   */
  getPublicStatus() {
    const lanIps = getLanIpList();
    const primaryIp =
      this.config.selectedLanIp && lanIps.includes(this.config.selectedLanIp)
        ? this.config.selectedLanIp
        : lanIps[0] || '127.0.0.1';
    return {
      tcpEnabled: this.config.tcpEnabled,
      configuredTcpPort: this.config.tcpPort,
      activeTcpPort: this.activeTcpPort,
      httpPort: this.httpPort,
      lanIps,
      selectedLanIp: primaryIp,
      webRemoteUrl: `http://${primaryIp}:${this.httpPort}/remote`,
      restEndpointUrl: `http://${primaryIp}:${this.httpPort}/api/remote/command`,
      tcpEndpoint: this.activeTcpPort ? `${primaryIp}:${this.activeTcpPort}` : null,
      lockRequired: this.isLockActive(),
      voiceAuthEnabled: Boolean(this.config.voiceAuthEnabled && normalizeVoicePhrase(this.config.voicePhrase)),
      voiceLang: this.config.voiceLang || 'th-TH',
      requireToken: Boolean(this.config.requireToken && this.config.accessToken),
      lastBindError: this.lastBindError,
      connectedClientsCount: this.clients.size,
      connectedClients: Array.from(this.clients.values()).map((c) => ({
        id: c.id,
        ip: c.ip,
        connectedAt: c.connectedAt,
        subscribed: c.subscribed
      }))
    };
  }
}
