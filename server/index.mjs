import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EcsEngine } from './engine.mjs';
import { RemotePortManager } from './remote_port.mjs';
import { dispatchExternalAlert } from './protocols.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(APP_ROOT, 'public');
const DATA_DIR = path.join(APP_ROOT, 'data');
const FLOORPLANS_DIR = path.join(APP_ROOT, 'floorplans');

const PORT = Number(process.env.PORT || 4300);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

export function createEcsServer() {
  const engine = new EcsEngine(DATA_DIR);
  const remoteManager = new RemotePortManager(engine, DATA_DIR);
  const sseClients = new Set();

  const broadcastSse = (event, payload) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  engine.on('state', (snap) => broadcastSse('state', snap));
  engine.on('alert', (alt) => broadcastSse('alert', alt));

  const sendJson = (res, status, obj) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, X-Remote-Token, X-Remote-Session',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
    });
    res.end(JSON.stringify(obj));
  };

  const readJsonBody = (req) =>
    new Promise((resolve, reject) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 1_000_000) req.destroy();
      });
      req.on('end', () => {
        if (!raw) return resolve({});
        try {
          resolve(JSON.parse(raw));
        } catch (err) {
          reject(err);
        }
      });
      req.on('error', reject);
    });

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, X-Remote-Token, X-Remote-Session',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
      });
      return res.end();
    }

    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(urlObj.pathname);
    const clientIp = (req.socket.remoteAddress || '127.0.0.1').replace(/^::ffff:/, '');
    const isLocalHost = clientIp === '127.0.0.1' || clientIp === '::1' || clientIp === 'localhost';

    const ensureControlAuth = (body = {}) => {
      if (isLocalHost) return true;
      const token = req.headers['x-remote-token'] || body.token || urlObj.searchParams.get('token');
      const sessionToken = req.headers['x-remote-session'] || body.sessionToken;
      const voicePhrase = body.voicePhrase;
      return remoteManager.validateRemoteAuth({ token, sessionToken, voicePhrase });
    };

    try {
      // 1. Real-time SSE stream
      if (req.method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*'
        });
        res.write(`event: state\ndata: ${JSON.stringify(engine.getSnapshot())}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // 2. Map geometry & snapshot
      if (req.method === 'GET' && pathname === '/api/map-data') {
        return sendJson(res, 200, engine.getStaticMapData());
      }
      if (req.method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, engine.getSnapshot());
      }

      // Guard all POST control/settings APIs for remote LAN clients when Voice/PIN lock is enabled
      if (
        req.method === 'POST' &&
        pathname.startsWith('/api/') &&
        pathname !== '/api/remote/verify-auth' &&
        pathname !== '/api/remote/command' &&
        pathname !== '/api/remote/config'
      ) {
        if (!ensureControlAuth()) {
          return sendJson(res, 401, {
            ok: false,
            locked: true,
            error: 'กรุณาปลดล็อกด้วยรหัสผ่านเสียงก่อนสั่งงานหรือปรับตั้งค่า'
          });
        }
      }

      // 3. Master exhibition startup / shutdown
      if (req.method === 'POST' && pathname === '/api/system/startup') {
        return sendJson(res, 200, await engine.startupExhibition());
      }
      if (req.method === 'POST' && pathname === '/api/system/shutdown') {
        return sendJson(res, 200, await engine.shutdownExhibition());
      }

      // 4. Tesla Coil Demonstration Stage Control
      if (req.method === 'POST' && pathname === '/api/tesla') {
        const body = await readJsonBody(req);
        const out = await engine.controlTeslaStage(body.action, body);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      // 5. Area Lighting Switches (โถงทางเข้า, เวทีเทสลาคอยล์, Zone 1 - Zone 4)
      if (req.method === 'POST' && pathname === '/api/lighting/all') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await engine.setAllZonesLighting(body.mode || 'exhibition'));
      }
      const zoneLightMatch = pathname.match(/^\/api\/lighting\/(entrance|tesla|zone-[1-4])$/);
      if (req.method === 'POST' && zoneLightMatch) {
        const body = await readJsonBody(req);
        const out = await engine.setZoneLightingSwitch(zoneLightMatch[1], body.lightType, Boolean(body.on));
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      // 6. Area-wide PC Relay Power
      const zonePcsMatch = pathname.match(/^\/api\/zones\/(entrance|tesla|zone-[1-4])\/pcs$/);
      if (req.method === 'POST' && zonePcsMatch) {
        const body = await readJsonBody(req);
        const out = await engine.setZoneStationsPower(zonePcsMatch[1], Boolean(body.powerOn));
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      // 7. Individual Exhibit PC Station Power (Arduino Relay) & App/Peripheral/Remote Settings
      const stPowerMatch = pathname.match(/^\/api\/stations\/([^/]+)\/power$/);
      if (req.method === 'POST' && stPowerMatch) {
        const body = await readJsonBody(req);
        const out = await engine.controlStationPower(stPowerMatch[1], body.action);
        return sendJson(res, out.ok ? 200 : 400, out);
      }
      const stAppMatch = pathname.match(/^\/api\/stations\/([^/]+)\/app$/);
      if (req.method === 'POST' && stAppMatch) {
        const body = await readJsonBody(req);
        const out = await engine.controlStationApp(stAppMatch[1], body.action, body);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      // 8. Remote Control Port (QR Code, Voice Passphrase Auth, HTTP REST & TCP Port Config)
      const isLocalAdmin = clientIp === '127.0.0.1' || clientIp === '::1' || clientIp === 'localhost';

      if (req.method === 'GET' && pathname === '/api/remote/info') {
        return sendJson(res, 200, { ok: true, remotePort: remoteManager.getPublicStatus() });
      }
      if (req.method === 'GET' && pathname === '/api/remote/admin-config') {
        if (!ensureControlAuth()) {
          return sendJson(res, 401, { ok: false, locked: true, error: 'กรุณาปลดล็อกรหัสผ่านเสียงก่อนดูการตั้งค่า' });
        }
        return sendJson(res, 200, { ok: true, adminConfig: remoteManager.getAdminConfig() });
      }
      if (req.method === 'GET' && pathname === '/api/remote/qr') {
        const ipParam = urlObj.searchParams.get('ip') || '';
        return sendJson(res, 200, { ok: true, ...remoteManager.generateQrForIp(ipParam) });
      }
      if (req.method === 'POST' && pathname === '/api/remote/verify-auth') {
        const body = await readJsonBody(req);
        const out = remoteManager.verifyVoiceOrPin(body, clientIp);
        return sendJson(res, out.ok ? 200 : 401, out);
      }
      if (req.method === 'POST' && pathname === '/api/remote/config') {
        const body = await readJsonBody(req);
        if (!ensureControlAuth(body)) {
          return sendJson(res, 401, { ok: false, locked: true, error: 'กรุณาปลดล็อกรหัสผ่านเสียงก่อนบันทึกการตั้งค่า' });
        }
        const out = await remoteManager.updateConfig(body);
        return sendJson(res, out.ok ? 200 : 400, out);
      }
      if (req.method === 'POST' && pathname === '/api/remote/command') {
        const body = await readJsonBody(req);
        const token = req.headers['x-remote-token'] || body.token || urlObj.searchParams.get('token');
        const sessionToken = req.headers['x-remote-session'] || body.sessionToken;
        const voicePhrase = body.voicePhrase;
        const bypassLocalTest = Boolean(isLocalAdmin && body.adminTest === true);

        if (!bypassLocalTest && !remoteManager.validateRemoteAuth({ token, sessionToken, voicePhrase })) {
          return sendJson(res, 401, {
            ok: false,
            locked: true,
            error: 'กรุณาปลดล็อกด้วยรหัสผ่านเสียง (Voice Passphrase) ก่อนสั่งงานผ่านรีโมท'
          });
        }
        const cmdPayload = body.rawCommand ? String(body.rawCommand) : body;
        const out = await engine.executeRemoteCommand(cmdPayload, {
          transport: 'HTTP',
          ip: clientIp
        });
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      // 9. Drills & Notification Settings
      const drillMatch = pathname.match(/^\/api\/drills\/([^/]+)$/);
      if (req.method === 'POST' && drillMatch) {
        const out = await engine.triggerDrill(drillMatch[1]);
        return sendJson(res, 200, { ok: true, result: out });
      }
      if (req.method === 'POST' && pathname === '/api/settings/notifications') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, notifyConfig: engine.updateNotifyConfig(body) });
      }
      if (req.method === 'POST' && pathname === '/api/settings/notifications/test') {
        const resDispatch = await dispatchExternalAlert(
          {
            zoneNameTh: 'ห้องควบคุมกลาง',
            stationNameTh: 'ระบบควบคุมหลักนิทรรศการเมืองไฟฟ้า',
            title: 'ทดสอบส่งข้อความแจ้งเตือนเข้ามือถือสำเร็จ',
            serviceLocationTh: 'ห้องควบคุมกลาง อาคาร 2 ชั้น 3',
            createdAt: Date.now()
          },
          engine.notifyConfig
        );
        return sendJson(res, 200, { ok: true, ...resDispatch });
      }

      // 10. Serve exported CAD floorplans
      if (req.method === 'GET' && pathname.startsWith('/floorplans/')) {
        const fpFile = path.join(FLOORPLANS_DIR, path.basename(pathname));
        if (fs.existsSync(fpFile) && fs.statSync(fpFile).isFile()) {
          const ext = path.extname(fpFile).toLowerCase();
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
          return fs.createReadStream(fpFile).pipe(res);
        }
      }

      // 11. Dedicated Web Touch Remote UI (/remote) & Static UI assets
      if (req.method === 'GET') {
        const relPath =
          pathname === '/'
            ? 'index.html'
            : pathname === '/remote' || pathname === '/remote/'
              ? 'remote.html'
              : pathname.replace(/^\/+/, '');
        const safePath = path.normalize(path.join(PUBLIC_DIR, relPath));
        if (safePath.startsWith(PUBLIC_DIR) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
          const ext = path.extname(safePath).toLowerCase();
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'no-cache'
          });
          return fs.createReadStream(safePath).pipe(res);
        }
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  server.on('listening', () => {
    const addr = server.address();
    if (addr && typeof addr === 'object' && addr.port) {
      remoteManager.setHttpPort(addr.port);
    }
  });

  return { server, engine, remoteManager };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { server, engine, remoteManager } = createEcsServer();
  engine.startTelemetryLoop();
  server.listen(PORT, '0.0.0.0', async () => {
    const rStatus = await remoteManager.start();
    console.log(`==================================================================`);
    console.log(`  ELECTRIC CITY — Exhibition Control System (ECS) Active`);
    console.log(`  Main UI     : http://localhost:${PORT}`);
    console.log(`  Web Remote  : ${rStatus.webRemoteUrl}`);
    console.log(`  TCP Remote  : ${rStatus.tcpEndpoint || 'Disabled'}`);
    console.log(`==================================================================`);
  });
}
