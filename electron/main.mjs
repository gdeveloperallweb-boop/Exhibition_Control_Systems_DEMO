import {
  app,
  BrowserWindow,
  Menu,
  Tray,
  Notification,
  dialog,
  ipcMain,
  shell,
  nativeImage
} from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEcsServer } from '../server/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const FLOORPLANS_DIR = path.join(APP_ROOT, 'floorplans');
const ICON_ICO = path.join(APP_ROOT, 'assets', 'icon.ico');
const ICON_PNG = path.join(APP_ROOT, 'assets', 'icon.png');

const IS_SMOKE_TEST = process.env.ECS_SMOKE_TEST === '1';
const PREFERRED_PORT = process.env.PORT !== undefined ? Number(process.env.PORT) : 4300;

function resolveUnlockedUserDataDir() {
  if (IS_SMOKE_TEST) {
    const smokeDir = path.join(APP_ROOT, '.electron-userdata-smoke');
    fs.mkdirSync(smokeDir, { recursive: true });
    return smokeDir;
  }
  const primaryDir = path.join(APP_ROOT, '.electron-userdata');
  fs.mkdirSync(primaryDir, { recursive: true });
  const lockFile = path.join(primaryDir, 'lockfile');
  if (fs.existsSync(lockFile)) {
    try {
      const fd = fs.openSync(lockFile, 'r+');
      fs.closeSync(fd);
    } catch {
      const fallbackDir = path.join(APP_ROOT, `.electron-userdata-${process.pid}`);
      fs.mkdirSync(fallbackDir, { recursive: true });
      return fallbackDir;
    }
  }
  return primaryDir;
}

const LOCAL_USER_DATA = resolveUnlockedUserDataDir();
const IS_TEMP_PROFILE = path.basename(LOCAL_USER_DATA).startsWith(`.electron-userdata-${process.pid}`);
app.setPath('userData', LOCAL_USER_DATA);
app.setAppUserModelId('th.go.egat.electriccity.ecs');
// อนุญาตให้โปรแกรมควบคุมหลักเล่นเสียงแจ้งเตือนเหตุขัดข้องอัตโนมัติได้ทันทีโดยไม่ต้องรอกดคลิกหน้าจอ
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow = null;
let tray = null;
let isQuitting = false;
let ecsServer = null;
let ecsEngine = null;
let ecsRemoteManager = null;
let activePort = PREFERRED_PORT;

function getLanAddresses(port) {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) {
        urls.push(`http://${ni.address}:${port}`);
      }
    }
  }
  if (urls.length === 0) urls.push(`http://127.0.0.1:${port}`);
  return urls;
}

function getAppIcon() {
  if (process.platform === 'win32' && fs.existsSync(ICON_ICO)) {
    return nativeImage.createFromPath(ICON_ICO);
  }
  if (fs.existsSync(ICON_PNG)) {
    return nativeImage.createFromPath(ICON_PNG);
  }
  return undefined;
}

async function startEmbeddedServer() {
  const { server, engine, remoteManager } = createEcsServer();
  ecsServer = server;
  ecsEngine = engine;
  ecsRemoteManager = remoteManager;
  ecsEngine.startTelemetryLoop();

  activePort = await new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err.code === 'EADDRINUSE') {
        server.listen(0, '0.0.0.0', () => resolve(server.address().port));
      } else {
        reject(err);
      }
    };
    server.once('error', onError);
    server.listen(PREFERRED_PORT, '0.0.0.0', () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    });
  });

  ecsRemoteManager.setHttpPort(activePort);
  await ecsRemoteManager.start();

  ecsEngine.on('alert', (alertObj) => {
    if (IS_SMOKE_TEST) return;
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
      mainWindow.flashFrame(true);
    }
    if (Notification.isSupported()) {
      const notif = new Notification({
        title: `⚠️ ${alertObj.zoneNameTh} — ${alertObj.stationNameTh}`,
        body: alertObj.title,
        silent: true,
        icon: getAppIcon()
      });
      notif.on('click', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
          mainWindow.webContents.send('ecs:focus-node', { sourceCode: alertObj.stationId });
        }
      });
      notif.show();
    }
  });
}

function buildCsvReport(snap) {
  const escCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [];
  lines.push('=== รายงานสถานะระบบควบคุมนิทรรศการเมืองไฟฟ้า (ศว. เอกมัย อาคาร 2 ชั้น 3) ===');
  lines.push(`วันเวลาส่งออก,${escCsv(new Date().toLocaleString('th-TH'))}`);
  lines.push(`ไฟแสงสว่างเปิดอยู่,${snap.summary.lightsOnCount}/${snap.summary.lightsTotalCount} วงจร,คอมพิวเตอร์เปิดอยู่,${snap.summary.pcsOnCount}/${snap.summary.pcsTotalCount} เครื่อง`);
  lines.push(`เวทีสาธิตเทสลาคอยล์,${escCsv(snap.teslaStage?.demoActive ? 'กำลังสาธิต' : 'โหมดปกติ')},วงจรนิรภัย,${escCsv(snap.teslaStage?.interlocks?.allSafe ? 'พร้อม' : 'ตัดนิรภัย')}`);
  lines.push('');
  lines.push('=== 1. สถานะไฟแสงสว่าง ===');
  lines.push('พื้นที่ / Zone,Downlight,Tracklight');
  for (const zl of snap.zoneLighting) {
    lines.push([
      escCsv(zl.zoneNameTh),
      escCsv(zl.downlight.on ? 'เปิด' : 'ปิด'),
      escCsv(zl.tracklight.on ? 'เปิด' : 'ปิด')
    ].join(','));
  }
  lines.push('');
  lines.push('=== 2. สถานะคอมพิวเตอร์เครื่องเล่นและอุปกรณ์ต่อพ่วง ===');
  lines.push('ลำดับ,พื้นที่ / Zone,ชื่อจุดจัดแสดง,คอมพิวเตอร์,แอปจัดแสดง,สถานะแอป,ความพร้อม,อุปกรณ์ที่ไม่เชื่อมต่อ');
  for (const st of snap.stations) {
    const missing = st.peripherals.filter((p) => !p.connected).map((p) => p.nameTh).join(' / ') || 'ครบ';
    lines.push([
      st.order,
      escCsv(st.zoneNameTh),
      escCsv(st.nameTh),
      escCsv(st.pcState === 'on' ? 'เปิด' : 'ปิด'),
      escCsv(st.app.nameTh),
      escCsv(st.appStatus),
      escCsv(st.overallTextTh),
      escCsv(missing)
    ].join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

function registerIpcHandlers() {
  ipcMain.handle('ecs:get-app-info', () => ({
    appName: 'Exhibition Control Systems',
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron,
    nodeVersion: process.versions.node,
    chromeVersion: process.versions.chrome,
    platform: process.platform,
    port: activePort,
    lanUrls: getLanAddresses(activePort),
    remotePort: ecsRemoteManager?.getPublicStatus() || null,
    floorplansDir: FLOORPLANS_DIR
  }));

  ipcMain.handle('ecs:toggle-fullscreen', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return next;
  });

  ipcMain.handle('ecs:open-floorplans-folder', async () => {
    if (fs.existsSync(FLOORPLANS_DIR)) {
      await shell.openPath(FLOORPLANS_DIR);
      return { ok: true, path: FLOORPLANS_DIR };
    }
    return { ok: false, error: 'ไม่พบโฟลเดอร์ floorplans' };
  });

  ipcMain.handle('ecs:open-external-url', async (_ev, url) => {
    if (url && /^https?:\/\//i.test(String(url))) {
      await shell.openExternal(String(url));
      return { ok: true };
    }
    return { ok: false };
  });

  ipcMain.handle('ecs:save-svg', async (_ev, { svgContent, defaultName }) => {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'บันทึกไฟล์ผัง Top View (.SVG)',
      defaultPath: path.join(FLOORPLANS_DIR, defaultName || 'ผังสถานะนิทรรศการเมืองไฟฟ้า.svg'),
      filters: [{ name: 'SVG Vector Drawing', extensions: ['svg'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(res.filePath, svgContent, 'utf-8');
    return { ok: true, filePath: res.filePath };
  });

  ipcMain.handle('ecs:export-csv', async () => {
    const snap = ecsEngine.getSnapshot();
    const stamp = new Date().toISOString().slice(0, 10);
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'ส่งออกรายงานสถานะ (Excel CSV)',
      defaultPath: path.join(APP_ROOT, `รายงานสถานะนิทรรศการ_${stamp}.csv`),
      filters: [{ name: 'CSV Spreadsheet (UTF-8 Excel)', extensions: ['csv'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(res.filePath, buildCsvReport(snap), 'utf-8');
    return { ok: true, filePath: res.filePath };
  });

  ipcMain.on('ecs:renderer-ready', (_ev, stats) => {
    if (IS_SMOKE_TEST) {
      const tcpP = ecsRemoteManager?.activeTcpPort || 0;
      console.log(
        `✅ ELECTRON_SMOKE_TEST_OK: httpPort=${activePort} tcpRemotePort=${tcpP} svgNodes=${stats?.svgCount} stations=${stats?.stationsCount}`
      );
      isQuitting = true;
      setTimeout(() => app.exit(0), 250);
    }
  });
}

function buildNativeMenu() {
  const sendToast = (message, tone = 'ok') => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('ecs:desktop-toast', { message, tone });
    }
  };

  const template = [
    {
      label: 'ระบบหลัก',
      submenu: [
        {
          label: '▶ เปิดระบบหลัก (โถงทางเข้า + Zone 1–4)',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: async () => {
            await ecsEngine.startupExhibition();
            sendToast('เปิดระบบหลักเรียบร้อย', 'ok');
          }
        },
        {
          label: '⏹ ปิดระบบทั้งหมด',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: async () => {
            await ecsEngine.shutdownExhibition();
            sendToast('ปิดระบบทั้งหมดแล้ว', 'ok');
          }
        },
        { type: 'separator' },
        {
          label: '⚡ เปิด Popup เวทีเทสลาคอยล์',
          accelerator: 'CmdOrCtrl+Shift+T',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('ecs:focus-node', { sourceCode: 'st-tesla-stage' });
            }
          }
        },
        {
          label: '🛑 ตัดไฟฉุกเฉินเวทีเทสลาคอยล์',
          click: async () => {
            const out = await ecsEngine.controlTeslaStage('emergency_cutoff');
            sendToast(out.message, 'error');
          }
        },
        { type: 'separator' },
        {
          label: '📊 ส่งออกรายงาน (.CSV)',
          accelerator: 'CmdOrCtrl+E',
          click: async () => {
            if (!mainWindow) return;
            const snap = ecsEngine.getSnapshot();
            const stamp = new Date().toISOString().slice(0, 10);
            const res = await dialog.showSaveDialog(mainWindow, {
              title: 'ส่งออกรายงานสถานะนิทรรศการ (Excel CSV)',
              defaultPath: path.join(APP_ROOT, `รายงานสถานะนิทรรศการ_${stamp}.csv`),
              filters: [{ name: 'CSV Spreadsheet', extensions: ['csv'] }]
            });
            if (!res.canceled && res.filePath) {
              fs.writeFileSync(res.filePath, buildCsvReport(snap), 'utf-8');
              sendToast(`บันทึกรายงานแล้ว: ${path.basename(res.filePath)}`, 'ok');
            }
          }
        },
        {
          label: '📂 โฟลเดอร์ผังลายเส้น',
          click: () => shell.openPath(FLOORPLANS_DIR)
        },
        { type: 'separator' },
        {
          label: 'ออกจากโปรแกรม',
          accelerator: 'CmdOrCtrl+Q',
          click: () => {
            isQuitting = true;
            app.quit();
          }
        }
      ]
    },
    {
      label: 'ไฟแสงสว่าง',
      submenu: [
        {
          label: 'โหมดจัดแสดงปกติ',
          click: async () => {
            await ecsEngine.setAllZonesLighting('exhibition');
            sendToast('เปิดไฟโหมดจัดแสดงแล้ว', 'ok');
          }
        },
        {
          label: 'เปิดไฟครบทุกดวง',
          click: async () => {
            await ecsEngine.setAllZonesLighting('all_on');
            sendToast('เปิดไฟครบทุกดวงแล้ว', 'ok');
          }
        },
        {
          label: 'ปิดไฟทั้งหมด',
          click: async () => {
            await ecsEngine.setAllZonesLighting('all_off');
            sendToast('ปิดไฟทั้งหมดแล้ว', 'ok');
          }
        }
      ]
    },
    {
      label: 'มุมมอง',
      submenu: [
        { label: 'Fullscreen', role: 'togglefullscreen', accelerator: 'F11' },
        { label: 'Reload', role: 'reload', accelerator: 'CmdOrCtrl+R' },
        { type: 'separator' },
        { label: 'Zoom In', role: 'zoomIn' },
        { label: 'Zoom Out', role: 'zoomOut' },
        { label: 'Reset Zoom', role: 'resetZoom' },
        { type: 'separator' },
        { label: 'DevTools', role: 'toggleDevTools', accelerator: 'F12' }
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function setupSystemTray() {
  if (IS_SMOKE_TEST) return;
  const icon = getAppIcon();
  if (!icon) return;

  tray = new Tray(icon);
  tray.setToolTip('Exhibition Control Systems (ศว. เอกมัย)');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'เปิดหน้าจอควบคุม',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.focus();
        }
      }
    },
    { type: 'separator' },
    { label: '▶ เปิดระบบหลัก', click: () => ecsEngine?.startupExhibition() },
    { label: '⏹ ปิดระบบทั้งหมด', click: () => ecsEngine?.shutdownExhibition() },
    { type: 'separator' },
    {
      label: 'ออกจากโปรแกรม',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1520,
    height: 920,
    minWidth: 640,
    minHeight: 560,
    show: !IS_SMOKE_TEST,
    title: 'Exhibition Control Systems — ศว. เอกมัย อาคาร 2 ชั้น 3',
    backgroundColor: '#090e1a',
    icon: getAppIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.on('focus', () => {
    mainWindow.flashFrame(false);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`http://127.0.0.1:${activePort}`) || url.startsWith(`http://localhost:${activePort}`)) {
      return { action: 'allow' };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.once('ready-to-show', () => {
    if (!IS_SMOKE_TEST && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.setAlwaysOnTop(true);
      mainWindow.focus();
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setAlwaysOnTop(false);
        }
      }, 250);
    }
  });

  mainWindow.loadURL(`http://127.0.0.1:${activePort}/`);
}

app.whenReady().then(async () => {
  await startEmbeddedServer();
  registerIpcHandlers();
  buildNativeMenu();
  setupSystemTray();
  createMainWindow();
});

app.on('before-quit', () => {
  isQuitting = true;
  ecsEngine?.stopTelemetryLoop();
  ecsRemoteManager?.stopTcpServer();
  ecsServer?.close();
  if (IS_TEMP_PROFILE) {
    try { fs.rmSync(LOCAL_USER_DATA, { recursive: true, force: true }); } catch {}
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || isQuitting) {
    ecsEngine?.stopTelemetryLoop();
    ecsRemoteManager?.stopTcpServer();
    ecsServer?.close();
    app.quit();
  }
});
