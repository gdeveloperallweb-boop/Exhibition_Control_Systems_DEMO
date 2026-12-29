const HARDWARE_MODE = process.env.ECS_HARDWARE_MODE || 'simulation'; // 'simulation' | 'live'

/**
 * สั่งบอร์ด Arduino + Relay Module เปิด-ปิดไฟแสงสว่าง (Downlight / Tracklight)
 * แยกตามพื้นที่: โถงทางเข้า, เวทีสาธิตเทสลาคอยล์, Zone 1 ถึง Zone 4
 */
export async function sendArduinoLightingRelay(channelDesc, turnOn) {
  const boardIp = process.env.ECS_LIGHTING_ARDUINO_IP || '10.20.30.100';
  if (HARDWARE_MODE !== 'live') {
    return {
      ok: true,
      mode: 'simulation',
      detail: `[SIM Arduino Lighting ${boardIp}] ${channelDesc} -> ${turnOn ? 'ON' : 'OFF'}`
    };
  }
  try {
    const res = await fetch(`http://${boardIp}/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: channelDesc, state: turnOn ? 1 : 0 }),
      signal: AbortSignal.timeout(2000)
    });
    return { ok: res.ok, mode: 'live', detail: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, mode: 'live', detail: err.message };
  }
}

/**
 * สั่งบอร์ด Arduino + Contactor Relay ประจำตู้ควบคุมเวทีสาธิตเทสลาคอยล์
 */
export async function sendTeslaStageRelay(controllerIp, command, payload = {}) {
  const boardIp = controllerIp || process.env.ECS_TESLA_ARDUINO_IP || '10.20.30.125';
  if (HARDWARE_MODE !== 'live') {
    return {
      ok: true,
      mode: 'simulation',
      detail: `[SIM Tesla Stage ${boardIp}] ${command} ${JSON.stringify(payload)}`
    };
  }
  try {
    const res = await fetch(`http://${boardIp}/tesla-stage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command, payload }),
      signal: AbortSignal.timeout(2500)
    });
    return { ok: res.ok, mode: 'live', detail: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, mode: 'live', detail: err.message };
  }
}

/**
 * สั่งบอร์ด Arduino + Relay Module ประจำเครื่องคอมพิวเตอร์จัดแสดงแต่ละจุด
 * - pulse_on: ทริกรีเลย์สั้น 500ms เหมือนกดปุ่มเปิดหน้าเคส
 * - safe_shutdown: ส่งคำสั่งให้ Client Agent บน Windows ปิดเครื่องอย่างปลอดภัย
 * - force_hold_5s: ค้างรีเลย์ 5000ms เพื่อบังคับตัดดับเมื่อเครื่องค้างสนิท
 */
export async function sendArduinoPcRelay(arduinoIp, pcIp, action) {
  if (HARDWARE_MODE !== 'live') {
    return {
      ok: true,
      mode: 'simulation',
      detail: `[SIM Arduino ${arduinoIp} / PC ${pcIp}] action=${action}`
    };
  }
  try {
    if (action === 'safe_shutdown') {
      const res = await fetch(`http://${pcIp}:4399/agent/shutdown`, {
        method: 'POST',
        signal: AbortSignal.timeout(2200)
      });
      return { ok: res.ok, mode: 'live', detail: `Agent shutdown HTTP ${res.status}` };
    }
    const pulseMs = action === 'force_hold_5s' ? 5000 : 500;
    const res = await fetch(`http://${arduinoIp}/power-button`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pulseMs }),
      signal: AbortSignal.timeout(6500)
    });
    return { ok: res.ok, mode: 'live', detail: `Arduino relay pulse ${pulseMs}ms` };
  } catch (err) {
    return { ok: false, mode: 'live', detail: err.message };
  }
}

/**
 * ส่งคำสั่งควบคุมแอปจัดแสดงและการตั้งค่าทางไกลไปยัง Client Agent บนเครื่องเล่นแต่ละจุด
 */
export async function sendStationAgentCommand(pcIp, command, payload = {}) {
  if (HARDWARE_MODE !== 'live') {
    return {
      ok: true,
      mode: 'simulation',
      detail: `[SIM Agent ${pcIp}] ${command}`
    };
  }
  try {
    const res = await fetch(`http://${pcIp}:4399/agent/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command, payload }),
      signal: AbortSignal.timeout(2500)
    });
    return { ok: res.ok, mode: 'live', detail: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, mode: 'live', detail: err.message };
  }
}

/**
 * ส่งข้อความแจ้งเตือนออกภายนอก (Webhook / LINE Bridge / Telegram) เมื่อมีแอปค้างหรืออุปกรณ์หลุด
 */
export async function dispatchExternalAlert(alertObj, notifyConfig = {}) {
  const { webhookUrl, telegramBotToken, telegramChatId, enabled } = notifyConfig;
  const textMsg =
    `⚠️ [แจ้งเตือนระบบนิทรรศการเมืองไฟฟ้า]\n` +
    `พื้นที่: ${alertObj.zoneNameTh}\n` +
    `จุดจัดแสดง: ${alertObj.stationNameTh}\n` +
    `อาการ: ${alertObj.title}\n` +
    `ตำแหน่งตรวจสอบ: ${alertObj.serviceLocationTh || '-'}\n` +
    `เวลา: ${new Date(alertObj.createdAt).toLocaleString('th-TH')}`;

  const deliveries = [];
  if (enabled && telegramBotToken && telegramChatId) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${telegramBotToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: telegramChatId, text: textMsg })
      });
      deliveries.push({ channel: 'telegram', ok: res.ok });
    } catch (err) {
      deliveries.push({ channel: 'telegram', ok: false, error: err.message });
    }
  }
  if (enabled && webhookUrl) {
    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: textMsg, alert: alertObj })
      });
      deliveries.push({ channel: 'webhook', ok: res.ok });
    } catch (err) {
      deliveries.push({ channel: 'webhook', ok: false, error: err.message });
    }
  }
  return { textMsg, deliveries };
}
