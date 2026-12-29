import assert from 'node:assert/strict';
import net from 'node:net';
import { createEcsServer } from './index.mjs';

process.env.ECS_SELFTEST = '1';
process.env.ECS_REMOTE_TCP_PORT = '0';

function sendTcpCommand(port, line) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ host: '127.0.0.1', port });
    client.setEncoding('utf-8');
    let buf = '';
    let gotHello = false;

    client.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const msg = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!msg) continue;
        const parsed = JSON.parse(msg);
        if (!gotHello && parsed.hello) {
          gotHello = true;
          client.write(line + '\n');
        } else {
          client.end();
          resolve(parsed);
          return;
        }
      }
    });
    client.on('error', reject);
  });
}

async function runSelfTest() {
  const { server, engine, remoteManager } = createEcsServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  remoteManager.setHttpPort(port);
  await remoteManager.start();
  const tcpPort = remoteManager.activeTcpPort;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. ตรวจสอบหน้าหลัก (/) และหน้ารีโมท (/remote) ว่ามี Popup เทสลาคอยล์ และระบบแท็บเหมือนกันครบถ้วน
    const mainHtml = await (await fetch(`${base}/`)).text();
    const remoteHtml = await (await fetch(`${base}/remote`)).text();
    assert.ok(mainHtml.includes('id="tesla-dialog"'), 'หน้าหลักต้องมี Popup เวทีเทสลาคอยล์ในหน้าแอป');
    assert.ok(remoteHtml.includes('id="tesla-dialog"'), 'หน้ารีโมทต้องมี Popup เวทีเทสลาคอยล์ครบเหมือนแอปหลัก');
    assert.ok(remoteHtml.includes('role="tablist"') && remoteHtml.includes('id="station-dialog"'), 'หน้ารีโมทต้องเป็นระบบแท็บและตั้งค่าเครื่องเล่นได้ทุกอย่าง');

    // 2. ตรวจสอบการสร้าง QR Code SVG แบบ Offline
    const qrRes = await (await fetch(`${base}/api/remote/qr`)).json();
    assert.equal(qrRes.ok, true);
    assert.ok(qrRes.qrSvg.startsWith('<svg') && qrRes.qrSvg.includes('<path'));

    // 3. ทดสอบตั้งคำรหัสเสียง (Voice Passphrase) และปลดล็อกใช้งาน
    await fetch(`${base}/api/remote/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voiceAuthEnabled: true,
        voicePhrase: 'เปิดเมืองไฟฟ้า 2027',
        voiceLang: 'th-TH',
        tcpEnabled: true,
        tcpPort
      })
    });

    const blockedCmd = await fetch(`${base}/api/remote/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawCommand: 'LIGHT zone-1 downlight OFF' })
    });
    assert.equal(blockedCmd.status, 401);

    const okVoice = await (
      await fetch(`${base}/api/remote/verify-auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transcript: 'เปิด เมือง ไฟฟ้า 2027' })
      })
    ).json();
    assert.ok(okVoice.sessionToken);

    // 4. ทดสอบควบคุมและตั้งค่าหน้าเครื่องผ่านพอร์ตรีโมท (HTTP Session & TCP Remote)
    const authedSettings = await (
      await fetch(`${base}/api/remote/command`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Remote-Session': okVoice.sessionToken
        },
        body: JSON.stringify({
          cmd: 'SETTINGS',
          stationId: 'st-z1-race',
          settings: { volumePct: 85, roundDuration: '90 วินาที' }
        })
      })
    ).json();
    assert.equal(authedSettings.ok, true);

    const tcpPortNow = remoteManager.activeTcpPort || tcpPort;
    const tcpTesla = await sendTcpCommand(tcpPortNow, 'TESLA DEMO_START');
    assert.equal(tcpTesla.ok, true);
    let snap = await (await fetch(`${base}/api/state`)).json();
    assert.equal(snap.teslaStage.demoActive, true);
    assert.equal(snap.stations.find((s) => s.id === 'st-z1-race').settings.volumePct, 85);

    await sendTcpCommand(tcpPortNow, 'TESLA EMERGENCY_CUTOFF');
    snap = await (await fetch(`${base}/api/state`)).json();
    assert.equal(snap.teslaStage.demoActive, false);
    assert.equal(snap.zoneLighting.find((z) => z.zoneId === 'tesla').downlight.on, true);

    console.log(
      '✅ ALL ECS V4 TESTS PASSED (Clean Minimal UI, In-App Tesla Popup, Full Tabbed Remote Port & All Settings on Remote)'
    );
  } finally {
    engine.stopTelemetryLoop();
    await remoteManager.stopTcpServer();
    server.close();
  }
}

runSelfTest();
