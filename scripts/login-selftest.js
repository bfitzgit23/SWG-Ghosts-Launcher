#!/usr/bin/env node
'use strict';

// Exercises the launcher's saved-login decisions without Electron or a network:
// main.js is loaded in a VM with Electron stubbed, and the real
// buildLaunchLogin / configureServerLogin / launch-game handler are called.
//
// The launcher offers Pre-CU, its Test Center and CU. Pre-CU and the Test
// Center accept a session token; CU is started by the ProjectSWG launcher,
// which reads the saved account and signs in itself. NGE is no longer a channel: a stale 'nge' value must produce no
// login at all, and the version picker must not offer it.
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
  createLoginSession: async (server, username, password, timeout, clientVersion) => {
    loginCalls.push({ server, username, password, timeout, clientVersion });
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
  dgram: {
    createSocket: () => {
      const socket = {
        once: (event, callback) => {
          if (event === 'error') setImmediate(() => callback(new Error('EADDRINUSE')));
          return socket;
        },
        bind: () => {},
        close: () => {}
      };
      return socket;
    }
  },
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
  launchCalls: [],
  buildLaunchLogin,
  buildLoginArguments,
  configureServerLogin,
  credentialProtectionNote,
  setAccount(account) { loadAccountPassword = () => account; },
  configureProjectSwgSettings,
  setLaunchResult(result) {
    const calls = this.launchCalls;
    launchExecutable = async (exePath, args) => {
      calls.push({ exePath, args });
      return result;
    };
  }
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
  check('A saved CU selection is preserved', () => {
    assert.strictEqual(resolveSavedGameVersion('cu'), 'cu');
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
    assert.ok(precu.args.includes('loginClientPassword=TESTTOKEN123'), precu.args.join(' '));
    assert.ok(
      precu.args.indexOf('sessionId=TESTTOKEN123') < precu.args.indexOf('Station'),
      'the sessionId must be a ClientGame setting, not an argument after Station'
    );
    assert.ok(
      precu.args.indexOf('loginClientPassword=TESTTOKEN123') < precu.args.indexOf('Station'),
      'loginClientPassword must be a ClientGame setting, not an argument after Station'
    );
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
  // ---- CU hands off to the ProjectSWG launcher, not the SWGEmu login -----
  api.setAccount({ username: 'tester', password: 'secret' });
  loginCalls.length = 0;
  const cu = await api.buildLaunchLogin('cu');
  check('CU does not create a client login session', () => {
    assert.strictEqual(loginCalls.length, 0);
  });
  check('CU gets no client arguments and no autoLogin', () => {
    assert.deepStrictEqual(Array.from(cu.args), []);
    assert.strictEqual(cu.autoLogin, false);
    assert.strictEqual(cu.warning, null);
  });

  // ---- CU saves the account for the ProjectSWG launcher ------------------
  loginCalls.length = 0;
  const cuSignIn = await handlers['login-account'](null, { username: 'tester', password: 'secret', version: 'cu' });
  check('CU sign-in saves the account without contacting the login server', () => {
    assert.strictEqual(cuSignIn.success, true, JSON.stringify(cuSignIn));
    assert.ok(/ProjectSWG launcher/i.test(String(cuSignIn.note)), String(cuSignIn.note));
    assert.strictEqual(loginCalls.length, 0);
  });

  // ---- CU Play starts the ProjectSWG launcher, not SwgClient_r.exe -------
  const launcherExe = path.join(installDir, 'ProjectSWG.exe');
  fs.writeFileSync(launcherExe, '');
  fs.writeFileSync(
    path.join(userData, 'settings.json'),
    JSON.stringify({ projectSwgLauncherPath: launcherExe }, null, 2)
  );
  // A ProjectSWG launch that already saved its own login (possibly a different
  // CU password) must keep it; only a missing entry is seeded from Ghosts.
  fs.mkdirSync(path.join(userData, 'ProjectSWG'), { recursive: true });
  fs.writeFileSync(
    path.join(userData, 'ProjectSWG', 'settings.json'),
    JSON.stringify({
      login: { authentications: { local: { username: 'holocore-player', password: 'cu-secret' } } }
    }, null, 2)
  );
  api.setAccount({ username: 'tester', password: 'secret' });
  api.setLaunchResult({ success: true, argsApplied: true, pid: 1, method: 'CreateProcess' });
  api.launchCalls.length = 0;
  await handlers['launch-game'](null, null, null, 'cu');
  const preserved = JSON.parse(
    fs.readFileSync(path.join(userData, 'ProjectSWG', 'settings.json'), 'utf8')
  );
  check('CU Play preserves an existing ProjectSWG saved login', () => {
    assert.deepStrictEqual(preserved.login.authentications.local, {
      username: 'holocore-player',
      password: 'cu-secret'
    });
  });
  fs.rmSync(path.join(userData, 'ProjectSWG', 'settings.json'), { force: true });

  api.setAccount({ username: 'tester', password: 'secret' });
  api.setLaunchResult({ success: true, argsApplied: true, pid: 1, method: 'CreateProcess' });
  api.launchCalls.length = 0;
  const cuLaunch = await handlers['launch-game'](null, null, null, 'cu');
  check('CU Play starts the ProjectSWG launcher instead of the client', () => {
    assert.ok(cuLaunch && cuLaunch.success === true, JSON.stringify(cuLaunch));
    assert.strictEqual(cuLaunch.projectSwgLauncher, true);
    assert.strictEqual(cuLaunch.launcher, launcherExe);
    assert.strictEqual(api.launchCalls.length, 1);
    assert.strictEqual(api.launchCalls[0].exePath, launcherExe);
  });
  const projectSwgSettings = JSON.parse(
    fs.readFileSync(path.join(userData, 'ProjectSWG', 'settings.json'), 'utf8')
  );
  check('CU Play points the ProjectSWG launcher at Ghosts-Holocore', () => {
    assert.strictEqual(projectSwgSettings.login.local_server.url, 'ws://169.58.32.19:44463/game');
    assert.strictEqual(projectSwgSettings.login.local_server.authentication_source, 'local');
    assert.strictEqual(projectSwgSettings.login.last_selected_server, 'local');
    assert.deepStrictEqual(projectSwgSettings.login.authentications.local, {
      username: 'tester',
      password: 'secret'
    });
  });
  check('CU Play gives a fresh install a default ProjectSWG client folder', () => {
    assert.strictEqual(projectSwgSettings.update.local_path, path.join(userData, 'ProjectSWG'));
    assert.ok(fs.statSync(path.join(userData, 'ProjectSWG', 'CU')).isDirectory());
  });

  // ---- CU Play without a saved login must not open the launcher blank ----
  api.setAccount(null);
  api.launchCalls.length = 0;
  const noAccount = await handlers['launch-game'](null, null, null, 'cu');
  check('CU Play without a saved login asks for it instead of opening the launcher', () => {
    assert.strictEqual(noAccount.success, false, JSON.stringify(noAccount));
    assert.ok(/save your Ghosts login/i.test(String(noAccount.error)), String(noAccount.error));
    assert.strictEqual(api.launchCalls.length, 0);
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
  const cuSave = await handlers['save-install-dir'](null, { version: 'cu', dir: installDir });
  const cuRead = await handlers['get-install-dir'](null, 'cu');
  check('The CU install directory round-trips', () => {
    assert.strictEqual(cuSave, true);
    assert.strictEqual(cuRead, installDir);
  });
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
  // ---- A Pre-CU launch prefills the client's own login name --------------
  api.setAccount({ username: 'tester', password: 'secret' });
  api.setLaunchResult({ success: true, argsApplied: true, pid: 1, method: 'CreateProcess' });
  api.launchCalls.length = 0;
  const tcLaunch = await handlers['launch-game'](null, fakeExe, installDir, 'precu-testcenter');
  check('Test Center launch prefills the saved username in the client config', () => {
    assert.ok(tcLaunch && tcLaunch.success === true, JSON.stringify(tcLaunch));
    assert.ok(fs.readFileSync(loginCfg, 'utf8').includes('loginClientID=tester'));
  });

  // ---- CU direct launch uses the local forwarder when it exists ----------
  const directRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ghosts-login-test-direct-'));
  const directCu = path.join(directRoot, 'CU');
  fs.mkdirSync(path.join(directRoot, 'holocore-forwarder'), { recursive: true });
  fs.mkdirSync(directCu, { recursive: true });
  fs.writeFileSync(path.join(directRoot, 'holocore-forwarder', 'start-forwarder.vbs'), '');
  fs.writeFileSync(path.join(directCu, 'SwgClient_r.exe'), '');
  fs.writeFileSync(path.join(directCu, 'login.cfg'), '[ClientGame]\r\nloginServerAddress0=old\r\n', 'utf8');
  // Seed the downloaded installer so CU Play does not reach the network. On
  // Linux the installer is what Play must start (through the Wine runner);
  // shell.openPath() is refused by KDE with "launching executables is not
  // allowed in this context".
  const directInstaller = path.join(userData, 'ProjectSWG-2.1.2.exe');
  fs.writeFileSync(directInstaller, '');
  fs.writeFileSync(
    path.join(userData, 'settings.json'),
    JSON.stringify({
      cuInstallDir: directCu,
      projectSwgInstallerPath: directInstaller,
      projectSwgInstallerDownloaded: true
    }, null, 2)
  );
  api.setAccount({ username: 'tester', password: 'secret' });
  api.setLaunchResult({ success: true, argsApplied: true, pid: 1, method: 'CreateProcess' });
  api.launchCalls.length = 0;
  const directLaunch = await handlers['launch-game'](null, null, null, 'cu');
  // The forwarder is a Windows VBScript started with wscript.exe, so the direct
  // launch exists on Windows only. Elsewhere CU Play must take the ProjectSWG
  // launcher path instead of claiming a client launch it cannot make.
  if (process.platform === 'win32') {
    check('CU Play starts the client directly when the local forwarder exists', () => {
      assert.ok(directLaunch && directLaunch.success === true, JSON.stringify(directLaunch));
      assert.strictEqual(directLaunch.cuDirect, true);
      assert.strictEqual(directLaunch.projectSwgLauncher, false);
      assert.strictEqual(api.launchCalls.length, 1);
      assert.strictEqual(api.launchCalls[0].exePath, path.join(directCu, 'SwgClient_r.exe'));
      assert.ok(api.launchCalls[0].args.includes('loginServerPort0=44453'), JSON.stringify(api.launchCalls[0].args));
    });
    check('CU direct launch points login.cfg at the local forwarder', () => {
      const directCfg = fs.readFileSync(path.join(directCu, 'login.cfg'), 'utf8');
      assert.ok(directCfg.includes('loginServerAddress0=127.0.0.1'), directCfg);
      assert.ok(directCfg.includes('loginServerPort0=44453'), directCfg);
    });
  } else {
    check('CU Play does not take the Windows-only direct launch here', () => {
      assert.ok(directLaunch, 'no launch result');
      assert.notStrictEqual(directLaunch.cuDirect, true, JSON.stringify(directLaunch));
    });
    check('CU Play starts the installer through the Wine runner, not shell.openPath', () => {
      assert.strictEqual(api.launchCalls.length, 1, JSON.stringify(api.launchCalls));
      assert.strictEqual(api.launchCalls[0].exePath, directInstaller);
      assert.ok(/running through/i.test(String(directLaunch.error)), String(directLaunch.error));
    });
  }
  fs.rmSync(path.join(userData, 'settings.json'), { force: true });

  // ---- CU leaves its client login config to the ProjectSWG launcher ------
  const cuConfig = await handlers['configure-server-login'](null, { version: 'cu', dir: installDir });
  const cuCfg = fs.readFileSync(loginCfg, 'utf8');
  check('CU does not rewrite the client login config', () => {
    assert.ok(cuConfig && cuConfig.success === true, JSON.stringify(cuConfig));
    assert.strictEqual(cuConfig.changed, false);
    assert.ok(!cuCfg.includes('169.58.32.19'), cuCfg);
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
