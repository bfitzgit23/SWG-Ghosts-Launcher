#!/usr/bin/env node
'use strict';

// Exercises the launcher's saved-login decisions without Electron or a network:
// main.js is loaded in a VM with Electron stubbed, and the real
// buildLaunchLogin / configureServerLogin / launch-game handler are called.
//
// The launcher offers Pre-CU and its Test Center, and both accept a session
// token. NGE is no longer a channel: a stale 'nge' value must produce no login
// at all, and the version picker must not offer it.
//
// Run with: npm run test:login

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const { resolveSavedGameVersion } = require(path.join(ROOT, 'channels'));
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ghosts-login-test-user-'));
const installDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghosts-login-test-install-'));

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}\n     ${error.message}`);
  }
}

const loginCalls = [];
const loginStub = {
  createLoginSession: async (server, username, password, timeout) => {
    loginCalls.push({ server, username, password, timeout });
    return { username, sessionId: 'TESTTOKEN123', accountId: 42 };
  }
};

const handlers = {};
const electronStub = {
  app: {
    commandLine: { appendSwitch() {} },
    requestSingleInstanceLock: () => true,
    on() {},
    whenReady: () => new Promise(() => {}),
    getPath: () => userData,
    getVersion: () => '3.0.0',
    isPackaged: false,
    quit() {}
  },
  BrowserWindow: Object.assign(function () {}, { getAllWindows: () => [] }),
  ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } },
  dialog: {},
  shell: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: () => Buffer.from('ciphertext'),
    decryptString: () => 'secret'
  }
};

const stubs = {
  electron: electronStub,
  'electron-updater': { autoUpdater: {} },
  './download': { downloadFileFromUrl: async () => ({}), HTTP_HEADERS: {} },
  './channels': require(path.join(ROOT, 'channels')),
  './machine-state': {
    ensureOptionsCfg: () => ({ created: false }),
    primaryDisplaySize: () => ({ width: 1920, height: 1080 })
  },
  './updater': {
    createUpdaterController: () => ({ init() {}, scheduleAutoChecks() {}, dispose() {} }),
    getInstallerPath: () => null
  },
  './relaunch': { startRelaunchWatcher: () => {} },
  './login': loginStub
};

const context = vm.createContext({
  require: (id) => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return require(id);
  },
  module: { exports: {} },
  exports: {},
  __dirname: ROOT,
  __filename: path.join(ROOT, 'main.js'),
  process,
  console,
  Buffer,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  URL,
  globalThis: null
});
context.globalThis = context;

const source = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8') + `
;globalThis.__api = {
  buildLaunchLogin,
  buildLoginArguments,
  configureServerLogin,
  credentialProtectionNote,
  setAccount(account) { loadAccountPassword = () => account; },
  setLaunchResult(result) { launchExecutable = async () => result; }
};
`;

vm.runInContext(source, context, { filename: 'main.js' });
const api = context.__api;

const loginAddressArgs = (args) => args.filter((arg) => /^loginServer(Port|Address)/.test(arg));
const fakeExe = path.join(installDir, 'SWGEmu.exe');

async function saveTestAccount() {
  const result = await handlers['login-account'](null, { username: 'tester', password: 'secret', version: 'precu' });
  assert.strictEqual(result.success, true, JSON.stringify(result));
}

(async () => {
  // ---- The removed NGE channel cannot produce a saved login --------------
  await saveTestAccount();
  loginCalls.length = 0;
  const nge = await api.buildLaunchLogin('nge');

  check('The old NGE channel does not create a login session', () => assert.strictEqual(loginCalls.length, 0));
  check('The old NGE channel gets no arguments and no autoLogin', () => {
    assert.deepStrictEqual(Array.from(nge.args), []);
    assert.strictEqual(nge.autoLogin, false);
    assert.strictEqual(nge.warning, null);
  });

  // ---- The launcher UI no longer offers NGE ------------------------------
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  check('The game-version picker has no NGE option', () => {
    assert.ok(!/value="nge"/.test(html), 'index.html still has an NGE radio');
    assert.ok(!/>SWG GHOSTS — NGE</.test(html), 'index.html still labels an NGE option');
  });
  check('The Pre-CU option is the selected default', () => {
    assert.ok(/value="precu"[^>]*checked/.test(html), 'Pre-CU radio is not checked');
  });
  check('A saved NGE selection comes back on Pre-CU', () => {
    assert.strictEqual(resolveSavedGameVersion('nge'), 'precu');
  });
  check('A saved Test Center selection is preserved', () => {
    assert.strictEqual(resolveSavedGameVersion('precu-testcenter'), 'precu-testcenter');
  });
  check('An unknown or missing selection falls back to Pre-CU', () => {
    assert.strictEqual(resolveSavedGameVersion(undefined), 'precu');
    assert.strictEqual(resolveSavedGameVersion('eif'), 'precu');
  });

  // ---- Pre-CU still signs in --------------------------------------------
  api.setAccount({ username: 'tester', password: 'secret' });
  loginCalls.length = 0;
  const precu = await api.buildLaunchLogin('precu');
  check('Pre-CU creates one session against the live Ghosts login', () => {
    assert.strictEqual(loginCalls.length, 1);
    assert.strictEqual(loginCalls[0].server, 'login.swg-ghosts.online:44453');
  });
  check('Pre-CU reports autoLogin and sends the token', () => {
    assert.strictEqual(precu.autoLogin, true);
    assert.strictEqual(precu.warning, null);
    assert.ok(precu.args.includes('sessionId=TESTTOKEN123'), precu.args.join(' '));
    assert.deepStrictEqual(Array.from(loginAddressArgs(precu.args)), [
      'loginServerAddress0=login.swg-ghosts.online',
      'loginServerPort0=44453'
    ]);
  });

  // ---- Test Center signs in against its own host -------------------------
  loginCalls.length = 0;
  const testCenter = await api.buildLaunchLogin('precu-testcenter');
  check('Test Center signs in against the Test Center login host', () => {
    assert.strictEqual(loginCalls[0].server, '212.28.185.14:44453');
    assert.strictEqual(testCenter.autoLogin, true);
  });

  // ---- A stale channel name cannot sign in -------------------------------
  loginCalls.length = 0;
  const signIn = await handlers['login-account'](null, { username: 'tester', password: 'secret', version: 'nge' });
  check('A stale NGE sign-in is rejected without contacting the login server', () => {
    assert.strictEqual(signIn.success, false, JSON.stringify(signIn));
    assert.ok(/not available/i.test(String(signIn.error)), String(signIn.error));
    assert.strictEqual(loginCalls.length, 0);
  });

  // ---- Configs other than Test Center are not rewritten ------------------
  const loginCfg = path.join(installDir, 'login.cfg');
  fs.writeFileSync(loginCfg, 'loginServerAddress0=old.example\r\n', 'utf8');
  const untouchedConfig = await handlers['configure-server-login'](null, { version: 'precu', dir: installDir });
  check('The configure IPC ignores channels other than Test Center', () => {
    assert.ok(untouchedConfig && untouchedConfig.changed === false, JSON.stringify(untouchedConfig));
    assert.strictEqual(fs.readFileSync(loginCfg, 'utf8'), 'loginServerAddress0=old.example\r\n');
  });

  // ---- Install-directory writes are limited to real channels --------------
  await handlers['save-install-dir'](null, { version: 'precu', dir: installDir });
  const staleSave = await handlers['save-install-dir'](null, { version: 'nge', dir: path.join(installDir, 'nge') });
  const staleRead = await handlers['get-install-dir'](null, 'nge');
  const precuRead = await handlers['get-install-dir'](null, 'precu');
  check('A stale NGE install-dir write is rejected', () => assert.strictEqual(staleSave, false));
  check('A stale NGE install-dir read returns nothing', () => assert.strictEqual(staleRead, null));
  check('The Pre-CU install directory is unchanged', () => assert.strictEqual(precuRead, installDir));

  // ---- Test Center config is still rewritten -----------------------------
  const tcConfig = await handlers['configure-server-login'](null, { version: 'precu-testcenter', dir: installDir });
  check('Test Center login config is rewritten', () => {
    assert.ok(tcConfig && tcConfig.success === true, JSON.stringify(tcConfig));
    assert.strictEqual(tcConfig.changed, true);
    assert.ok(fs.readFileSync(loginCfg, 'utf8').includes('loginServerAddress0=212.28.185.14'));
  });

  // ---- De-elevated launches cannot claim the saved login arrived ---------
  api.setAccount({ username: 'tester', password: 'secret' });
  api.setLaunchResult({ success: true, argsApplied: false, pid: null, method: 'explorer (de-elevated)' });
  const precuElevated = await handlers['launch-game'](null, fakeExe, installDir, 'precu');
  check('Elevated Pre-CU launch does not claim the token was sent', () => {
    assert.strictEqual(precuElevated.autoLogin, false);
    assert.ok(/elevated/.test(String(precuElevated.loginWarning)), String(precuElevated.loginWarning));
    assert.ok(!/saved login sent/i.test(String(precuElevated.loginWarning)), String(precuElevated.loginWarning));
  });

  // ---- Platform credential protection note -------------------------------
  check('Linux without a keyring says the saved login is lightly protected', () => {
    const note = api.credentialProtectionNote('linux', 'basic_text');
    assert.ok(/keyring/.test(String(note)), String(note));
    assert.ok(/lightly protected/.test(String(note)), String(note));
  });
  check('A real keyring and the other platforms show no note', () => {
    assert.strictEqual(api.credentialProtectionNote('linux', 'gnome_libsecret'), null);
    assert.strictEqual(api.credentialProtectionNote('darwin', 'basic_text'), null);
    assert.strictEqual(api.credentialProtectionNote('win32', null), null);
  });

  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  fs.rmSync(userData, { recursive: true, force: true });
  fs.rmSync(installDir, { recursive: true, force: true });
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error(error);
  fs.rmSync(userData, { recursive: true, force: true });
  fs.rmSync(installDir, { recursive: true, force: true });
  process.exit(1);
});
