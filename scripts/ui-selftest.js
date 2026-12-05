#!/usr/bin/env node
'use strict';

// Loads the real launcher page in an offscreen BrowserWindow and checks the
// version picker: CU must sit under the Pre-CU rows, the separate ProjectSWG
// card must be gone, a saved NGE profile must come back on Pre-CU, and a saved
// Test Center or CU choice must survive.
//
// Run with: npm run test:ui

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');

const INDEX = path.join(__dirname, '..', 'index.html');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let savedVersion = null;
let versionRequests = 0;

// Only the handlers the page calls during startup are needed.
ipcMain.handle('get-scan-mode', () => 'quick');
ipcMain.handle('get-game-version', () => {
  versionRequests++;
  return savedVersion;
});
ipcMain.handle('get-settings', () => ({}));
ipcMain.handle('get-account', () => ({ signedIn: false }));
ipcMain.handle('get-install-dir', () => null);
ipcMain.handle('ensure-projectswg-installer', () => ({ success: true, installed: false, downloaded: false, alreadyDownloaded: true, installerPath: null }));
ipcMain.handle('window:isMaximized', () => false);

function checkedVersion(win) {
  return win.webContents.executeJavaScript(
    `(() => {
      const checked = document.querySelector('input[name="game-version"]:checked');
      return checked ? checked.value : null;
    })()`
  );
}

let failures = 0;
function check(name, actual, expected) {
  if (actual === expected) {
    console.log(`ok   ${name}`);
  } else {
    failures++;
    console.log(`FAIL ${name}\n     expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      offscreen: true
    }
  });

  try {
    const cases = [
      ['nge', 'precu', 'A saved NGE profile comes back on Pre-CU'],
      ['precu-testcenter', 'precu-testcenter', 'A saved Test Center profile stays selected'],
      ['cu', 'cu', 'A saved CU profile stays selected'],
      [null, 'precu', 'A fresh profile opens on Pre-CU']
    ];

    for (const [saved, expected, label] of cases) {
      savedVersion = saved;
      versionRequests = 0;
      await win.loadFile(INDEX);
      // loadFile resolves when loading stops; wait until loadSettings has asked
      // for the saved version, then let the radio update apply.
      for (let i = 0; i < 40 && versionRequests === 0; i++) await delay(25);
      await delay(150);
      check(label, await checkedVersion(win), expected);
    }

    const radios = await win.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll('input[name="game-version"]')).map((radio) => radio.value)`
    );
    check('The picker offers Pre-CU, Test Center and CU', JSON.stringify(radios), JSON.stringify(['precu', 'precu-testcenter', 'cu']));
    check('No NGE radio remains', radios.includes('nge'), false);
    const cardGone = await win.webContents.executeJavaScript(`document.getElementById('holocore-card') === null`);
    check('The separate ProjectSWG card is gone', cardGone, true);
    const cardButtons = await win.webContents.executeJavaScript(
      `['holocore-play','holocore-browse','holocore-copy','holocore-login'].filter((id) => document.getElementById(id)).length`
    );
    check('No ProjectSWG card buttons remain', cardButtons, 0);
  } catch (error) {
    failures++;
    console.error(error);
  }

  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  app.exit(failures ? 1 : 0);
});
