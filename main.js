// main.js - SWG Ghosts Launcher
// 1920x1080 design, DPI/Zoom lock, sane sizing, F11 fullscreen toggle, window control IPC

const { app, BrowserWindow, ipcMain, dialog, shell, screen, safeStorage } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const dgram = require('dgram');
const { downloadFileFromUrl, HTTP_HEADERS } = require('./download');
const { ensureOptionsCfg, primaryDisplaySize } = require('./machine-state');
const { createUpdaterController, getInstallerPath } = require('./updater');
const { startRelaunchWatcher } = require('./relaunch');
const { createLoginSession } = require('./login');
const { GAME_VERSION_VALUES } = require('./channels');

// ---- DPI / scaling hard-fix + instant scrolling (must be set BEFORE app ready) ----
app.commandLine.appendSwitch('high-dpi-support', '1');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
// Deliberate: wheel scrolls jump straight to the new offset instead of running
// Chromium's animation, which is what made short scroll ranges feel sluggish.
app.commandLine.appendSwitch('disable-smooth-scrolling');

// One launcher window only. After an update the installer may start the app while
// our relaunch watchdog starts it too; the loser hands focus over and exits.
const singleInstanceLock = app.requestSingleInstanceLock();

if (!singleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
}

let mainWindow;

// Keep ONE source of truth for your patch base
const PRECU_BASE_URL = 'https://swg-ghosts.online/tre/';
// CU (ProjectSWG/Holocore) ships its own client tree, not the Pre-CU client.
const CU_BASE_URL = 'https://swg-ghosts.online/tre/cu/';
// SD channel ('eif' is the historical settings id): the Stardust client, with
// its own tree under /tre/stardust/, install folder and executable set.
const SD_BASE_URL = 'https://swg-ghosts.online/tre/stardust/';
const PRECU_TESTCENTER_LOGIN_IP = '212.28.185.14';
const GHOSTS_LIVE_LOGIN_HOST = 'login.swg-ghosts.online';
const GHOSTS_LOGIN_PORT = 44453;
// CU (ProjectSWG/Holocore): its login server runs on the game box and checks
// the CU client build string, so this channel signs in with its own version.
const HOLOCORE_LOGIN_HOST = '169.58.32.19';
const HOLOCORE_LOGIN_PORT = 44463;
// CU is started by the ProjectSWG launcher, not by SwgClient_r.exe directly:
// the launcher signs in to Holocore and runs the client through its
// UDP-to-TCP forwarder. A directly started client skips both and fails with
// "You were unable to connect to the Login Server".
const PROJECTSWG_LAUNCHER_EXE = 'ProjectSWG.exe';
const PROJECTSWG_APP_DIRECTORY = 'ProjectSWG';
const PROJECTSWG_LOGIN_URL = `ws://${HOLOCORE_LOGIN_HOST}:${HOLOCORE_LOGIN_PORT}/game`;
const PROJECTSWG_UPDATE_SERVER = 'projectswg_cu';
// One-time installer bootstrap: only used when ProjectSWG.exe is not already
// installed and this installer has never been downloaded before.
const PROJECTSWG_INSTALLER_NAME = 'ProjectSWG-2.1.2.exe';
const PROJECTSWG_INSTALLER_URL = 'https://swg-ghosts.online/launcher/ProjectSWG-2.1.2.exe';
// The channels the launcher offers, and the only ones the saved login applies
// to: the Pre-CU client and its Test Center both accept a session token.
const ACCOUNT_VERSIONS = new Set(GAME_VERSION_VALUES);
// Install folders can also be saved for the dormant SD profile. Any other
// version (a stale channel call, for example) is rejected rather than aliased
// to the Pre-CU folder.
const INSTALL_DIR_VERSIONS = new Set(['precu', 'precu-testcenter', 'eif', 'stardust', 'cu']);
const LOGIN_ENDPOINTS = {
  precu: { host: GHOSTS_LIVE_LOGIN_HOST, port: GHOSTS_LOGIN_PORT },
  'precu-testcenter': { host: PRECU_TESTCENTER_LOGIN_IP, port: GHOSTS_LOGIN_PORT }
};
const LOGIN_TIMEOUT_MS = 10000;
const LOGIN_ACCOUNT_VERSION = 1;
const SWGEmu_EXE_FILENAME = 'SWGEmu.exe';
const SWGEmu_EXE_ALT_FILENAMES = ['SWGEmu.exe', 'SWGEmu.exe.patched', 'swgemu.exe'];
const SWGEmu_EXE_SERVER_SRC = 'SWGEmu.exe.patched';

function toggleFullscreen(win) {
  if (!win || win.isDestroyed()) return;
  win.setFullScreen(!win.isFullScreen());
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1920,
    height: 1080,
    useContentSize: true,

    frame: false,
    transparent: true,

    // Allow resize for smaller screens; enforce minimum so it never becomes portrait-tiny
    resizable: true,
    minimizable: true,
    maximizable: true,
    fullscreenable: true,

    backgroundColor: '#00000000',
    hasShadow: false,

    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      enableRemoteModule: false
    },

    show: false
  });

  mainWindow.setMinimumSize(1280, 720);
  mainWindow.loadFile('index.html');

  // ---- Hard lock zoom to 100% ----
  mainWindow.webContents.on('did-finish-load', async () => {
    try {
      await mainWindow.webContents.setZoomFactor(1);
      await mainWindow.webContents.setVisualZoomLevelLimits(1, 1);
    } catch (_) {}
  });

  // ---- Hotkeys (F11) + block Ctrl zoom ----
  mainWindow.webContents.on('before-input-event', (event, input) => {
    // F11 fullscreen toggle (borderless fullscreen since frame:false)
    if (input.type === 'keyDown' && input.key === 'F11') {
      event.preventDefault();
      toggleFullscreen(mainWindow);
      return;
    }

    // Block Ctrl zoom
    if (input.control && (input.key === '+' || input.key === '-' || input.key === '=' || input.key === '0')) {
      event.preventDefault();
      return;
    }
  });

  // Force a sane starting size every time (fit on smaller displays)
  mainWindow.once('ready-to-show', () => {
    try {
      const display = screen.getPrimaryDisplay();
      const work = display.workAreaSize;

      const target =
        (work.width >= 1920 && work.height >= 1080)
          ? { w: 1920, h: 1080 }
          : { w: 1280, h: 720 };

      mainWindow.setContentSize(target.w, target.h);
      mainWindow.center();
      mainWindow.show();

      // Extra guard against weird WM restores
      const [cw, ch] = mainWindow.getContentSize();
      if (cw < 1000 || ch < 600) {
        mainWindow.setContentSize(1280, 720);
        mainWindow.center();
      }
    } catch (_) {
      mainWindow.show();
    }
  });

  // Optional: log fullscreen changes
  mainWindow.on('enter-full-screen', () => console.log('Entered fullscreen'));
  mainWindow.on('leave-full-screen', () => console.log('Left fullscreen'));
}

// ------------------------------
// Window Controls via IPC
// ------------------------------
ipcMain.handle('window:minimize', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
});

ipcMain.handle('window:maximizeToggle', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});

ipcMain.handle('window:close', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
});

ipcMain.handle('window:toggleFullscreen', () => {
  toggleFullscreen(mainWindow);
});

ipcMain.handle('window:isMaximized', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  return mainWindow.isMaximized();
});

ipcMain.handle('window:isFullscreen', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  return mainWindow.isFullScreen();
});

function fetchJsonManifest(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    const req = client.get(url, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        fetchJsonManifest(new URL(response.headers.location, url).toString()).then(resolve).catch(reject);
        return;
      }
      if (response.statusCode !== 200) {
        reject(new Error(`Server returned status code ${response.statusCode}`));
        return;
      }
      let data = '';
      response.on('data', (chunk) => (data += chunk));
      response.on('end', () => parseRequiredFiles(data, resolve, reject));
    });
    req.on('error', (error) => reject(new Error('Failed to fetch files list: ' + error.message)));
    req.setTimeout(15000, () => {
      req.destroy();
      reject(new Error('Request timeout after 15 seconds'));
    });
  });
}

// ------------------------------
// Load required files from server
// ------------------------------
ipcMain.handle('load-required-files', async (event, version = 'precu') => {
  return new Promise((resolve, reject) => {
    const baseUrl = version === 'cu'
      ? CU_BASE_URL
      : (version === 'eif' || version === 'stardust') ? SD_BASE_URL : PRECU_BASE_URL;
    const url = baseUrl + 'required-files.json';
    console.log(`Loading ${version.toUpperCase()} files from: ${url}`);

    // HTTP_HEADERS keeps the CDN from rewriting responses (see download.js); the
    // manifest has to arrive byte-for-byte for the md5s in it to mean anything.
    const client = url.startsWith('https://') ? https : http;
    const req = client.get(url, { headers: HTTP_HEADERS }, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        const redirectUrl = new URL(response.headers.location, url).toString();
        response.resume();
        const redirectClient = redirectUrl.startsWith('https://') ? https : http;
        redirectClient.get(redirectUrl, { headers: HTTP_HEADERS }, (redirectResponse) => {
          if (redirectResponse.statusCode !== 200) {
            reject(new Error(`Server returned status code ${redirectResponse.statusCode}`));
            return;
          }
          let data = '';
          redirectResponse.on('data', (chunk) => (data += chunk));
          redirectResponse.on('end', () => parseRequiredFiles(data, resolve, reject));
        }).on('error', reject);
        return;
      }

      if (response.statusCode !== 200) {
        reject(new Error(`Server returned status code ${response.statusCode}`));
        return;
      }

      let data = '';
      response.on('data', (chunk) => (data += chunk));
      response.on('end', () => parseRequiredFiles(data, resolve, reject));
    });

    req.on('error', (error) => reject(new Error('Failed to fetch files list: ' + error.message)));
    req.setTimeout(15000, () => {
      req.destroy();
      reject(new Error('Request timeout after 15 seconds'));
    });
  });
});
function parseRequiredFiles(data, resolve, reject) {
  try {
    const jsonData = JSON.parse(data);
    if (!Array.isArray(jsonData)) throw new Error('File list is not an array');

    const validData = jsonData.filter((item) =>
      item &&
      item.name &&
      typeof item.name === 'string' &&
      item.name.trim() !== '' &&
      item.md5
    ).map(item => ({
      ...item,
      size: Number.isFinite(Number(item.size)) ? Number(item.size) : 0
    }));

    console.log(`Loaded ${validData.length} valid files from server`);
    resolve(validData);
  } catch (error) {
    console.error('JSON parse error:', error);
    reject(new Error('Failed to parse JSON: ' + error.message));
  }
}

// --------------
// Check MD5
// --------------
ipcMain.handle('check-md5', async (event, filePath) => {
  return new Promise((resolve, reject) => {
    if (!filePath || typeof filePath !== 'string') {
      reject(new Error('Invalid file path'));
      return;
    }

    if (!fs.existsSync(filePath)) {
      reject(new Error('File does not exist: ' + filePath));
      return;
    }

    const hash = crypto.createHash('md5');
    const stream = fs.createReadStream(filePath);

    stream.on('data', (data) => hash.update(data));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
});

// ------------------------------
// Verified-file cache + batched verification
// ------------------------------
// A scan used to hash every manifest file one at a time over IPC, which re-read
// the entire client (several GB) on every launch. Two changes remove that cost:
//   * a persisted (path, size, mtime) -> md5 cache, so a file that has not
//     changed since it was last verified against the same expected hash is
//     accepted without being read at all;
//   * batched verification with bounded concurrency, so the files that do need
//     hashing are read several at a time instead of strictly one after another.
const VERIFY_CACHE_VERSION = 1;
let verifyCache = null;
let verifyCacheDirty = false;
let verifyCacheTimer = null;

const getVerifyCachePath = () => path.join(app.getPath('userData'), 'verified-files.json');

function loadVerifyCache() {
  if (verifyCache) return verifyCache;
  verifyCache = Object.create(null);
  try {
    const p = getVerifyCachePath();
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && parsed.version === VERIFY_CACHE_VERSION && parsed.entries) {
        verifyCache = Object.assign(Object.create(null), parsed.entries);
      }
    }
  } catch (_) {
    verifyCache = Object.create(null);
  }
  return verifyCache;
}

function saveVerifyCacheNow() {
  if (!verifyCacheDirty || !verifyCache) return;
  try {
    fs.writeFileSync(
      getVerifyCachePath(),
      JSON.stringify({ version: VERIFY_CACHE_VERSION, entries: verifyCache })
    );
    verifyCacheDirty = false;
  } catch (_) {}
}

function scheduleVerifyCacheSave() {
  verifyCacheDirty = true;
  if (verifyCacheTimer) return;
  verifyCacheTimer = setTimeout(() => {
    verifyCacheTimer = null;
    saveVerifyCacheNow();
  }, 2000);
  try { verifyCacheTimer.unref(); } catch (_) {}
}

function clearVerifyCache() {
  verifyCache = Object.create(null);
  verifyCacheDirty = true;
  saveVerifyCacheNow();
}

function md5OfFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (d) => hash.update(d));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

// status: 'ok' | 'changed' | 'missing' | 'error'
async function verifyOne({ filePath, expectedMd5, size, useCache = true }) {
  if (!filePath || typeof filePath !== 'string') {
    return { filePath, status: 'error', md5: null };
  }

  let st;
  try {
    st = fs.statSync(filePath);
  } catch (_) {
    return { filePath, status: 'missing', md5: null };
  }
  if (!st.isFile()) return { filePath, status: 'missing', md5: null };

  const expected = String(expectedMd5 || '').toLowerCase();

  // A size mismatch cannot possibly match — never spend a hash on it.
  if (size && Number(size) > 0 && st.size !== Number(size)) {
    return { filePath, status: 'changed', md5: null, reason: 'size' };
  }

  const cache = loadVerifyCache();
  const key = filePath.toLowerCase();
  const stamp = `${st.size}:${Math.round(st.mtimeMs)}`;
  const cached = cache[key];

  if (useCache && cached && cached.stamp === stamp && cached.expected === expected && cached.md5) {
    return { filePath, status: 'ok', md5: cached.md5, cached: true };
  }

  let md5;
  try {
    md5 = await md5OfFile(filePath);
  } catch (_) {
    return { filePath, status: 'error', md5: null };
  }

  const ok = md5 === expected;
  if (ok) {
    cache[key] = { stamp, expected, md5 };
  } else {
    delete cache[key];
  }
  scheduleVerifyCacheSave();

  return { filePath, status: ok ? 'ok' : 'changed', md5 };
}

ipcMain.handle('verify-files', async (event, { entries, useCache = true, concurrency = 8 } = {}) => {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return [];

  const results = new Array(list.length);
  let next = 0;
  const workers = Math.max(1, Math.min(Number(concurrency) || 8, 16, list.length));

  async function run() {
    for (;;) {
      const index = next++;
      if (index >= list.length) return;
      try {
        results[index] = await verifyOne({ ...list[index], useCache });
      } catch (error) {
        results[index] = {
          filePath: list[index] && list[index].filePath,
          status: 'error',
          md5: null,
          error: String((error && error.message) || error)
        };
      }
    }
  }

  await Promise.all(Array.from({ length: workers }, run));
  saveVerifyCacheNow();
  return results;
});

ipcMain.handle('clear-verify-cache', () => {
  clearVerifyCache();
  return { success: true };
});

// ------------------------------
// Download file with progress
// ------------------------------
ipcMain.handle('download-file', async (event, { url, destination, expectedMd5, size, segments }) => {
  // The request/verify/replace path is in download.js so it can be exercised
  // headlessly against the live file host (scripts/download-selftest.js).
  return downloadFileFromUrl({
    url,
    destination,
    expectedMd5,
    size,
    segments,
    onProgress: (progress) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('file-progress', progress);
      }
    },
    log: (message) => console.log(message)
  });
});

// ------------------------------
// Directory selection
// ------------------------------
ipcMain.handle('select-directory', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
    title: 'Select SWG Installation Directory'
  });

  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0];
  }
  return null;
});

// ------------------------------
// File selection
// ------------------------------
ipcMain.handle('select-file', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    title: 'Select SWGEmu.exe',
    filters: [
      { name: 'Executable Files', extensions: ['exe'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });

  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0];
  }
  return null;
});

// ------------------------------
// Wine prefix / runner selection
// ------------------------------
// The game client is 32-bit, so the common case is a win32 prefix. These dialogs
// are separate from select-directory so the picker title says what is being
// chosen instead of reusing the install-folder wording.
ipcMain.handle('select-wine-prefix', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory', 'createDirectory'],
    title: 'Select Wine prefix folder'
  });

  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0];
  }
  return null;
});

ipcMain.handle('select-wine-runner', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    title: 'Select a Wine or Proton runner',
    filters: [
      { name: 'Runner', extensions: ['*'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });

  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0];
  }
  return null;
});

ipcMain.handle('list-wine-runners', () => ({
  platform: process.platform,
  runners: listWineRunners()
}));

// ------------------------------
function appendLauncherDiagnostic(message) {
  try {
    const logDir = path.join(app.getPath('userData'), 'logs');
    if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(
      path.join(logDir, 'launch-diagnostic.log'),
      `[${new Date().toISOString()}] ${message}\n`,
      'utf8'
    );
  } catch (_) {}
}

// ------------------------------
// Server login configuration
// ------------------------------
// Only the PRE-CU Test Center profile needs its login server retargeted.
function configureServerLogin(dir, loginIp = PRECU_TESTCENTER_LOGIN_IP, loginPort = GHOSTS_LOGIN_PORT, label = 'PRE-CU Test Center') {
  try {

    if (!dir || typeof dir !== 'string') {
      return { success: false, error: `No ${label} installation directory selected.` };
    }

    const rootDir = path.resolve(dir);
    if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
      return { success: false, error: `${label} installation directory does not exist: ${rootDir}` };
    }

    const candidates = [
      path.join(rootDir, 'swgemu_login.cfg'),
      path.join(rootDir, 'login.cfg'),
      path.join(rootDir, 'game', 'swgemu_login.cfg'),
      path.join(rootDir, 'game', 'login.cfg')
    ];

    let loginPath = candidates.find(p => fs.existsSync(p) && fs.statSync(p).isFile());
    if (!loginPath) {
      return {
        success: false,
        changed: false,
        error: `Could not find swgemu_login.cfg or login.cfg in the ${label} installation.`
      };
    }

    let content = fs.readFileSync(loginPath, 'utf8');
    const before = content;
    const addressPattern = /(^[ \t]*loginServerAddress0[ \t]*=[ \t]*)([^\r\n;#]+)/mi;

    const appendLine = (line) => {
      if (!content.endsWith('\n')) content += '\r\n';
      content += `${line}\r\n`;
    };

    if (addressPattern.test(content)) {
      content = content.replace(addressPattern, `$1${loginIp}`);
    } else {
      appendLine(`loginServerAddress0=${loginIp}`);
    }

    // The CU client defaults to the Pre-CU login port, so the port has to be
    // retargeted alongside the address.
    const portPattern = /(^[ \t]*loginServerPort0[ \t]*=[ \t]*)([^\r\n;#]+)/mi;
    if (portPattern.test(content)) {
      content = content.replace(portPattern, `$1${loginPort}`);
    } else if (addressPattern.test(content)) {
      content = content.replace(addressPattern, (match) => `${match}\r\n\tloginServerPort0=${loginPort}`);
    } else {
      appendLine(`loginServerPort0=${loginPort}`);
    }

    if (content !== before) {
      const temp = loginPath + `.ghosts-login-${process.pid}-${Date.now()}.tmp`;
      fs.writeFileSync(temp, content, 'utf8');
      try {
        fs.renameSync(temp, loginPath);
      } catch (error) {
        try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch (_) {}
        return { success: false, changed: false, error: `Could not replace login configuration: ${error.message}` };
      }
    }

    return { success: true, changed: content !== before, path: loginPath, loginIp };

  } catch (error) {
    return { success: false, error: error.message };
  }
}

// Write the saved username into the client's own login config. The command
// line also carries loginClientID, but the login screen reads this file and an
// empty value makes it submit an empty username, which the server reports as
// automatic registration being disabled.
function configureClientLoginName(dir, label, username) {
  try {
    const safeName = String(username || '').replace(/[\r\n]/g, '').trim().slice(0, 32);
    if (!dir || typeof dir !== 'string' || !safeName) {
      return { success: false, changed: false };
    }

    const rootDir = path.resolve(dir);
    const candidates = [
      path.join(rootDir, 'swgemu_login.cfg'),
      path.join(rootDir, 'login.cfg'),
      path.join(rootDir, 'game', 'swgemu_login.cfg'),
      path.join(rootDir, 'game', 'login.cfg')
    ];
    const loginPath = candidates.find(p => fs.existsSync(p) && fs.statSync(p).isFile());
    if (!loginPath) {
      return { success: false, changed: false };
    }

    const before = fs.readFileSync(loginPath, 'utf8');
    let content = before;
    const keyPattern = /(^[ \t]*loginClientID[ \t]*=[ \t]*)([^\r\n;#]*)/mi;
    if (keyPattern.test(content)) {
      content = content.replace(keyPattern, (match, prefix) => `${prefix}${safeName}`);
    } else {
      const sectionPattern = /(^[ \t]*\[ClientGame\][ \t]*\r?\n)/mi;
      if (sectionPattern.test(content)) {
        content = content.replace(sectionPattern, (match) => `${match}loginClientID=${safeName}\r\n`);
      } else {
        if (!content.endsWith('\n')) content += '\r\n';
        content += `[ClientGame]\r\nloginClientID=${safeName}\r\n`;
      }
    }

    if (content !== before) {
      const temp = loginPath + `.ghosts-login-name-${process.pid}-${Date.now()}.tmp`;
      fs.writeFileSync(temp, content, 'utf8');
      try {
        fs.renameSync(temp, loginPath);
      } catch (error) {
        try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch (_) {}
        return { success: false, changed: false, error: `Could not write ${label} login name: ${error.message}` };
      }
    }

    return { success: true, changed: content !== before, path: loginPath };
  } catch (error) {
    return { success: false, changed: false, error: error.message };
  }
}

ipcMain.handle('configure-server-login', async (event, { version = 'precu', dir } = {}) => {
  // CU is started by the ProjectSWG launcher, which owns its login server
  // settings; the CU client's login.cfg is not rewritten anymore.
  if (version === 'cu') return { success: true, changed: false };
  if (version !== 'precu-testcenter') return { success: true, changed: false };
  return configureServerLogin(dir);
});

// ------------------------------
// Saved Ghosts login
// ------------------------------

function getLoginEndpoint(version) {
  return LOGIN_ENDPOINTS[version] || LOGIN_ENDPOINTS.precu;
}

function getAccountPath() {
  return path.join(app.getPath('userData'), 'account.json');
}

function readAccountFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(getAccountPath(), 'utf8'));
    if (!parsed || parsed.version !== LOGIN_ACCOUNT_VERSION ||
        typeof parsed.username !== 'string' || typeof parsed.protectedPassword !== 'string') {
      return null;
    }
    return parsed;
  } catch (_) {
    return null;
  }
}

function describeLoginError(error) {
  const message = String((error && error.message) || error || '');
  if (message.startsWith('LOGIN_REJECTED:')) {
    const detail = message.split(':').slice(2).join(':').trim();
    if (detail) return detail.length > 240 ? `${detail.slice(0, 237)}...` : detail;
    return 'The username or password was rejected.';
  }
  if (message === 'LOGIN_SERVER_TIMEOUT' || message === 'LOGIN_SERVER_UNAVAILABLE' ||
      message === 'LOGIN_HANDSHAKE_INVALID' || message === 'LOGIN_RESPONSE_MALFORMED') {
    return 'Could not reach the Ghosts login server. Check your connection and try again.';
  }
  if (message === 'LOGIN_SECURE_STORAGE_UNAVAILABLE') {
    return 'System credential protection is unavailable, so the login cannot be saved.';
  }
  return 'Sign-in failed. Please try again.';
}

function loginInputError(error) {
  const message = String((error && error.message) || error || '');
  return /^[A-Z][A-Z0-9_]*/.test(message) ? describeLoginError(error) : message;
}

function validateLoginInput(username, password) {
  const user = String(username == null ? '' : username).trim();
  const pass = String(password == null ? '' : password);
  if (!user || user.length > 64 || /[\r\n\0"]/.test(user)) {
    throw new Error('Enter a valid username.');
  }
  if (!pass || pass.length > 128 || /[\r\n\0"]/.test(pass)) {
    throw new Error('Enter a valid password.');
  }
  return { username: user, password: pass };
}

function getUnlockedAccount() {
  const saved = readAccountFile();
  if (!saved) return null;
  if (!safeStorage.isEncryptionAvailable()) {
    return {
      username: saved.username,
      password: '',
      error: 'Saved login cannot be unlocked because system credential protection is unavailable. Sign in again.'
    };
  }
  try {
    return {
      username: saved.username,
      password: safeStorage.decryptString(Buffer.from(saved.protectedPassword, 'base64'))
    };
  } catch (_) {
    return {
      username: saved.username,
      password: '',
      error: 'Your saved login could not be unlocked. Sign in again.'
    };
  }
}

function selectedStorageBackend() {
  try {
    if (typeof safeStorage.getSelectedStorageBackend === 'function') return safeStorage.getSelectedStorageBackend();
  } catch (_) {}
  return null;
}

// Electron uses the OS credential store: DPAPI on Windows, Keychain on macOS,
// libsecret/kwallet on Linux. A Linux machine with no keyring falls back to a
// hard-coded key, which is obfuscation rather than protection - say so instead
// of implying the saved password is guarded the way it is on the other systems.
function credentialProtectionNote(platform = process.platform, backend = selectedStorageBackend()) {
  if (platform !== 'linux' || backend !== 'basic_text') return null;
  return 'No system keyring was found, so the saved login is only lightly protected on this machine.';
}

function accountSnapshot() {
  const account = getUnlockedAccount();
  if (!account) return { signedIn: false };
  if (account.error) return { signedIn: false, username: account.username, error: account.error };
  const protectionNote = credentialProtectionNote();
  return protectionNote
    ? { signedIn: true, username: account.username, protectionNote }
    : { signedIn: true, username: account.username };
}

function loadAccountPassword() {
  return getUnlockedAccount();
}

function writeAccountFile(username, password) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('LOGIN_SECURE_STORAGE_UNAVAILABLE');
  const document = {
    version: LOGIN_ACCOUNT_VERSION,
    username,
    protectedPassword: safeStorage.encryptString(password).toString('base64'),
    savedAt: new Date().toISOString()
  };
  const file = getAccountPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(document, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch (_) {}
  }
}

function removeAccountFile() {
  try { fs.rmSync(getAccountPath(), { force: true }); } catch (_) {}
}

function buildLoginArguments(endpoint, username, sessionId) {
  const args = [
    '--',
    '-s', 'ClientGame',
    `loginServerAddress0=${endpoint.host}`,
    `loginServerPort0=${endpoint.port}`,
    `loginClientID=${username}`
  ];
  if (sessionId) {
    if (!/^[\x21-\x7e]+$/.test(sessionId)) throw new Error('LOGIN_TOKEN_MALFORMED');
    // The client's login screen reads its saved password from
    // ClientGame.loginClientPassword, while the working session handoff
    // uses sessionId. Send both under ClientGame so the prefill and the
    // session login always agree.
    args.push(`sessionId=${sessionId}`);
    args.push(`loginClientPassword=${sessionId}`);
  }
  args.push('-s', 'Station', 'subscriptionFeatures=1', 'gameFeatures=65535');
  args.push('-s', 'SwgClient', 'allowMultipleInstances=true');
  return args;
}

async function createLoginSessionForVersion(version, username, password) {
  const endpoint = getLoginEndpoint(version);
  const session = await createLoginSession(`${endpoint.host}:${endpoint.port}`, username, password, LOGIN_TIMEOUT_MS, endpoint.clientVersion);
  return { session, endpoint };
}

async function buildLaunchLogin(version) {
  if (!ACCOUNT_VERSIONS.has(version)) return { args: [], autoLogin: false, warning: null };

  // CU launches the ProjectSWG launcher instead of the client: no session can
  // be passed on the client's command line, and the launcher reads the saved
  // login from its own settings (configureProjectSwgSettings).
  if (version === 'cu') return { args: [], autoLogin: false, warning: null };

  const account = loadAccountPassword();
  if (!account) return { args: [], autoLogin: false, warning: null };
  if (account.error) return { args: [], autoLogin: false, warning: account.error };

  try {
    const { session, endpoint } = await createLoginSessionForVersion(version, account.username, account.password);
    account.password = '';
    return {
      args: buildLoginArguments(endpoint, account.username, session.sessionId),
      autoLogin: true,
      warning: null
    };
  } catch (error) {
    account.password = '';
    const endpoint = getLoginEndpoint(version);
    return {
      args: buildLoginArguments(endpoint, account.username, null),
      autoLogin: false,
      warning: `Auto-login failed: ${describeLoginError(error)} The game will ask you to sign in.`
    };
  }
}

// ------------------------------
// CU: the ProjectSWG launcher
// ------------------------------
// Holocore's login server and the CU client both expect the ProjectSWG
// launcher: it signs in with the saved Ghosts login and then starts
// SwgClient_r.exe through its forwarder. Starting the client on its own skips
// that forwarder, which the client reports as "Failed to Log In".
function readSettingsFile() {
  const settingsPath = getSettingsPath();
  if (!fs.existsSync(settingsPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(settingsPath, 'utf8')) || {};
  } catch (_) {
    return {};
  }
}

// Resolve the prefix and user profile paths that a Windows program sees when it
// runs under Wine. CU's ProjectSWG launcher keeps its settings in the Windows
// %APPDATA% folder, which on Linux lives inside the prefix rather than in
// ~/.config.
function protonDataDirectory(compat) {
  let dataPath = compat && compat.prefix
    ? path.resolve(expandHomePath(compat.prefix))
    : path.join(app.getPath('userData'), 'proton-prefix');
  // Proton expects the compat-data folder and creates pfx/ inside it.
  if (path.basename(dataPath).toLowerCase() === 'pfx') dataPath = path.dirname(dataPath);
  return dataPath;
}

function effectiveWinePrefix(compat = compatibilitySettings()) {
  const runner = resolveWineRunner(compat.runner);
  if (runner.error) return null;
  if (runner.kind === 'proton') {
    return path.join(protonDataDirectory(compat), 'pfx');
  }
  return compat.prefix
    ? path.resolve(expandHomePath(compat.prefix))
    : path.join(os.homedir(), '.wine');
}

// The first real user profile in a prefix. Proton uses "steamuser"; a normal
// Wine prefix uses the Linux account name. Prefer a profile that already has an
// AppData/Roaming folder so a half-created prefix is not picked by accident.
function wineUserDirectory(prefix) {
  const usersRoot = path.join(prefix, 'drive_c', 'users');
  const found = [];
  try {
    for (const entry of fs.readdirSync(usersRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.toLowerCase() !== 'public') found.push(entry.name);
    }
  } catch (_) {}

  let accountName = '';
  try { accountName = os.userInfo().username; } catch (_) {}

  const ordered = [...new Set([
    process.env.USER,
    accountName,
    'steamuser',
    ...found
  ].filter(Boolean))];

  for (const name of ordered) {
    const profile = path.join(usersRoot, name);
    if (fs.existsSync(path.join(profile, 'AppData', 'Roaming'))) return profile;
  }
  return path.join(usersRoot, found[0] || process.env.USER || 'user');
}

// If a Windows program lives inside a Wine prefix, its %APPDATA% belongs to
// that prefix. Deriving it from the executable is more reliable than assuming
// the currently selected default prefix.
function winePrefixForHostPath(hostPath) {
  let dir = path.dirname(path.resolve(hostPath));
  for (let depth = 0; depth < 12; depth++) {
    if (path.basename(dir).toLowerCase() === 'drive_c') return path.dirname(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// ProjectSWG stores Windows paths in its settings. Wine exposes the Linux
// filesystem as Z: and the prefix as C:.
function toWineWindowsPath(hostPath, prefix) {
  const resolved = path.resolve(hostPath);
  const driveC = path.join(prefix, 'drive_c');
  if (resolved === driveC || resolved.startsWith(driveC + path.sep)) {
    return 'C:' + resolved.slice(driveC.length).replace(/\//g, '\\');
  }
  return 'Z:' + resolved.replace(/\//g, '\\');
}

// The reverse: a saved C:\... path from ProjectSWG's own settings has to become
// a host path before it can be checked or started.
function wineWindowsPathToHost(windowsPath, prefix) {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(String(windowsPath || ''));
  if (!match || !prefix) return null;

  const drive = match[1].toLowerCase();
  const rest = match[2].replace(/\\/g, '/');
  if (drive === 'c') return path.join(prefix, 'drive_c', rest);

  try {
    const dosDevice = path.join(prefix, 'dosdevices', `${drive}:`);
    const target = fs.readlinkSync(dosDevice);
    return path.resolve(path.dirname(dosDevice), target, rest);
  } catch (_) {
    return null;
  }
}

function projectSwgLauncherPath() {
  const saved = readSettingsFile().projectSwgLauncherPath;
  if (saved && typeof saved === 'string') {
    if (fs.existsSync(saved)) return saved;
    if (process.platform !== 'win32') {
      const translated = wineWindowsPathToHost(saved, effectiveWinePrefix());
      if (translated && fs.existsSync(translated)) return translated;
    }
  }

  const candidates = [];
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    candidates.push(path.join(localAppData, PROJECTSWG_APP_DIRECTORY, PROJECTSWG_LAUNCHER_EXE));
    candidates.push(path.join(localAppData, 'Programs', PROJECTSWG_APP_DIRECTORY, PROJECTSWG_LAUNCHER_EXE));
  }
  if (process.env.ProgramFiles) {
    candidates.push(path.join(process.env.ProgramFiles, PROJECTSWG_APP_DIRECTORY, PROJECTSWG_LAUNCHER_EXE));
  }
  if (process.env['ProgramFiles(x86)']) {
    candidates.push(path.join(process.env['ProgramFiles(x86)'], PROJECTSWG_APP_DIRECTORY, PROJECTSWG_LAUNCHER_EXE));
  }

  // On Linux/macOS the launcher is installed into the Wine prefix, not into a
  // Windows environment variable, so look where the installer puts it.
  if (process.platform !== 'win32') {
    const prefix = effectiveWinePrefix();
    if (prefix) {
      const profile = wineUserDirectory(prefix);
      candidates.push(
        path.join(profile, 'AppData', 'Local', PROJECTSWG_APP_DIRECTORY, PROJECTSWG_LAUNCHER_EXE),
        path.join(profile, 'AppData', 'Local', 'Programs', PROJECTSWG_APP_DIRECTORY, PROJECTSWG_LAUNCHER_EXE),
        path.join(prefix, 'drive_c', 'Program Files', PROJECTSWG_APP_DIRECTORY, PROJECTSWG_LAUNCHER_EXE),
        path.join(prefix, 'drive_c', 'Program Files (x86)', PROJECTSWG_APP_DIRECTORY, PROJECTSWG_LAUNCHER_EXE),
        path.join(prefix, 'drive_c', PROJECTSWG_APP_DIRECTORY, PROJECTSWG_LAUNCHER_EXE)
      );
    }
  }

  // The ProjectSWG launcher is often installed on the same drive/folder as the
  // game client (for example G:\ProjectSWG next to G:\Ghosts_CU, or next to a
  // Linux CU folder).
  const configured = readSettingsFile();
  const roots = new Set();
  for (const key of ['precuInstallDir', 'precuTestCenterInstallDir', 'cuInstallDir']) {
    const dir = configured[key];
    if (typeof dir !== 'string' || !dir) continue;
    if (process.platform === 'win32') {
      try { roots.add(path.parse(dir).root); } catch (_) {}
    } else {
      candidates.push(path.join(dir, PROJECTSWG_APP_DIRECTORY, PROJECTSWG_LAUNCHER_EXE));
      candidates.push(path.join(path.dirname(dir), PROJECTSWG_APP_DIRECTORY, PROJECTSWG_LAUNCHER_EXE));
    }
  }
  for (const root of roots) {
    const candidate = path.join(root, PROJECTSWG_APP_DIRECTORY, PROJECTSWG_LAUNCHER_EXE);
    if (!candidates.includes(candidate)) candidates.push(candidate);
  }
  return candidates.find(candidate => {
    try { return fs.existsSync(candidate) && fs.statSync(candidate).isFile(); }
    catch (_) { return false; }
  }) || null;
}

function projectSwgInstallerPath() {
  const settings = readSettingsFile();
  if (typeof settings.projectSwgInstallerPath === 'string' && settings.projectSwgInstallerPath) {
    return settings.projectSwgInstallerPath;
  }
  return path.join(app.getPath('downloads'), PROJECTSWG_INSTALLER_NAME);
}

// Streams the installer to a .part file and only replaces the target once the
// whole response arrived. Progress is forwarded to the renderer so selecting
// CU does not look frozen while ~80 MB downloads.
function downloadProjectSwgInstaller(target) {
  return new Promise((resolve, reject) => {
    const temp = target + '.part';
    let settled = false;
    let file = null;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      try { if (file) file.destroy(); } catch (_) {}
      try { fs.unlinkSync(temp); } catch (_) {}
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    const request = (url, redirects = 0) => {
      const req = https.get(url, { headers: HTTP_HEADERS }, (response) => {
        if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location && redirects < 5) {
          req.setTimeout(0);
          response.resume();
          request(new URL(response.headers.location, url).toString(), redirects + 1);
          return;
        }
        if (response.statusCode !== 200) {
          response.resume();
          fail(new Error(`Download failed with HTTP ${response.statusCode}`));
          return;
        }

        const total = Number(response.headers['content-length'] || 0);
        let downloaded = 0;
        file = fs.createWriteStream(temp);
        file.on('error', fail);
        response.on('error', fail);
        response.on('data', (chunk) => {
          downloaded += chunk.length;
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('projectswg-installer-progress', { downloaded, total });
          }
        });
        response.pipe(file);
        file.on('finish', () => {
          // A response error can settle the promise before the write stream
          // finishes flushing; never promote a partial file in that case.
          if (settled) return;
          if (total > 0 && downloaded !== total) {
            fail(new Error(`Download was incomplete (${downloaded}/${total} bytes)`));
            return;
          }
          file.close((closeError) => {
            if (settled) return;
            if (closeError) {
              fail(closeError);
              return;
            }
            try {
              // A zero-byte or partial file never reaches this point.
              if (fs.existsSync(target)) fs.rmSync(target, { force: true });
              fs.renameSync(temp, target);
            } catch (error) {
              fail(error);
              return;
            }
            if (settled) return;
            settled = true;
            resolve(target);
          });
        });
      });
      req.on('error', fail);
      req.setTimeout(10 * 60 * 1000, () => req.destroy(new Error('Download timed out')));
    };

    request(PROJECTSWG_INSTALLER_URL);
  });
}

let projectSwgInstallerDownload = null;

// Download the ProjectSWG launcher installer at most once. The installed
// launcher is checked first, then a file already in Downloads, then a
// successful-download flag. Deleting the file later does not re-download it.
async function ensureProjectSwgInstaller() {
  if (projectSwgLauncherPath()) {
    return { success: true, installed: true, downloaded: false };
  }
  if (projectSwgInstallerDownload) return projectSwgInstallerDownload;

  projectSwgInstallerDownload = (async () => {
    const settings = readSettingsFile();
    const target = projectSwgInstallerPath();

    let fileExists = false;
    try {
      const stat = fs.statSync(target);
      fileExists = stat.isFile() && stat.size > 0;
    } catch (_) {}

    if (fileExists) {
      try {
        const latest = readSettingsFile();
        latest.projectSwgInstallerDownloaded = true;
        latest.projectSwgInstallerPath = target;
        fs.mkdirSync(path.dirname(getSettingsPath()), { recursive: true });
        fs.writeFileSync(getSettingsPath(), JSON.stringify(latest, null, 2));
      } catch (_) {}
      return { success: true, installed: false, downloaded: false, alreadyDownloaded: true, installerPath: target };
    }

    if (settings.projectSwgInstallerDownloaded === true) {
      const savedPath = typeof settings.projectSwgInstallerPath === 'string' ? settings.projectSwgInstallerPath : null;
      let savedPathExists = false;
      if (savedPath) {
        try { savedPathExists = fs.existsSync(savedPath) && fs.statSync(savedPath).isFile(); } catch (_) {}
      }
      return {
        success: true,
        installed: false,
        downloaded: false,
        alreadyDownloaded: true,
        installerMissing: !savedPathExists,
        installerPath: savedPathExists ? savedPath : null
      };
    }

    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      await downloadProjectSwgInstaller(target);
      const latest = readSettingsFile();
      latest.projectSwgInstallerDownloaded = true;
      latest.projectSwgInstallerPath = target;
      fs.mkdirSync(path.dirname(getSettingsPath()), { recursive: true });
      fs.writeFileSync(getSettingsPath(), JSON.stringify(latest, null, 2));
      return { success: true, installed: false, downloaded: true, installerPath: target };
    } catch (error) {
      return { success: false, installed: false, downloaded: false, error: String((error && error.message) || error) };
    }
  })().finally(() => { projectSwgInstallerDownload = null; });

  return projectSwgInstallerDownload;
}

// The ProjectSWG launcher keeps its own settings.json in %APPDATA%\ProjectSWG.
// Play has to point it at Ghosts-Holocore: a local (username + password)
// login entry for the game box, that entry selected, and the saved Ghosts
// account filled in. Without this the launcher signs in to a different server
// and the CU client fails with "Failed to Log In".
function projectSwgSettingsPath(launcherPath) {
  if (process.platform === 'win32') {
    return path.join(app.getPath('appData'), PROJECTSWG_APP_DIRECTORY, 'settings.json');
  }

  // Wine maps Windows %APPDATA% to <prefix>/drive_c/users/<user>/AppData/Roaming.
  // Use the prefix the launcher itself lives in when it is inside one.
  const prefix = launcherPath ? winePrefixForHostPath(launcherPath) : null;
  if (prefix) {
    return path.join(wineUserDirectory(prefix), 'AppData', 'Roaming', PROJECTSWG_APP_DIRECTORY, 'settings.json');
  }
  return path.join(app.getPath('appData'), PROJECTSWG_APP_DIRECTORY, 'settings.json');
}

function configureProjectSwgSettings(launcherPath) {
  const winePrefix = process.platform !== 'win32' && launcherPath
    ? winePrefixForHostPath(launcherPath)
    : null;
  const settingsPath = projectSwgSettingsPath(launcherPath);
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  let settings = {};
  try {
    if (fs.existsSync(settingsPath)) {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) || {};
    }
  } catch (_) {
    settings = {};
  }

  if (!settings.login || typeof settings.login !== 'object') settings.login = {};
  const login = settings.login;
  if (!login.authentications || typeof login.authentications !== 'object') login.authentications = {};

  // The ProjectSWG launcher owns this login. Keep a working entry (its CU
  // password can differ from the Pre-CU one); only seed it from the saved
  // Ghosts account when it is missing.
  const account = loadAccountPassword();
  const existingLocal = login.authentications.local;
  const hasLocalLogin = existingLocal && typeof existingLocal === 'object'
    && typeof existingLocal.username === 'string' && existingLocal.username
    && typeof existingLocal.password === 'string' && existingLocal.password;
  if (!hasLocalLogin && account && !account.error && typeof account.username === 'string' && account.username) {
    login.authentications.local = {
      username: account.username,
      password: account.password || ''
    };
  }
  if (!login.authentications.local) {
    login.authentications.local = { username: '', password: '' };
  }
  if (account) account.password = '';

  login.local_server = {
    name: 'local',
    url: PROJECTSWG_LOGIN_URL,
    update_server: PROJECTSWG_UPDATE_SERVER,
    authentication_source: 'local'
  };
  // The launcher always lists the local server last, so selecting it by name
  // signs in to Ghosts instead of the ProjectSWG test center.
  login.last_selected_server = 'local';

  if (!settings.update || typeof settings.update !== 'object') settings.update = {};
  if (!settings.update.local_path) {
    const cuInstallDir = readSettingsFile().cuInstallDir;
    let updateHostPath;
    if (typeof cuInstallDir === 'string' && cuInstallDir) {
      // The ProjectSWG launcher owns the CU client; point its update folder at
      // the parent of a ...\CU install so it reuses the same client.
      updateHostPath = path.basename(cuInstallDir).toLowerCase() === 'cu'
        ? path.dirname(cuInstallDir)
        : cuInstallDir;
    } else {
      // No Ghosts CU folder and no ProjectSWG update folder yet: give it a
      // concrete folder so its update server can download the CU client
      // instead of resolving a relative "CU" folder that does not exist.
      updateHostPath = path.join(app.getPath('userData'), 'ProjectSWG');
    }

    // ProjectSWG reads this setting as a Windows path. Under Wine a Linux path
    // has to be expressed as Z:\... (or C:\... inside the prefix) or the
    // launcher looks in a folder that does not exist.
    if (process.platform === 'win32' || !winePrefix) {
      settings.update.local_path = updateHostPath;
    } else {
      settings.update.local_path = toWineWindowsPath(updateHostPath, winePrefix);
    }

    try {
      // The ProjectSWG launcher refuses to play unless its ...\CU folder
      // exists, so make sure it is there before it is opened.
      fs.mkdirSync(path.join(updateHostPath, 'CU'), { recursive: true });
    } catch (_) {}
  }

  // Older Linux builds wrote a Linux path here, which ProjectSWG under Wine
  // cannot resolve. Convert it on the next launch.
  if (process.platform !== 'win32' && winePrefix &&
      typeof settings.update.local_path === 'string' &&
      settings.update.local_path &&
      !/^[A-Za-z]:[\\/]/.test(settings.update.local_path)) {
    const hostPath = settings.update.local_path;
    settings.update.local_path = toWineWindowsPath(hostPath, winePrefix);
    try { fs.mkdirSync(path.join(hostPath, 'CU'), { recursive: true }); } catch (_) {}
  }
  if (process.platform === 'win32' &&
      typeof settings.update.local_path === 'string' &&
      path.isAbsolute(settings.update.local_path)) {
    try {
      fs.mkdirSync(path.join(settings.update.local_path, 'CU'), { recursive: true });
    } catch (_) {}
  }
  if (!settings.general || typeof settings.general !== 'object') {
    settings.general = { wine: null, admin: false };
  }
  if (!settings.forwarder || typeof settings.forwarder !== 'object') {
    settings.forwarder = { send_interval: 1000, send_max: 400 };
  }

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 4), 'utf8');
  return settingsPath;
}

function isUdpPortBound(port) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;
    const done = (bound) => {
      if (settled) return;
      settled = true;
      try { socket.close(); } catch (_) {}
      resolve(bound);
    };
    socket.once('error', () => done(true));
    socket.bind({ port, address: '127.0.0.1', exclusive: true }, () => done(false));
  });
}

async function ensureCuForwarder(forwarderScript) {
  if (await isUdpPortBound(44453)) return true;
  try {
    const { spawn } = require('child_process');
    const child = spawn('wscript.exe', [forwarderScript], {
      cwd: path.dirname(forwarderScript),
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    try { child.unref(); } catch (_) {}
  } catch (_) {
    return false;
  }
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 500));
    if (await isUdpPortBound(44453)) return true;
  }
  return false;
}

// Ghosts CU installs carry a local UDP-to-WebSocket forwarder next to the CU
// client folder. When it is present, start it and the client directly: this
// avoids the ProjectSWG launcher's built-in proxy, whose random local port is
// not connected to Holocore on this setup.
async function launchCuDirectIfAvailable(account) {
  if (process.platform !== 'win32') return null;
  const settings = readSettingsFile();
  const cuInstallDir = typeof settings.cuInstallDir === 'string' ? settings.cuInstallDir : '';
  if (!cuInstallDir) return null;

  const clientExe = path.join(cuInstallDir, 'SwgClient_r.exe');
  const forwarderScript = path.join(
    path.dirname(path.resolve(cuInstallDir)),
    'holocore-forwarder',
    'start-forwarder.vbs'
  );
  if (!fs.existsSync(clientExe) || !fs.existsSync(forwarderScript)) return null;

  try {
    configureServerLogin(cuInstallDir, '127.0.0.1', 44453, 'CU');
    if (account && account.username) configureClientLoginName(cuInstallDir, 'CU', account.username);
  } catch (error) {
    try { appendLauncherDiagnostic('CU pre-launch config failed: ' + error.message); } catch (_) {}
  }

  const forwarderUp = await ensureCuForwarder(forwarderScript);
  if (!forwarderUp) {
    return {
      success: false,
      error: 'The local CU forwarder did not start on 127.0.0.1:44453. Check ' + forwarderScript + '.'
    };
  }

  const args = [
    '--',
    '-s', 'Station', 'subscriptionFeatures=1', 'gameFeatures=34374193',
    '-s', 'ClientGame',
    'loginServerAddress0=127.0.0.1', 'loginServerPort0=44453',
    'autoConnectToLoginServer=true', 'logReportFatals=true', 'logStderr=true', '0fd345d9=true'
  ];
  if (account && account.username) args.push('loginClientID=' + account.username);
  args.push('-s', 'SharedNetwork', 'useTcp=false', 'networkHandlerDispatchThrottle=false',
    'maxRawPacketSize=16384', 'fragmentSize=16384', 'maxInstandingPackets=4096',
    'useNetworkThread=false', 'processOnSend=true', 'networkHandlerDispatchQueueSize=2000');
  args.push('-s', 'SwgClient', 'allowMultipleInstances=true');

  try {
    const result = await launchExecutable(clientExe, args);
    try { appendLauncherDiagnostic('CU direct launch via ' + forwarderScript); } catch (_) {}
    return {
      ...result,
      cuDirect: true,
      forwarder: forwarderScript,
      projectSwgLauncher: false,
      autoLogin: false,
      loginWarning: null
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

async function launchProjectSwgLauncher() {
  // CU signs in with the saved Ghosts account: without it the ProjectSWG
  // launcher would open with empty fields and the client would fail again.
  const account = loadAccountPassword();
  if (!account || account.error || !account.username) {
    return {
      success: false,
      error: 'Save your Ghosts login in the account panel first. CU Play gives that saved login to the ProjectSWG launcher, which signs in to Ghosts-Holocore with it.'
    };
  }

  const direct = await launchCuDirectIfAvailable(account);
  if (direct) return direct;

  let launcherPath = projectSwgLauncherPath();
  if (!launcherPath) {
    // The CU selection normally downloads this once. Play uses it directly
    // instead of making the player hunt for the file.
    const installer = await ensureProjectSwgInstaller();
    const installerAlreadyLaunched = readSettingsFile().projectSwgInstallerLaunched === true;
    if (installer && installer.installerPath && fs.existsSync(installer.installerPath) && !installerAlreadyLaunched) {
      const markLaunched = () => {
        try {
          const settings = readSettingsFile();
          settings.projectSwgInstallerLaunched = true;
          fs.mkdirSync(path.dirname(getSettingsPath()), { recursive: true });
          fs.writeFileSync(getSettingsPath(), JSON.stringify(settings, null, 2));
        } catch (_) {}
      };

      if (process.platform === 'win32') {
        try { await shell.openPath(installer.installerPath); } catch (_) {}
        markLaunched();
        return {
          success: false,
          error: 'The ProjectSWG launcher installer has been opened. Finish installing it, then press Play again.'
        };
      }

      // shell.openPath() asks the desktop to launch the .exe, and KDE/GNOME
      // refuse to run executables that way ("For security reasons, launching
      // executables is not allowed in this context"). Run the installer through
      // the configured Wine runner instead.
      try {
        const result = await launchExecutable(installer.installerPath, []);
        markLaunched();
        return {
          success: false,
          error: `The ProjectSWG launcher installer is running through ${result.method || 'Wine'}. Finish installing it, then press Play again.`
        };
      } catch (error) {
        return {
          success: false,
          error: 'Could not start the ProjectSWG installer through Wine: ' + error.message
        };
      }
    }
    if (installer && installer.success === false) {
      return {
        success: false,
        error: 'Could not download the ProjectSWG launcher installer: ' + installer.error
      };
    }
    const picked = await dialog.showOpenDialog({
      title: 'Select ProjectSWG.exe (the ProjectSWG launcher that runs CU)',
      properties: ['openFile'],
      filters: [
        { name: 'ProjectSWG launcher', extensions: ['exe'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    });
    if (picked.canceled || !picked.filePaths.length) {
      return {
        success: false,
        error: 'CU is started by the ProjectSWG launcher. Select ProjectSWG.exe to play.'
      };
    }
    launcherPath = picked.filePaths[0];
    try {
      const settings = readSettingsFile();
      settings.projectSwgLauncherPath = launcherPath;
      fs.mkdirSync(path.dirname(getSettingsPath()), { recursive: true });
      fs.writeFileSync(getSettingsPath(), JSON.stringify(settings, null, 2));
    } catch (_) {}
  }

  try {
    configureProjectSwgSettings(launcherPath);
  } catch (error) {
    return {
      success: false,
      error: 'Could not prepare the ProjectSWG launcher settings: ' + error.message
    };
  }

  try {
    const result = await launchExecutable(launcherPath, []);
    return {
      ...result,
      launcher: launcherPath,
      projectSwgLauncher: true,
      autoLogin: false,
      loginWarning: null
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

ipcMain.handle('get-account', () => accountSnapshot());

ipcMain.handle('login-account', async (event, { username, password, version } = {}) => {
  if (version !== undefined && !ACCOUNT_VERSIONS.has(version)) {
    return { success: false, error: 'That game version is not available. Choose Pre-CU, Pre-CU Test Center or CU.' };
  }

  let input;
  try {
    input = validateLoginInput(username, password);
  } catch (error) {
    return { success: false, error: loginInputError(error) };
  }

  try {
    const selectedVersion = version || 'precu';
    if (selectedVersion === 'cu') {
      // CU is started by the ProjectSWG launcher, which signs in to Holocore
      // with this saved account: no session can be verified here, so save it
      // and let Play configure the launcher with it.
      writeAccountFile(input.username, input.password);
      input.password = '';
      return {
        success: true,
        username: input.username,
        note: 'CU signs in through the ProjectSWG launcher with this saved login.'
      };
    }
    let passwordToSave = input.password;
    await createLoginSessionForVersion(selectedVersion, input.username, passwordToSave);
    input.password = '';
    writeAccountFile(input.username, passwordToSave);
    passwordToSave = '';
    return { success: true, username: input.username };
  } catch (error) {
    input.password = '';
    return { success: false, error: loginInputError(error) };
  }
});

ipcMain.handle('remove-account', () => {
  removeAccountFile();
  if (fs.existsSync(getAccountPath())) {
    return { success: false, signedIn: true, error: 'Could not remove the saved login.' };
  }
  return { success: true, signedIn: false };
});

// ------------------------------
// SD client executable
// ------------------------------
// The dormant SD profile ships the Stardust client. Its game exe is SWGEmu.exe;
// the other .exe files in the folder (the channel's own updater, the setup utility)
// are not the game, and Play never starts them.
const SD_CLIENT_EXE = 'swgemu.exe';

function findClientExecutable(rootDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (_) {
    return null;
  }

  const entry = entries.find(item => item.isFile() && item.name.toLowerCase() === SD_CLIENT_EXE);
  if (!entry) return null;

  const full = path.join(rootDir, entry.name);
  let size = 0;
  try { size = fs.statSync(full).size; } catch (_) {}
  return { name: entry.name, path: full, size };
}

// ------------------------------
// Installation diagnostics
// ------------------------------
ipcMain.handle('check-installation', async (event, { version = 'precu', dir } = {}) => {
  try {
    if (!dir || typeof dir !== 'string') {
      return { ok: false, error: 'No installation directory selected.' };
    }

    const rootDir = path.resolve(dir);
    if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
      return { ok: false, error: `Installation directory does not exist: ${rootDir}` };
    }

    // SD: the Stardust client's game exe. There is no executable picker, and
    // the updater and setup utility in the folder are never started by Play.
    if (version === 'eif' || version === 'stardust') {
      const chosen = findClientExecutable(rootDir);

      return {
        ok: !!chosen,
        version,
        directory: rootDir,
        executable: chosen ? chosen.path : null,
        expected: 'SWGEmu.exe',
        message: chosen
          ? `Found ${chosen.name}`
          : 'SWGEmu.exe was not found in the SD installation.'
      };
    }

    // Both Pre-CU channels run SWGEmu.exe; the CU channel runs the
    // ProjectSWG client, SwgClient_r.exe.
    const names = version === 'cu'
      ? ['SwgClient_r.exe', 'swgclient_r.exe', 'SwgClient_R.exe']
      : ['SWGEmu.exe', 'swgemu.exe', 'SWGEMU.exe'];

    const wanted = new Set(names.map(n => n.toLowerCase()));
    const skipDirs = new Set([
      'node_modules', '.git', 'logs', 'cache', 'caches',
      'gpuCache', 'crashpad', 'crashes'
    ]);

    let exePath = null;

    // First check the saved/standard locations.
    const candidates = [];
    for (const name of names) {
      candidates.push(path.join(rootDir, name));
      candidates.push(path.join(rootDir, 'game', name));
      candidates.push(path.join(rootDir, 'SWGEmu', name));
      candidates.push(path.join(rootDir, 'SWGEmu Live', name));
      candidates.push(path.join(rootDir, 'Star Wars Galaxies', name));
    }
    exePath = candidates.find(p => {
      try { return fs.existsSync(p) && fs.statSync(p).isFile(); }
      catch (_) { return false; }
    });

    // Search the selected client directory recursively. This handles clients
    // whose executable is under a game/client/bin subdirectory and avoids
    // requiring every player to have the same folder layout.
    if (!exePath) {
      const queue = [{ dir: rootDir, depth: 0 }];
      const maxDepth = 4;

      while (queue.length && !exePath) {
        const current = queue.shift();
        let entries = [];
        try {
          entries = fs.readdirSync(current.dir, { withFileTypes: true });
        } catch (_) {
          continue;
        }

        for (const entry of entries) {
          if (entry.name.startsWith('.') || skipDirs.has(entry.name)) continue;
          const full = path.join(current.dir, entry.name);

          if (entry.isFile() && wanted.has(entry.name.toLowerCase())) {
            exePath = full;
            break;
          }

          if (entry.isDirectory() && current.depth < maxDepth) {
            queue.push({ dir: full, depth: current.depth + 1 });
          }
        }
      }
    }

    const expected = version === 'cu' ? 'SwgClient_r.exe' : 'SWGEmu.exe';
    return {
      ok: !!exePath,
      version,
      directory: rootDir,
      executable: exePath || null,
      expected,
      message: exePath
        ? `Found ${path.basename(exePath)}`
        : `Could not find ${expected} in the selected installation.`
    };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

// ------------------------------
// Elevation detection
// ------------------------------
// The launcher is built asInvoker and never requests elevation. Players can
// still start it through a shortcut left over from an older build with
// "Run this program as an administrator" ticked, and anything we spawn would
// then silently inherit those admin rights — so the game client would run
// elevated too. We detect that once and launch the client as the logged-on
// user instead.
let cachedElevation = null;
function isProcessElevated() {
  if (process.platform !== 'win32') return false;
  if (cachedElevation !== null) return cachedElevation;

  cachedElevation = false;
  try {
    const { spawnSync } = require('child_process');
    const probe = spawnSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'
    ], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    cachedElevation = /\btrue\b/i.test(probe.stdout || '');
  } catch (_) {
    cachedElevation = false;
  }
  return cachedElevation;
}

// ------------------------------
// Stale client-cache clear (pre-launch)
// ------------------------------
// The same protection the WoW launcher ships: the client's volatile cache
// folder and temp files left behind by an interrupted scan/update can keep
// serving stale data after a patch. The moment right before we spawn the
// client is the only time they are safe to delete — no game process is
// holding them open yet. Never touched: options/login *.cfg + *.iff,
// profiles/, logs/, mods and the game executables — the same list the scan
// treats as protected user state. Covers PRE-CU and the Test Center: both
// launch paths funnel through the launch-game handler below.
function clearStaleClientCache(installDir, exePath) {
  const roots = [];
  if (installDir && typeof installDir === 'string') {
    roots.push(path.resolve(installDir));
  }
  if (exePath && typeof exePath === 'string') {
    const exeDir = path.dirname(path.resolve(exePath));
    if (!roots.includes(exeDir)) roots.push(exeDir);
  }

  const cleared = [];

  const removeDir = (dir) => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return 'full';
    } catch (_) {
      // A client still running holds files open — clear what we can, the way
      // the WoW launcher falls back to clearing a single subfolder.
      let any = false;
      try {
        for (const entry of fs.readdirSync(dir)) {
          try {
            fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
            any = true;
          } catch (_) {}
        }
      } catch (_) {}
      return any ? 'partial' : 'locked';
    }
  };

  // Temp names written by this launcher's downloaders
  // (destination + `.ghosts-download-<pid>-<ts>.tmp`, `.ghosts-login-...`).
  const TEMP_RE = /\.(ghosts-download|ghosts-login)-\d+-\d+\.tmp$/i;

  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(root, entry.name);
      if (entry.isDirectory() && entry.name.toLowerCase() === 'cache') {
        const state = removeDir(full);
        if (state !== 'locked') cleared.push('cache/ (' + state + ')');
      } else if (entry.isFile() && TEMP_RE.test(entry.name)) {
        try {
          fs.unlinkSync(full);
          cleared.push(entry.name);
        } catch (_) {}
      }
    }
  }

  return cleared;
}

// A background-spawned game never becomes the foreground window (Windows
// blocks focus-stealing), so its login screen silently ignores keyboard input:
// the window is visible but "you can't type". Once the client has created its
// main window, bring it to the front using the alt-tap unlock +
// SetForegroundWindow sequence (the only combination that works reliably).
function focusGameWindow(pid, log) {
  if (!pid || process.platform !== 'win32') return;
  try {
    // Preferred: the precompiled helper (instant startup, no runtime C#
    // compile — PowerShell + Add-Type costs 20s+ on slow boxes).
    const focusExe = path.join(__dirname, 'bin', 'ghosts-focus.exe');
    if (fs.existsSync(focusExe)) {
      const helper = require('child_process').spawn(focusExe, [String(pid)], {
        windowsHide: true,
        stdio: 'ignore'
      });
      helper.once('spawn', () => {
        try { helper.unref(); } catch (_) {}
        if (log) log(`Focus helper armed for PID ${pid} (brings game window to front once created)`);
      });
      helper.once('error', (err) => {
        if (log) log(`Focus helper failed: ${err.message}; falling back to PowerShell`);
      });
      return;
    }
    // Fallback: PowerShell + Add-Type — slow but needs no binary.
    const psCommand = [
      '$p = $null;',
      'for ($i = 0; $i -lt 120; $i++) {',
      '  $p = Get-Process -Id ' + pid + ' -ErrorAction SilentlyContinue;',
      '  if (-not $p) { exit 0 };',
      '  if ($p.MainWindowHandle -ne 0) { break };',
      '  Start-Sleep -Milliseconds 500;',
      '};',
      'if (-not $p -or $p.MainWindowHandle -eq 0) { exit 0 };',
      "Add-Type 'using System;using System.Runtime.InteropServices;public class GhostsFocus {",
      '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
      '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);',
      '[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);',
      "}';",
      '$h = $p.MainWindowHandle;',
      '[GhostsFocus]::ShowWindow($h, 9) | Out-Null;',
      '[GhostsFocus]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero);',
      '[GhostsFocus]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero);',
      '[GhostsFocus]::SetForegroundWindow($h) | Out-Null;'
    ].join(' ');

    const child = require('child_process').spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-Command', psCommand
    ], { windowsHide: true, stdio: 'ignore' });
    child.once('spawn', () => {
      try { child.unref(); } catch (_) {}
      if (log) log(`Focus helper armed for PID ${pid} (brings game window to front once created)`);
    });
    child.once('error', (err) => {
      if (log) log(`Focus helper failed: ${err.message}`);
    });
  } catch (err) {
    if (log) log(`Focus helper skipped: ${err.message}`);
  }
}

// Launch game
// ------------------------------
// The game client is a Windows executable. On Linux and macOS the only way to
// start it is Wine (or CrossOver's Wine bundle); find one instead of handing the
// player a raw ENOEXEC. Probed once per launcher run and cached.
let cachedWineBinary;

// ------------------------------
// Wine / Proton compatibility settings
// ------------------------------
// SWG is a 32-bit Direct3D 9 program. It needs a win32-style Wine environment,
// and DXVK is not a usable renderer for it, so the launcher defaults to a
// 32-bit prefix and forces Wine's own wined3d instead of any DXVK d3d9/dxgi
// DLLs that may already be in the prefix.
const DEFAULT_WINE_ARCH = 'win32';

function compatibilitySettings() {
  const settings = readSettingsFile();
  return {
    prefix: typeof settings.winePrefix === 'string' ? settings.winePrefix.trim() : '',
    runner: typeof settings.wineRunner === 'string' ? settings.wineRunner.trim() : '',
    arch: settings.wineArch === 'win64' ? 'win64' : DEFAULT_WINE_ARCH,
    arguments: typeof settings.gameArguments === 'string' ? settings.gameArguments : '',
    forceWineD3D: settings.forceWineD3D !== false
  };
}

// Command-line splitter for the extra-arguments field. Whitespace separates
// arguments; single or double quotes keep a space-containing argument together,
// and a backslash escapes the next character outside single quotes.
function splitGameArguments(input) {
  const text = String(input == null ? '' : input);
  const args = [];
  let current = '';
  let quote = null;
  let started = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && (text[i + 1] === '"' || text[i + 1] === '\\')) {
        // Inside double quotes only \" and \\ are escapes; a Windows path keeps
        // its backslashes instead of having them eaten.
        current += text[++i];
        started = true;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '\\') {
      if (i + 1 < text.length) current += text[++i];
      else current += ch;
      started = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (started) {
        args.push(current);
        current = '';
        started = false;
      }
      continue;
    }

    current += ch;
    started = true;
  }

  if (quote) throw new Error('The extra launch arguments contain an unterminated quote.');
  if (started) args.push(current);
  return args;
}

function expandHomePath(value) {
  return String(value || '').replace(/^~(?=$|[\\/])/, os.homedir());
}

function runnerKindFor(runnerPath) {
  const base = path.basename(String(runnerPath || '').replace(/[\\/]+$/, '')).toLowerCase();
  return base === 'proton' ? 'proton' : 'wine';
}

// An empty setting means "detect a system Wine". A saved value is used as-is so
// a custom Wine build or a Proton install can be selected. Absolute paths must
// exist; bare names such as "wine" are left to PATH.
function resolveWineRunner(runnerSetting) {
  const raw = String(runnerSetting || '').trim();
  if (raw) {
    const candidate = expandHomePath(raw);
    if (path.isAbsolute(candidate)) {
      try {
        if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
          return { error: `The selected Wine runner was not found: ${candidate}` };
        }
      } catch (_) {
        return { error: `The selected Wine runner cannot be read: ${candidate}` };
      }
    }
    return {
      command: candidate,
      kind: runnerKindFor(candidate),
      label: path.basename(candidate) || candidate
    };
  }

  const auto = findWineBinary();
  if (!auto) {
    return {
      error: 'No Wine or Proton runner was found. Install Wine with 32-bit support, or choose a runner in Settings.'
    };
  }
  return { command: auto, kind: runnerKindFor(auto), label: auto };
}

function isExecutableFile(candidate) {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

// Build the list the settings dropdown offers: PATH wines, Bottles/Lutris wine
// builds, and Steam/Proton installs. Detection is best-effort; the custom-runner
// field covers anything this misses.
function listWineRunners() {
  const runners = [];
  const seen = new Set();

  const add = (runnerPath, label) => {
    if (!runnerPath || typeof runnerPath !== 'string') return;
    const resolved = expandHomePath(runnerPath);
    if (!path.isAbsolute(resolved)) return;
    let key;
    try { key = fs.realpathSync(resolved); } catch (_) { key = resolved; }
    if (seen.has(key)) return;
    seen.add(key);
    runners.push({
      path: resolved,
      label: label || path.basename(resolved),
      kind: runnerKindFor(resolved)
    });
  };

  if (process.env.GHOSTS_WINE) add(process.env.GHOSTS_WINE, 'GHOSTS_WINE');

  const { spawnSync } = require('child_process');
  for (const name of ['wine', 'wine64', 'wine-stable', 'wine-staging']) {
    try {
      const found = spawnSync('which', [name], { encoding: 'utf8', timeout: 2000 });
      if (found.status === 0) {
        const first = String(found.stdout || '').trim().split(/\r?\n/)[0];
        if (first) add(first, `${name} (system)`);
      }
    } catch (_) {}
  }

  const home = os.homedir();

  // Steam and Steam-compat-tool Proton builds.
  const protonRoots = [
    path.join(home, '.steam', 'steam', 'steamapps', 'common'),
    path.join(home, '.local', 'share', 'Steam', 'steamapps', 'common'),
    path.join(home, '.steam', 'root', 'steamapps', 'common'),
    path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam', 'steamapps', 'common'),
    path.join(home, '.local', 'share', 'Steam', 'compatibilitytools.d')
  ];
  for (const root of protonRoots) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const proton = path.join(root, entry.name, 'proton');
      if (isExecutableFile(proton)) add(proton, `${entry.name} (Proton)`);
    }
  }

  // Bottles and Lutris keep their Wine builds under a runners directory.
  const wineRoots = [
    path.join(home, '.local', 'share', 'bottles', 'runners'),
    path.join(home, '.local', 'share', 'lutris', 'runners', 'wine')
  ];
  for (const root of wineRoots) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const wine = path.join(root, entry.name, 'bin', 'wine');
      if (isExecutableFile(wine)) add(wine, `${entry.name} (Wine build)`);
    }
  }

  for (const candidate of [
    '/opt/wine-stable/bin/wine',
    '/opt/wine-staging/bin/wine',
    '/Applications/CrossOver.app/Contents/SharedSupport/CrossOver/bin/wine',
    '/Applications/Whisky.app/Contents/Resources/wine/bin/wine64'
  ]) {
    if (isExecutableFile(candidate)) add(candidate, path.basename(path.dirname(path.dirname(candidate))) || 'Wine');
  }

  return runners;
}

// Environment for the selected runner. A newly created Wine prefix gets the
// configured architecture; an existing prefix is never forced to a different
// one, because Wine refuses to start when WINEARCH disagrees with it.
function buildRunnerEnvironment(compat, runner) {
  const env = { ...process.env };

  if (runner.kind === 'proton') {
    // Proton expects the compat-data folder and creates pfx/ inside it.
    const dataPath = protonDataDirectory(compat);
    try { fs.mkdirSync(dataPath, { recursive: true }); } catch (_) {}

    env.STEAM_COMPAT_DATA_PATH = dataPath;
    if (!env.STEAM_COMPAT_CLIENT_INSTALL_PATH) {
      env.STEAM_COMPAT_CLIENT_INSTALL_PATH = path.join(os.homedir(), '.local', 'share', 'Steam');
    }
    if (compat.forceWineD3D) {
      // DXVK is Proton's default D3D renderer; the 32-bit SWG client needs WineD3D.
      env.PROTON_USE_WINED3D = '1';
    }
    return env;
  }

  if (compat.prefix) {
    const prefix = path.resolve(expandHomePath(compat.prefix));
    env.WINEPREFIX = prefix;
    if (!fs.existsSync(prefix)) {
      env.WINEARCH = compat.arch === 'win64' ? 'win64' : 'win32';
      try { fs.mkdirSync(path.dirname(prefix), { recursive: true }); } catch (_) {}
    }
  }

  if (compat.forceWineD3D) {
    // "b" is Wine's builtin DLL, so a DXVK d3d9/dxgi left in the prefix from
    // another game is not picked up. DXVK cannot render this 32-bit client.
    const required = 'd3d9=b;d3d10core=b;d3d11=b;dxgi=b';
    env.WINEDLLOVERRIDES = env.WINEDLLOVERRIDES
      ? `${env.WINEDLLOVERRIDES};${required}`
      : required;
  }

  return env;
}
function findWineBinary() {
  if (process.platform === 'win32') return null;
  if (cachedWineBinary !== undefined) return cachedWineBinary;
  cachedWineBinary = null;

  const candidates = [];
  if (process.env.GHOSTS_WINE) candidates.push(process.env.GHOSTS_WINE);
  if (process.platform === 'darwin') {
    candidates.push(
      'wine64',
      'wine',
      '/Applications/CrossOver.app/Contents/SharedSupport/CrossOver/bin/wine',
      '/Applications/Whisky.app/Contents/Resources/wine/bin/wine64'
    );
  } else {
    candidates.push('wine', 'wine64', 'wine-stable', 'wine-staging');
  }

  const { spawnSync } = require('child_process');
  for (const candidate of candidates) {
    try {
      // A missing binary fails immediately with ENOENT; the timeout only bounds
      // a Wine that exists but cannot start.
      const probe = spawnSync(candidate, ['--version'], { stdio: 'ignore', timeout: 3000 });
      if (probe.status === 0) {
        cachedWineBinary = candidate;
        return cachedWineBinary;
      }
    } catch (_) {}
  }
  return cachedWineBinary;
}

function launchExecutable(exePath, extraArgs = []) {
  const args = Array.isArray(extraArgs) ? extraArgs.map(value => String(value)) : [];
  const isWindows = process.platform === 'win32';
  return new Promise((resolve, reject) => {
    if (!exePath || typeof exePath !== 'string') {
      reject(new Error('Invalid executable path'));
      return;
    }

    const resolvedExe = path.resolve(exePath);
    if (!fs.existsSync(resolvedExe)) {
      reject(new Error('Executable not found: ' + resolvedExe));
      return;
    }

    let stat;
    try {
      stat = fs.statSync(resolvedExe);
    } catch (error) {
      reject(new Error('Cannot access executable: ' + error.message));
      return;
    }

    if (!stat.isFile()) {
      reject(new Error('Selected executable is not a file: ' + resolvedExe));
      return;
    }

    const exeDir = path.dirname(resolvedExe);
    const exeName = path.basename(resolvedExe);
    const { spawn } = require('child_process');

    const log = (msg) => {
      try { appendLauncherDiagnostic(msg); } catch (_) {}
    };

    // The game client is a Windows program. On Linux and macOS the launcher can
    // only start it through Wine or CrossOver, which it does not drive itself,
    // so say that plainly instead of reporting a Windows error there.
    const startError = (detail) => {
      if (isWindows) return new Error(`Windows could not start ${exeName}: ${detail}`);
      return new Error(
        `Could not start ${exeName} on ${process.platform}: ${detail}. ` +
        'The game client is a Windows program; check the Wine runner and prefix in Settings.'
      );
    };

    // Only a Windows executable needs Wine; a native wrapper starts directly.
    const compat = !isWindows ? compatibilitySettings() : null;
    let runner = null;
    if (!isWindows && /\.exe$/i.test(exeName)) {
      runner = resolveWineRunner(compat.runner);
      if (runner.error) {
        reject(new Error(runner.error));
        return;
      }
    }

    const startWithPowerShell = () => {
      const argumentList = args.length
        ? ` -ArgumentList @(${args.map(value => `'${value.replace(/'/g, "''")}'`).join(',')})`
        : '';
      const psCommand =
        `$p = Start-Process -FilePath '${resolvedExe.replace(/'/g, "''")}' ` +
        `-WorkingDirectory '${exeDir.replace(/'/g, "''")}'${argumentList} -PassThru; ` +
        `Write-Output $p.Id`;

      const ps = spawn('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-Command', psCommand
      ], {
        cwd: exeDir,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      let stdout = '';
      let stderr = '';
      ps.stdout.on('data', d => { stdout += d.toString(); });
      ps.stderr.on('data', d => { stderr += d.toString(); });

      ps.once('error', err => {
        log(`PowerShell fallback error: ${err.code || ''} ${err.message || err}`);
        reject(startError(err.message));
      });

      ps.once('close', code => {
        if (code === 0) {
          const pid = parseInt(stdout.trim(), 10) || null;
          log(`Started ${exeName} through Windows Start-Process; PID=${pid || 'unknown'}`);
          focusGameWindow(pid, log);
          resolve({
            success: true,
            pid,
            executable: resolvedExe,
            method: 'Start-Process',
            argsApplied: true,
            message: `${exeName} launched successfully`
          });
        } else {
          const detail = stderr.trim() || stdout.trim() || `exit code ${code}`;
          log(`Start-Process failed: ${detail}`);
          reject(startError(detail));
        }
      });
    };

    // Explorer runs as the logged-on user, so a process started through it
    // never inherits the launcher's elevation. Used only when the launcher
    // itself is elevated; otherwise we spawn the client directly.
    const startDeElevated = () => {
      if (args.length) {
        // explorer.exe accepts the executable but not its command line. Never
        // give up the de-elevation guarantee just to pass a session token; the
        // client will show its own login screen instead.
        log('Launcher is elevated: explorer.exe cannot receive the saved-login arguments; the client will ask you to sign in');
      }
      const child = spawn('explorer.exe', [resolvedExe], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });

      child.once('spawn', () => {
        log(`Launcher is elevated — started ${exeName} through explorer.exe as the logged-on user (no admin rights)`);
        try { child.unref(); } catch (_) {}
        resolve({
          success: true,
          pid: null,
          executable: resolvedExe,
          deElevated: true,
          method: 'explorer (de-elevated)',
          argsApplied: args.length === 0,
          message: `${exeName} launched as your normal user, not as administrator`
        });
      });

      child.once('error', err => {
        log(`De-elevated launch failed: ${err.code || ''} ${err.message || err}`);
        startWithPowerShell();
      });
    };

    try {
      // Never hand the game client the launcher's admin rights.
      if (process.platform === 'win32' && isProcessElevated()) {
        startDeElevated();
        return;
      }

      if (runner) {
        // Proton is driven through its own launcher ("proton run <exe>"); a Wine
        // binary takes the executable directly.
        const spawnArgs = runner.kind === 'proton'
          ? ['run', resolvedExe, ...args]
          : [resolvedExe, ...args];
        const child = spawn(runner.command, spawnArgs, {
          cwd: exeDir,
          env: buildRunnerEnvironment(compat, runner),
          detached: true,
          stdio: 'ignore',
          windowsHide: false
        });

        child.once('spawn', () => {
          log(`Started ${exeName} through ${runner.command}; PID=${child.pid}`);
          try { child.unref(); } catch (_) {}
          resolve({
            success: true,
            pid: child.pid,
            executable: resolvedExe,
            method: `${runner.kind} (${runner.command})`,
            argsApplied: true,
            message: `${exeName} launched through ${runner.kind === 'proton' ? 'Proton' : 'Wine'}`
          });
        });

        child.once('error', err => {
          log(`${runner.kind} launch failed: ${err.code || ''} ${err.message || err}`);
          reject(startError(`${runner.kind === 'proton' ? 'Proton' : 'Wine'} could not start it (${err.message})`));
        });
        return;
      }

      const child = spawn(resolvedExe, args, {
        cwd: exeDir,
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false
      });

      child.once('spawn', () => {
        log(`Started ${exeName} directly; PID=${child.pid}`);
        try { child.unref(); } catch (_) {}
        focusGameWindow(child.pid, log);
        resolve({
          success: true,
          pid: child.pid,
          executable: resolvedExe,
          method: isWindows ? 'CreateProcess' : 'spawn',
          argsApplied: true,
          message: `${exeName} launched successfully`
        });
      });

      child.once('error', err => {
        log(`Direct launch failed: ${err.code || ''} ${err.message || err}`);
        if (isWindows && (err.code === 'EACCES' || err.code === 'EPERM')) {
          // Retry through the shell first: it starts the client as the logged-on
          // user, so a rights problem is never "solved" by handing the client
          // administrator access.
          log('Retrying through explorer.exe as the logged-on user');
          startDeElevated();
        } else {
          reject(startError(err.message));
        }
      });
    } catch (err) {
      log(`Direct launch exception: ${err.message}`);
      // explorer.exe and PowerShell only exist on Windows; elsewhere the error
      // above is the honest answer (no Wine/CrossOver launch is attempted).
      if (isWindows) startDeElevated();
      else reject(startError(err.message));
    }
  });
}

ipcMain.handle('ensure-projectswg-installer', () => ensureProjectSwgInstaller());

ipcMain.handle('launch-game', async (event, exePath, installDir, version = 'precu') => {
  // CU is started by the ProjectSWG launcher: it owns the client, its login
  // and its forwarder, so no install folder or client exe is needed here.
  if (version === 'cu') return launchProjectSwgLauncher();

  // Stale-cache protection before every launch — see clearStaleClientCache().
  try {
    const cleared = clearStaleClientCache(installDir, exePath);
    if (cleared.length) {
      appendLauncherDiagnostic('Pre-launch cache clear: ' + cleared.join(', '));
    }
  } catch (error) {
    try {
      appendLauncherDiagnostic('Pre-launch cache clear skipped: ' + error.message);
    } catch (_) {}
  }
  // Per-machine state: the channel does not ship options.cfg, so a client that has
  // never been set up gets one from this machine's desktop mode before it starts.
  if (installDir && typeof installDir === 'string') {
    try {
      const display = primaryDisplaySize();
      const state = ensureOptionsCfg(installDir, display);
      if (state.created) {
        appendLauncherDiagnostic(
          `Pre-launch machine state: wrote options.cfg at ${display.width}x${display.height}`
        );
      }
    } catch (error) {
      try {
        appendLauncherDiagnostic('Pre-launch machine state skipped: ' + error.message);
      } catch (_) {}
    }
  }

  // The client's login screen reads its own config, not only the arguments.
  // Prefill the saved username so a fallback sign-in never submits an empty
  // username (which the server reports as automatic registration disabled).
  if (version === 'precu' || version === 'precu-testcenter') {
    try {
      const account = loadAccountPassword();
      if (account && !account.error && account.username) {
        const identity = configureClientLoginName(
          installDir,
          version === 'precu' ? 'Pre-CU' : 'Pre-CU Test Center',
          account.username
        );
        if (identity.changed) {
          appendLauncherDiagnostic(`Pre-launch login name: ${identity.path}`);
        }
      }
    } catch (error) {
      try {
        appendLauncherDiagnostic('Pre-launch login name skipped: ' + error.message);
      } catch (_) {}
    }
  }

  let login = { args: [], autoLogin: false, warning: null };
  const selectedVersion = ACCOUNT_VERSIONS.has(version) ? version : 'precu';
  if (ACCOUNT_VERSIONS.has(version)) {
    try {
      login = await buildLaunchLogin(selectedVersion);
    } catch (error) {
      login = {
        args: [],
        autoLogin: false,
        warning: `Auto-login failed: ${describeLoginError(error)} The game will ask you to sign in.`
      };
    }
  }

  // Extra arguments from Settings are appended to the game's own command line.
  // The login arguments stay first so the client's saved-session handoff is not
  // disturbed by whatever the player adds.
  let launchArgs = login.args;
  try {
    const extra = splitGameArguments(compatibilitySettings().arguments);
    if (extra.length) launchArgs = launchArgs.concat(extra);
  } catch (error) {
    return { success: false, error: error.message };
  }

  const result = await launchExecutable(exePath, launchArgs);
  let autoLogin = login.autoLogin;
  let loginWarning = login.warning;
  // A de-elevated launch through explorer.exe cannot carry arguments at all, so
  // neither the token nor the prefilled username reaches the client. Say that
  // instead of leaving a message that claims either was delivered.
  if (result.argsApplied === false && login.args.length) {
    autoLogin = false;
    loginWarning = 'The launcher is running elevated, so the game cannot receive the saved login. It will ask you to sign in.';
  }
  return { ...result, autoLogin, loginWarning };
});

// Called by the renderer once a scan finishes, so a fresh install has a working
// options.cfg before the player ever presses Play.
ipcMain.handle('ensure-machine-state', (event, { dir } = {}) => {
  try {
    if (!dir || typeof dir !== 'string') {
      return { success: false, error: 'No installation directory selected.' };
    }
    const display = primaryDisplaySize();
    const state = ensureOptionsCfg(dir, display);
    if (state.created) {
      appendLauncherDiagnostic(
        `Machine state: wrote options.cfg at ${display.width}x${display.height}`
      );
    }
    return { success: true, ...state, display };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ------------------------------
// Client setup utility (SwgClientSetup_r.exe)
// ------------------------------
// The client ships its own graphics/sound/options dialog. Opening it from the
// launcher saves players hunting for the executable, and it must never inherit
// the launcher's admin rights — the same rule the game itself follows.
const CLIENT_SETUP_NAMES = [
  'SwgClientSetup_r.exe', 'SWGClientSetup_r.exe', 'swgclientsetup_r.exe',
  'SwgClientSetup.exe', 'SWGClientSetup.exe'
];
// Pre-CU builds keep the client's setup dialog next to SWGEmu.exe as
// swgemu_setup.exe.
const GIF_SETUP_NAMES = [
  'swgemu_setup.exe', 'SWGEmu_Setup.exe', 'SWGEmuSetup.exe'
];

ipcMain.handle('launch-client-setup', async (event, { dir, version = 'precu' } = {}) => {
  try {
    if (!dir || typeof dir !== 'string') {
      return { success: false, error: 'No installation directory selected.' };
    }

    const rootDir = path.resolve(dir);
    if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
      return { success: false, error: `Installation directory does not exist: ${rootDir}` };
    }

    // The Pre-CU client uses swgemu_setup.exe, so that stays as the fallback.
    const setupNames = [...CLIENT_SETUP_NAMES, ...GIF_SETUP_NAMES];
    const wanted = new Set(setupNames.map(n => n.toLowerCase()));
    const skipDirs = new Set(['node_modules', '.git', 'logs', 'cache', 'caches', 'gpuCache', 'crashpad', 'crashes']);

    let setupPath = setupNames
      .map(n => path.join(rootDir, n))
      .find(p => {
        try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch (_) { return false; }
      }) || null;

    // Nested layouts (game/, client/bin/, …) are common, so search a few levels down.
    if (!setupPath) {
      const queue = [{ dir: rootDir, depth: 0 }];
      while (queue.length && !setupPath) {
        const current = queue.shift();
        let entries = [];
        try { entries = fs.readdirSync(current.dir, { withFileTypes: true }); } catch (_) { continue; }
        for (const entry of entries) {
          if (entry.name.startsWith('.') || skipDirs.has(entry.name)) continue;
          const full = path.join(current.dir, entry.name);
          if (entry.isFile() && wanted.has(entry.name.toLowerCase())) { setupPath = full; break; }
          if (entry.isDirectory() && current.depth < 4) queue.push({ dir: full, depth: current.depth + 1 });
        }
      }
    }

    if (!setupPath) {
      return {
        success: false,
        error: 'The client setup utility (swgemu_setup.exe or SwgClientSetup_r.exe) was not found in this installation. Run a full scan first if the client is incomplete.'
      };
    }

    const result = await launchExecutable(setupPath);
    return { ...result, setup: setupPath };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ------------------------------
// Settings management
// ------------------------------
const getSettingsPath = () => path.join(app.getPath('userData'), 'settings.json');

ipcMain.handle('save-settings', (event, settings) => {
  try {
    const settingsPath = getSettingsPath();
    const existingSettings = fs.existsSync(settingsPath)
      ? JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
      : {};

    const mergedSettings = { ...existingSettings, ...settings };
    fs.writeFileSync(settingsPath, JSON.stringify(mergedSettings, null, 2));
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('get-settings', () => {
  const settingsPath = getSettingsPath();
  if (fs.existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      return settings;
    } catch (_) {
      return {};
    }
  }
  return {};
});

ipcMain.handle('save-install-dir', (event, { version = 'precu', dir }) => {
  if (!INSTALL_DIR_VERSIONS.has(version)) return false;
  const settingsPath = getSettingsPath();
  const settings = fs.existsSync(settingsPath)
    ? JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    : {};

  if (version === 'eif' || version === 'stardust') {
    // The dormant SD profile keeps its own install folder.
    settings.sdInstallDir = dir;
  } else if (version === 'precu-testcenter') {
    settings.precuTestCenterInstallDir = dir;
  } else if (version === 'cu') {
    settings.cuInstallDir = dir;
  } else {
    settings.precuInstallDir = dir;
  }

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  return true;
});

ipcMain.handle('get-install-dir', (event, version = 'precu') => {
  if (!INSTALL_DIR_VERSIONS.has(version)) return null;
  const settingsPath = getSettingsPath();
  if (!fs.existsSync(settingsPath)) return null;

  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  if (version === 'eif' || version === 'stardust') {
    // Carry a 2.2.25 Stardust folder over; the dormant SD profile has its own key.
    return settings.sdInstallDir || settings.stardustInstallDir || null;
  }
  if (version === 'precu-testcenter') return settings.precuTestCenterInstallDir || null;
  if (version === 'cu') return settings.cuInstallDir || null;
  return settings.precuInstallDir || null;
  } catch (_) {
    return null;
  }
});

ipcMain.handle('save-game-version', (event, version) => {
  const settingsPath = getSettingsPath();
  const settings = fs.existsSync(settingsPath)
    ? JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    : {};
  settings.gameVersion = version;
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
});

ipcMain.handle('get-game-version', () => {
  const settingsPath = getSettingsPath();
  if (fs.existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      return settings.gameVersion || null;
    } catch (_) { return null; }
  }
  return null;
});

ipcMain.handle('save-scan-mode', (event, mode) => {
  const settingsPath = getSettingsPath();
  const settings = fs.existsSync(settingsPath)
    ? JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    : {};
  settings.scanMode = mode;
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
});

ipcMain.handle('get-scan-mode', () => {
  const settingsPath = getSettingsPath();
  if (fs.existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      return settings.scanMode || 'quick';
    } catch (_) {
      return 'quick';
    }
  }
  return 'quick';
});

// ------------------------------
// Clear cache
// ------------------------------
ipcMain.handle('clear-cache', async () => {
  try {
    const cachePaths = [
      path.join(app.getPath('userData'), 'Cache'),
      path.join(app.getPath('userData'), 'cache'),
      path.join(app.getPath('userData'), 'GPUCache')
    ];

    let cleared = false;
    for (const cachePath of cachePaths) {
      if (fs.existsSync(cachePath)) {
        fs.rmSync(cachePath, { recursive: true, force: true });
        cleared = true;
      }
    }

    // Also drop the verified-file cache so the next scan re-reads every file —
    // this is the escape hatch for a genuinely forced recheck.
    clearVerifyCache();

    return { success: true, message: cleared ? 'Caches cleared — next scan will recheck every file' : 'Verification cache cleared' };
  } catch (error) {
    return { success: false, error: `Failed to clear cache: ${error.message}` };
  }
});

// ------------------------------
// Open logs
// ------------------------------
ipcMain.handle('open-logs', async () => {
  const logPath = path.join(app.getPath('userData'), 'logs');
  try {
    if (!fs.existsSync(logPath)) fs.mkdirSync(logPath, { recursive: true });

    const logFile = path.join(logPath, 'launcher.log');
    if (!fs.existsSync(logFile)) {
      fs.writeFileSync(logFile, `SWG Ghosts Launcher Log\nCreated: ${new Date().toISOString()}\n\n`);
    }

    shell.openPath(logFile);
    return { success: true };
  } catch (error) {
    return { success: false, error: `Failed to open logs: ${error.message}` };
  }
});

// ------------------------------
// App lifecycle
// ------------------------------

// ------------------------------
// Launcher auto-update
// ------------------------------
// Both the site feed and the GitHub release are checked, and the newest version
// wins; a stale site feed therefore cannot hide a newer GitHub release. The
// download/watchdog/fallback logic lives in updater.js so it can be exercised
// without Electron (see scripts/updater-selftest.js).
let updaterController = null;

function sendToLauncherWindow(channel, payload) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  } catch (_) {}
}

function configureAutoUpdater() {
  if (!app.isPackaged) {
    console.log('[Updater] Development build; automatic updates disabled.');
    return;
  }

  updaterController = createUpdaterController({
    autoUpdater,
    currentVersion: app.getVersion(),
    log: (message) => {
      console.log(message);
      appendLauncherDiagnostic(message.replace(/^\[updater\]\s*/, 'Updater: '));
    },
    onState: (state, previous) => {
      if (state.phase !== previous.phase) {
        if (state.phase === 'downloading') {
          sendToLauncherWindow('launcher-update-available', {
            version: state.version,
            feed: state.feedLabel
          });
        } else if (state.phase === 'ready') {
          sendToLauncherWindow('launcher-update-downloaded', {
            version: state.version,
            feed: state.feedLabel
          });
        } else if (state.phase === 'error') {
          sendToLauncherWindow('launcher-update-error', {
            message: state.error,
            feed: state.feedLabel
          });
        }
      }

      if (state.phase === 'ready' && state.error && state.error !== previous.error) {
        // Install-stage failure (e.g. the installer failed to spawn after a
        // verified download). Without this the 'ready' message stays up and
        // the failure is only in the log file.
        sendToLauncherWindow('launcher-update-error', {
          message: state.error,
          feed: state.feedLabel
        });
      }

      if (state.phase === 'downloading' && state.percent !== previous.percent) {
        sendToLauncherWindow('launcher-update-progress', {
          percent: state.percent,
          transferred: state.transferred,
          total: state.total
        });
      }

      sendToLauncherWindow('launcher-update-status', {
        phase: state.phase,
        version: state.version,
        feed: state.feedLabel,
        error: state.error
      });
    },
    noInstall: process.env.GHOSTS_UPDATER_NO_INSTALL === '1',
    stallMs: Number(process.env.GHOSTS_UPDATER_STALL_MS) || undefined,
    checkTimeoutMs: Number(process.env.GHOSTS_UPDATER_CHECK_TIMEOUT_MS) || undefined,
    // Start the launcher again once the installer finishes — the installer's own
    // relaunch left the launcher closed for players.
    armRelaunch: (installerPath) => startRelaunchWatcher({
      execPath: process.execPath,
      appExe: process.execPath,
      installerPath: installerPath || getInstallerPath(autoUpdater),
      logPath: path.join(app.getPath('userData'), 'logs', 'launcher-update-install.log'),
      log: (message) => {
        console.log(message);
        appendLauncherDiagnostic(message.replace(/^\[updater\]\s*/, 'Updater: '));
      }
    })
  });

  updaterController.init();
  updaterController.scheduleAutoChecks();
}

ipcMain.handle('check-launcher-update', async () => {
  if (!app.isPackaged) {
    return { success: false, development: true, message: 'Updates are disabled in development builds.' };
  }
  if (!updaterController) {
    return { success: false, message: 'Updater is not running yet.' };
  }
  try {
    const state = await updaterController.runCheck('manual');
    return {
      success: state.phase !== 'error',
      phase: state.phase,
      updateAvailable: state.phase === 'downloading' || state.phase === 'ready',
      ready: state.phase === 'ready',
      version: state.version,
      feed: state.feedLabel,
      message: state.error
    };
  } catch (error) {
    return { success: false, message: error.message || String(error) };
  }
});

ipcMain.handle('install-launcher-update', () => {
  if (!app.isPackaged) return { success: false, development: true };
  if (!updaterController) return { success: false, message: 'Updater is not running yet.' };
  return { success: updaterController.installNow() };
});

ipcMain.handle('launcher-update-state', () => {
  if (!updaterController) return null;
  const state = updaterController.getState();
  return {
    phase: state.phase,
    version: state.version,
    feed: state.feedLabel,
    error: state.error,
    percent: state.percent
  };
});

app.whenReady().then(() => {
  if (!singleInstanceLock) return;

  createWindow();
  configureAutoUpdater();

  const logPath = path.join(app.getPath('userData'), 'logs');
  if (!fs.existsSync(logPath)) fs.mkdirSync(logPath, { recursive: true });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Persist whatever the last scan learned before the process goes away.
app.on('will-quit', () => {
  try { saveVerifyCacheNow(); } catch (_) {}
  try { if (updaterController) updaterController.dispose(); } catch (_) {}
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// ------------------------------
// Handle errors
// ------------------------------
process.on('uncaughtException', (error) => {
  try {
    const logPath = path.join(app.getPath('userData'), 'logs', 'error.log');
    const timestamp = new Date().toISOString();
    fs.appendFileSync(logPath, `${timestamp} - Uncaught Exception: ${error.stack || error.message}\n`);
  } catch (_) {}
});

process.on('unhandledRejection', (reason) => {
  try {
    const logPath = path.join(app.getPath('userData'), 'logs', 'error.log');
    const timestamp = new Date().toISOString();
    fs.appendFileSync(logPath, `${timestamp} - Unhandled Rejection: ${reason}\n`);
  } catch (_) {}
});






