// renderer.js - SWG Ghosts Launcher (Renderer Process)

const { ipcRenderer } = require('electron');
const fs = require('fs');
const path = require('path');
const { resolveSavedGameVersion } = require('./channels');

window.addEventListener('DOMContentLoaded', () => {
  // DOM Elements
  const closeButton = document.getElementById('close-button');
  const minimizeButton = document.getElementById('minimize-button');
  const maximizeButton = document.getElementById('maximize-button');

  // The launcher is a fixed panel: the only scrollable part is the right-hand
  // column, so the wheel used to do nothing over the rest of the window.
  // Forward it to that column wherever the pointer is.
  const sideColumn = document.querySelector('.side-buttons');
  window.addEventListener('wheel', (event) => {
    if (!sideColumn || sideColumn.scrollHeight <= sideColumn.clientHeight) return;
    if (event.target instanceof Element && event.target.closest('.side-buttons')) return;
    // The settings modal scrolls itself; do not move the column behind it.
    if (event.target instanceof Element && event.target.closest('.settings-modal, .modal-overlay')) return;
    const before = sideColumn.scrollTop;
    sideColumn.scrollTop = before + event.deltaY;
    if (sideColumn.scrollTop !== before) event.preventDefault();
  }, { passive: false });

  const playButton = document.getElementById('play-button');
  const quickScanButton = document.getElementById('quick-scan');
  const fullScanButton = document.getElementById('full-scan');
  const clientSetupButton = document.getElementById('client-setup');
  const installLocationButton = document.getElementById('install-location');
  const gameVersionRadios = Array.from(document.querySelectorAll('input[name="game-version"]'));
  function selectedGameVersion() {
    const checked = gameVersionRadios.find(r => r.checked);
    return checked ? checked.value : 'precu';
  }
  const currentVersionElement = document.getElementById('current-version');
  const settingsButton = document.getElementById('settings-button');
  const pauseButton = document.getElementById('pause-button');
  const installUpdateButton = document.getElementById('install-update');
  const clearCacheButton = document.getElementById('clear-cache');
  const viewLogsButton = document.getElementById('view-logs');
  const donateButton = document.getElementById('donate-button');
  const accountForm = document.getElementById('account-form');
  const accountSaved = document.getElementById('account-saved');
  const accountName = document.getElementById('account-name');
  const accountUsername = document.getElementById('account-username');
  const accountPassword = document.getElementById('account-password');
  const accountSignIn = document.getElementById('account-signin');
  const accountSignOut = document.getElementById('account-signout');
  const accountStatus = document.getElementById('account-status');
  const accountProtection = document.getElementById('account-protection');

  const currentDirectoryElement = document.getElementById('current-directory');
  const totalProgressBar = document.getElementById('total-progress');
  const fileProgressBar = document.getElementById('file-progress');
  const totalStatusElement = document.getElementById('total-status');
  const statusElement = document.getElementById('status');
  const downloadSpeedElement = document.getElementById('download-speed');

  // Settings Modal Elements
  const modalOverlay = document.getElementById('modal-overlay');
  const settingsModal = document.getElementById('settings-modal');
  const settingsCloseButton = document.getElementById('settings-close');
  const scanModeSelect = document.getElementById('scan-mode-select');
  const autoLaunchCheckbox = document.getElementById('auto-launch-checkbox');
  const autoUpdateCheckbox = document.getElementById('auto-update-checkbox');
  const minimizeToTrayCheckbox = document.getElementById('minimize-to-tray-checkbox');
  const timeoutInput = document.getElementById('timeout-input');
  const saveSettingsButton = document.getElementById('save-settings');

  // Wine / Proton settings (Linux and macOS builds)
  const wineRunnerSelect = document.getElementById('wine-runner-select');
  const wineRunnerInput = document.getElementById('wine-runner-input');
  const wineRunnerCustomRow = document.getElementById('wine-runner-custom-row');
  const wineRunnerBrowse = document.getElementById('wine-runner-browse');
  const winePrefixInput = document.getElementById('wine-prefix-input');
  const winePrefixBrowse = document.getElementById('wine-prefix-browse');
  const wineArchSelect = document.getElementById('wine-arch-select');
  const gameArgumentsInput = document.getElementById('game-arguments-input');
  const forceWineD3DCheckbox = document.getElementById('force-wined3d-checkbox');

  const isWindowsHost = typeof process !== 'undefined' && process.platform === 'win32';
  if (isWindowsHost) {
    document.querySelectorAll('.wine-only').forEach((element) => {
      element.style.display = 'none';
    });
  }

  // State
  let isScanning = false;
  let isPaused = false;
  let accountBusy = false;
  let installDir = null;
  let gameVersion = 'precu';
  let savedWineRunner = '';
  let lastDownloadUpdate = Date.now();
  let lastDownloadBytes = 0;

  // ------------------------------
  // Helpers
  // ------------------------------
  function updateStatus(text) {
    statusElement.textContent = text;
    console.log(`[Status] ${text}`);
  }

  function updateProgress(current, total, type = 'total') {
    if (!total || total <= 0) return;
    const percentage = (current / total) * 100;

    if (type === 'total') {
      totalProgressBar.style.width = `${percentage}%`;
      totalStatusElement.textContent = `${current}/${total} files`;
    } else {
      fileProgressBar.style.width = `${percentage}%`;
    }
  }

  function updateDownloadSpeed(bytesSoFar) {
    const now = Date.now();
    const timeDiff = (now - lastDownloadUpdate) / 1000;

    if (timeDiff >= 1) {
      // A retried segment rolls its byte count back, so never show negative speed.
      const bytesDiff = Math.max(0, bytesSoFar - lastDownloadBytes);
      const speed = bytesDiff / timeDiff;

      let speedText;
      if (speed >= 1048576) speedText = `${(speed / 1048576).toFixed(2)} MB/s`;
      else if (speed >= 1024) speedText = `${(speed / 1024).toFixed(2)} KB/s`;
      else speedText = `${speed.toFixed(0)} B/s`;

      downloadSpeedElement.textContent = `Download speed: ${speedText}`;
      lastDownloadUpdate = now;
      lastDownloadBytes = bytesSoFar;
    }
  }

  // ------------------------------
  // Window Controls
  // ------------------------------
  async function refreshMaximizeIcon() {
    try {
      const isMax = await ipcRenderer.invoke('window:isMaximized');
      maximizeButton.textContent = isMax ? '❐' : '▢';
    } catch (_) {}
  }

  closeButton.addEventListener('click', async () => {
    await ipcRenderer.invoke('window:close');
  });

  minimizeButton.addEventListener('click', async () => {
    await ipcRenderer.invoke('window:minimize');
  });

  maximizeButton.addEventListener('click', async () => {
    await ipcRenderer.invoke('window:maximizeToggle');
    await refreshMaximizeIcon();
  });

  // (Main handles F11 already; keeping this is harmless)
  window.addEventListener('keydown', async (e) => {
    if (e.key === 'F11') {
      e.preventDefault();
      await ipcRenderer.invoke('window:toggleFullscreen');
    }
  });

  // ------------------------------
  // Settings Modal
  // ------------------------------
  function openSettingsModal() {
    modalOverlay.style.display = 'block';
    settingsModal.style.display = 'block';
    // The runner list walks PATH and the usual Steam/Bottles/Lutris folders, so
    // only build it when the panel is actually opened.
    loadSettings().then(() => populateWineRunners(savedWineRunner));
  }

  function closeSettingsModal() {
    modalOverlay.style.display = 'none';
    settingsModal.style.display = 'none';
  }

  settingsButton.addEventListener('click', openSettingsModal);
  settingsCloseButton.addEventListener('click', closeSettingsModal);
  modalOverlay.addEventListener('click', closeSettingsModal);
  settingsModal.addEventListener('click', (e) => e.stopPropagation());

  async function loadSettings() {
    try {
      if (scanModeSelect) {
        const scanMode = await ipcRenderer.invoke('get-scan-mode');
        scanModeSelect.value = scanMode || 'quick';
      }

      const savedVersion = await ipcRenderer.invoke('get-game-version');
      if (savedVersion) {
        // Old profiles may name channels this launcher no longer offers;
        // those come back on Pre-CU rather than leaving no version selected.
        const wanted = resolveSavedGameVersion(savedVersion);
        const radio = gameVersionRadios.find(r => r.value === wanted);
        if (radio) radio.checked = true;
      }

      const settings = await ipcRenderer.invoke('get-settings');
      if (settings) {
        autoLaunchCheckbox.checked = settings.autoLaunch || false;
        autoUpdateCheckbox.checked = settings.autoUpdate || false;
        minimizeToTrayCheckbox.checked = settings.minimizeToTray || false;
        timeoutInput.value = settings.timeout || 30;

        savedWineRunner = typeof settings.wineRunner === 'string' ? settings.wineRunner : '';
        if (!isWindowsHost) {
          if (winePrefixInput) winePrefixInput.value = settings.winePrefix || '';
          if (wineArchSelect) wineArchSelect.value = settings.wineArch === 'win64' ? 'win64' : 'win32';
          if (forceWineD3DCheckbox) forceWineD3DCheckbox.checked = settings.forceWineD3D !== false;
        }
        if (gameArgumentsInput) gameArgumentsInput.value = settings.gameArguments || '';
      }
    } catch (error) {
      console.error('Failed to load settings:', error);
    }
  }

  // Fill the runner dropdown with detected Wine/Proton builds. The saved value
  // wins: if it is not in the list (a removed build or a custom path) the custom
  // row is shown so the path is not silently dropped.
  async function populateWineRunners(savedRunner) {
    if (!wineRunnerSelect || isWindowsHost) return;

    let runners = [];
    try {
      const info = await ipcRenderer.invoke('list-wine-runners');
      if (info && Array.isArray(info.runners)) runners = info.runners;
    } catch (error) {
      console.error('Failed to list Wine runners:', error);
    }

    while (wineRunnerSelect.options.length > 1) wineRunnerSelect.remove(1);

    const customOption = document.createElement('option');
    customOption.value = '__custom__';
    customOption.textContent = 'Custom runner…';
    wineRunnerSelect.appendChild(customOption);

    for (const runner of runners) {
      const option = document.createElement('option');
      option.value = runner.path;
      option.textContent = `${runner.label} — ${runner.path}`;
      wineRunnerSelect.appendChild(option);
    }

    const saved = String(savedRunner || '');
    const known = runners.some((runner) => runner.path === saved);

    if (saved && !known) {
      wineRunnerSelect.value = '__custom__';
      if (wineRunnerInput) wineRunnerInput.value = saved;
      if (wineRunnerCustomRow) wineRunnerCustomRow.style.display = 'flex';
    } else {
      wineRunnerSelect.value = saved || '';
      if (wineRunnerInput) wineRunnerInput.value = '';
      if (wineRunnerCustomRow) wineRunnerCustomRow.style.display = 'none';
    }
  }

  if (wineRunnerSelect) {
    wineRunnerSelect.addEventListener('change', () => {
      const custom = wineRunnerSelect.value === '__custom__';
      if (wineRunnerCustomRow) wineRunnerCustomRow.style.display = custom ? 'flex' : 'none';
      if (!custom && wineRunnerInput) wineRunnerInput.value = '';
      if (custom && wineRunnerInput) wineRunnerInput.focus();
    });
  }

  if (wineRunnerBrowse) {
    wineRunnerBrowse.addEventListener('click', async () => {
      try {
        const selected = await ipcRenderer.invoke('select-wine-runner');
        if (!selected) return;
        if (wineRunnerSelect) wineRunnerSelect.value = '__custom__';
        if (wineRunnerInput) wineRunnerInput.value = selected;
        if (wineRunnerCustomRow) wineRunnerCustomRow.style.display = 'flex';
      } catch (error) {
        updateStatus(`Could not select a runner: ${error.message}`);
      }
    });
  }

  if (winePrefixBrowse) {
    winePrefixBrowse.addEventListener('click', async () => {
      try {
        const selected = await ipcRenderer.invoke('select-wine-prefix');
        if (selected && winePrefixInput) winePrefixInput.value = selected;
      } catch (error) {
        updateStatus(`Could not select a prefix: ${error.message}`);
      }
    });
  }

  async function saveSettings() {
    try {
      const customRunner = wineRunnerSelect && wineRunnerSelect.value === '__custom__';
      const runnerValue = isWindowsHost || !wineRunnerSelect
        ? ''
        : (customRunner
          ? String((wineRunnerInput && wineRunnerInput.value) || '').trim()
          : wineRunnerSelect.value);

      const settings = {
        scanMode: scanModeSelect ? scanModeSelect.value : 'quick',
        autoLaunch: autoLaunchCheckbox.checked,
        autoUpdate: autoUpdateCheckbox.checked,
        minimizeToTray: minimizeToTrayCheckbox.checked,
        timeout: parseInt(timeoutInput.value, 10) || 30,
        gameArguments: gameArgumentsInput ? gameArgumentsInput.value : ''
      };

      if (!isWindowsHost) {
        settings.wineRunner = runnerValue;
        settings.winePrefix = winePrefixInput ? winePrefixInput.value.trim() : '';
        settings.wineArch = wineArchSelect && wineArchSelect.value === 'win64' ? 'win64' : 'win32';
        settings.forceWineD3D = forceWineD3DCheckbox ? forceWineD3DCheckbox.checked : true;

        savedWineRunner = runnerValue;
      }

      await ipcRenderer.invoke('save-settings', settings);
      closeSettingsModal();
    } catch (error) {
      updateStatus(`Failed to save settings: ${error.message}`);
    }
  }

  saveSettingsButton.addEventListener('click', saveSettings);

  // ------------------------------
  // Saved Ghosts login
  // ------------------------------
  function setAccountStatus(text, isError = false) {
    if (!accountStatus) return;
    accountStatus.textContent = text || '';
    accountStatus.classList.toggle('account-error', Boolean(isError));
  }

  function renderAccount(account) {
    if (!accountForm || !accountSaved) return;
    const signedIn = Boolean(account && account.signedIn);
    accountForm.style.display = signedIn ? 'none' : '';
    accountSaved.style.display = signedIn ? '' : 'none';
    if (accountName) accountName.textContent = (account && account.username) || '';
    if (accountProtection) {
      const note = signedIn && account && account.protectionNote ? account.protectionNote : '';
      accountProtection.textContent = note;
      accountProtection.style.display = note ? '' : 'none';
    }
    if (!signedIn && account && account.username && accountUsername && !accountUsername.value) {
      accountUsername.value = account.username;
    }
    if (signedIn) setAccountStatus('');
    if (account && account.error) setAccountStatus(account.error, true);
  }

  async function refreshAccount() {
    try {
      const account = await ipcRenderer.invoke('get-account');
      renderAccount(account || { signedIn: false });
    } catch (error) {
      setAccountStatus('Could not read the saved login.', true);
    }
  }

  if (accountForm) {
    accountForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (accountBusy) return;

      const username = accountUsername ? accountUsername.value.trim() : '';
      const password = accountPassword ? accountPassword.value : '';
      if (!username || !password) {
        setAccountStatus('Enter your username and password.', true);
        return;
      }

      accountBusy = true;
      if (accountSignIn) {
        accountSignIn.disabled = true;
        accountSignIn.textContent = 'SIGNING IN...';
      }
      setAccountStatus('Authenticating with the Ghosts login server...');

      try {
        const result = await ipcRenderer.invoke('login-account', {
          username,
          password,
          version: selectedGameVersion()
        });
        if (result && result.success) {
          if (accountPassword) accountPassword.value = '';
          await refreshAccount();
          setAccountStatus('Saved login — Pre-CU and Test Center will launch signed in.');
        } else {
          setAccountStatus((result && result.error) || 'Sign-in failed. Please try again.', true);
        }
      } catch (error) {
        setAccountStatus(`Sign-in failed: ${describeIpcError(error)}`, true);
      } finally {
        accountBusy = false;
        if (accountSignIn) {
          accountSignIn.disabled = false;
          accountSignIn.textContent = 'SIGN IN';
        }
        if (accountPassword) accountPassword.value = '';
      }
    });
  }

  if (accountSignOut) {
    accountSignOut.addEventListener('click', async () => {
      if (accountBusy) return;
      accountBusy = true;
      try {
        const result = await ipcRenderer.invoke('remove-account');
        if (result && result.success === false) {
          throw new Error(result.error || 'Could not remove the saved login.');
        }
        if (accountUsername) accountUsername.value = '';
        if (accountPassword) accountPassword.value = '';
        setAccountStatus('Saved login removed.');
        await refreshAccount();
      } catch (error) {
        setAccountStatus(`Could not remove the saved login: ${describeIpcError(error)}`, true);
      } finally {
        accountBusy = false;
      }
    });
  }

  // ------------------------------
  // Install Directory / Game Version
  // ------------------------------
  function versionLabel(version) {
    // eif/stardust are the dormant SD (Stardust) profile, kept so an old saved
    // install still resolves; the launcher only offers the Pre-CU channels.
    if (version === 'eif' || version === 'stardust') return 'SD';
    if (version === 'cu') return 'CU (HOLOCORE)';
    return version === 'precu-testcenter' ? 'PRE-CU TEST CENTER' : 'PRE-CU';
  }

  function versionValidExe(lowerName) {
    // Pre-CU channels run SWGEmu.exe; CU runs the ProjectSWG client. SD never
    // reaches this: it has no executable picker.
    return lowerName === 'swgemu.exe' || lowerName === 'swgclient_r.exe';
  }

  function versionExeSettingKey(version) {
    if (version === 'cu') return 'cuExecutable';
    return version === 'precu-testcenter' ? 'precuTestCenterExecutable' : 'precuExecutable';
  }

  async function loadVersionInstallDir() {
    gameVersion = selectedGameVersion();

    // Never carry another profile's install path into this profile.
    installDir = null;
    currentDirectoryElement.textContent = `Loading ${versionLabel(gameVersion)} install location...`;

    installDir = await ipcRenderer.invoke('get-install-dir', gameVersion);
    currentVersionElement.textContent = `Version: ${versionLabel(gameVersion)}`;

    if (installDir) {
      currentDirectoryElement.textContent = installDir;
      updateStatus(`${versionLabel(gameVersion)} install directory: ${installDir}`);
    } else if (gameVersion === 'cu') {
      currentDirectoryElement.textContent = 'CU client — managed by the ProjectSWG launcher';
      updateStatus('CU Play starts the ProjectSWG launcher; no client folder is needed here.');
    } else {
      currentDirectoryElement.textContent = `No ${versionLabel(gameVersion)} install directory set`;
      updateStatus(`Set a ${versionLabel(gameVersion)} installation directory`);
    }

    // Also runs when CU is already the saved version at startup, so the
    // one-time installer bootstrap does not depend on clicking the radio.
    await ensureCuLauncher();
  }

  async function ensureCuLauncher() {
    if (gameVersion !== 'cu') return;
    updateStatus('CU selected — checking for the ProjectSWG launcher...');
    try {
      const installer = await ipcRenderer.invoke('ensure-projectswg-installer');
      // The player may have switched channels while the download was running.
      if (gameVersion !== 'cu') return;
      if (installer && installer.installed) {
        updateStatus('ProjectSWG launcher found — press Play.');
      } else if (installer && installer.downloaded) {
        updateStatus(isWindowsHost
          ? 'ProjectSWG launcher installer downloaded (one time) — run it to install, then press Play.'
          : 'ProjectSWG launcher installer downloaded (one time) — press Play to run it through Wine, then press Play again.');
      } else if (installer && installer.alreadyDownloaded) {
        updateStatus(installer.installerPath
          ? (isWindowsHost
            ? 'ProjectSWG launcher installer was already downloaded — run it once, then press Play.'
            : 'ProjectSWG launcher installer was already downloaded — press Play to run it through Wine once.')
          : 'The ProjectSWG launcher installer was already downloaded once and is no longer in Downloads; select ProjectSWG.exe when Play asks for it, or download it again.');
      } else if (installer && installer.success === false) {
        updateStatus(`Could not download the ProjectSWG launcher: ${installer.error || 'unknown error'}`);
      }
    } catch (error) {
      updateStatus(`Could not check the ProjectSWG launcher: ${describeIpcError(error)}`);
    }
  }

  async function showInstallLocationDialog() {
    try {
      const selectedDir = await ipcRenderer.invoke('select-directory');
      if (selectedDir) {
        installDir = selectedDir;
        currentDirectoryElement.textContent = installDir;
        await ipcRenderer.invoke('save-install-dir', {
          version: gameVersion,
          dir: installDir
        });
        updateStatus(`${versionLabel(gameVersion)} install directory set: ${installDir}`);
      }
    } catch (error) {
      updateStatus(`Error selecting directory: ${error.message}`);
    }
  }

  gameVersionRadios.forEach(radio => radio.addEventListener('change', async () => {
    if (!radio.checked) return;
    await ipcRenderer.invoke('save-game-version', radio.value);
    installDir = null;
    await loadVersionInstallDir();
  }));
  installLocationButton.addEventListener('click', showInstallLocationDialog);

  // ------------------------------
  // Launcher auto-update notifications
  // ------------------------------
  ipcRenderer.on('launcher-update-available', (_event, info) => {
    updateStatus(`Launcher update ${info.version} downloading from ${info.feed || 'the update feed'}...`);
  });

  ipcRenderer.on('launcher-update-progress', (_event, info) => {
    const percent = Math.round(info.percent || 0);
    updateStatus(`Downloading launcher update... ${percent}%`);
  });

  // The install button is the explicit install path: the update used to rely
  // solely on install-on-close, which left users stuck when that silently
  // failed. It only shows while a verified update is ready to install.
  function refreshInstallButton(phase, version) {
    if (!installUpdateButton) return;
    if (phase === 'ready') {
      installUpdateButton.textContent = version ? `RESTART & INSTALL ${version}` : 'RESTART & INSTALL';
      installUpdateButton.style.display = '';
    } else {
      installUpdateButton.style.display = 'none';
    }
  }

  if (installUpdateButton) installUpdateButton.addEventListener('click', async () => {
    updateStatus('Installing launcher update — the launcher will close and restart...');
    try {
      const result = await ipcRenderer.invoke('install-launcher-update');
      if (!result || !result.success) {
        updateStatus(`Update install didn't start: ${(result && result.message) || 'no verified update ready'}`);
      }
    } catch (error) {
      updateStatus(`Update install didn't start: ${error.message}`);
    }
  });

  ipcRenderer.on('launcher-update-downloaded', (_event, info) => {
    refreshInstallButton('ready', info.version);
    updateStatus(`Launcher update ${info.version} ready — press RESTART & INSTALL, or it will install when the launcher closes.`);
  });

  ipcRenderer.on('launcher-update-status', (_event, info) => {
    if (info && info.phase !== 'ready') refreshInstallButton(info.phase);
  });

  ipcRenderer.on('launcher-update-error', (_event, info) => {
    // Every feed failed (or none answered). Say so instead of sitting silently.
    updateStatus(`Launcher update check failed (${info.feed || 'update feed'}): ${info.message || 'unknown error'}`);
  });

  ipcRenderer.on('projectswg-installer-progress', (_event, info) => {
    if (gameVersion !== 'cu') return;
    const percent = info && info.total ? Math.round((info.downloaded / info.total) * 100) : null;
    updateStatus(percent === null
      ? 'Downloading the ProjectSWG launcher installer (one time)...'
      : `Downloading the ProjectSWG launcher installer (one time)... ${percent}%`);
  });

  // ------------------------------
  // Play button
  // ------------------------------
  playButton.addEventListener('click', async () => {
    // CU is started by the ProjectSWG launcher, which owns the client, its
    // login and its forwarder. Launching SwgClient_r.exe here is what makes
    // the CU client show "Failed to Log In".
    if (gameVersion === 'cu') {
      try {
        updateStatus('Starting the ProjectSWG launcher for CU (Holocore)...');
        const result = await ipcRenderer.invoke('launch-game', null, null, 'cu');
        if (!result || !result.success) {
          updateStatus((result && result.error) || 'The ProjectSWG launcher did not start.');
          return;
        }
        updateStatus('ProjectSWG launcher opened with your saved Ghosts login — press Play there to start CU.');
      } catch (error) {
        updateStatus(`CU launch failed: ${error.message}`);
      }
      return;
    }

    if (!installDir) {
      updateStatus(`Please set the ${versionLabel(gameVersion)} install location first`);
      await showInstallLocationDialog();
      if (!installDir) return;
    }

    try {
      updateStatus(`Checking ${versionLabel(gameVersion)} installation...`);

      let diagnostic = await ipcRenderer.invoke('check-installation', {
        version: gameVersion,
        dir: installDir
      });

      // Other channels keep the pre-existing repair path: when their exe is not
      // found, the player can point at it and the path is remembered. SD has no
      // such path - it resolves SWGEmu.exe itself and returns below.
      if (!diagnostic.ok) {
        updateStatus(diagnostic.message || diagnostic.error || 'Game executable not found.');

        // The SD channel has no executable picker: Play either finds the
        // Stardust client's own exe or the client is not installed yet. A real
        // error (missing folder, permissions) is kept instead of a scan hint.
        if (gameVersion === 'eif') {
          updateStatus(diagnostic.error || `${versionLabel(gameVersion)} is not installed in this folder yet — press QUICK SCAN to download the Stardust client, then press Play.`);
          return;
        }

        const ok = confirm(
          `${diagnostic.expected || 'Game executable'} was not found in this installation directory.\n\n` +
          `Would you like to select the executable manually?`
        );
        if (!ok) return;

        const picked = await ipcRenderer.invoke('select-file');
        if (!picked) return;

        const pickedDir = path.dirname(picked);
        const pickedName = path.basename(picked).toLowerCase();

        const valid = versionValidExe(pickedName);

        if (!valid) {
          updateStatus(`Please select a client .exe (for example SWGEmu.exe or SwgClient_r.exe) for the ${versionLabel(gameVersion)} client.`);
          return;
        }

        installDir = pickedDir;
        currentDirectoryElement.textContent = installDir;

        await ipcRenderer.invoke('save-install-dir', {
          version: gameVersion,
          dir: installDir
        });
        await ipcRenderer.invoke('save-settings', {
          [versionExeSettingKey(gameVersion)]: picked
        });

        diagnostic = {
          ok: true,
          executable: picked,
          message: `Found ${path.basename(picked)}`
        };
      }

      let exePath = diagnostic.executable;
      if (!exePath) {
        updateStatus(`No ${versionLabel(gameVersion)} executable found.`);
        return;
      }

      // Launch checks removed in 2.2.4: Play launches the executable as-is
      // with no manifest verification scan. Manual Quick/Full scans remain
      // available from the buttons for repairing an install.
      const foundExeName = path.basename(exePath);

      // The PRE-CU Test Center and CU profiles need their login server
      // retargeted; the live Pre-CU client already points at Ghosts.
      if (gameVersion === 'precu-testcenter') {
        updateStatus(`Configuring ${versionLabel(gameVersion)} login server...`);
        const loginResult = await ipcRenderer.invoke('configure-server-login', {
          version: gameVersion,
          dir: installDir
        });

        if (!loginResult || !loginResult.success) {
          throw new Error(
            loginResult?.error ||
            `Could not configure the ${versionLabel(gameVersion)} login server.`
          );
        }
      }

      let account = null;
      try {
        account = await ipcRenderer.invoke('get-account');
      } catch (_) {
        // Login is optional; a failed account-state read must never stop Play.
      }
      if (account && account.signedIn) {
        updateStatus(`Signing in to ${versionLabel(gameVersion)}...`);
      } else {
        updateStatus(`Launching ${versionLabel(gameVersion)} — ${foundExeName}...`);
      }
      const result = await ipcRenderer.invoke('launch-game', exePath, installDir, gameVersion);

      if (result && result.success) {
        if (result.autoLogin) {
          updateStatus(`${versionLabel(gameVersion)} launched — saved login sent`);
        } else if (result.loginWarning) {
          updateStatus(result.loginWarning);
        } else {
          updateStatus(`${versionLabel(gameVersion)} launched successfully`);
        }
      } else {
        throw new Error('The game process did not start.');
      }
    } catch (error) {
      console.error('Launch error:', error);
      updateStatus(`Launch failed: ${error.message}`);
    }
  });

  // ------------------------------
  // Scanning
  // ------------------------------
  // Scan buttons were removed from the UI (2.2.5): Play launches directly
  // with no verification scan, so these guards only run if the elements exist.
  if (quickScanButton) quickScanButton.addEventListener('click', () => {
    if (!installDir) {
      updateStatus('Please set an install location first');
      showInstallLocationDialog();
      return;
    }
    startScan('quick');
  });

  if (fullScanButton) fullScanButton.addEventListener('click', () => {
    if (!installDir) {
      updateStatus('Please set an install location first');
      showInstallLocationDialog();
      return;
    }
    // Full means full: every file is re-read, ignoring the verification cache.
    startScan('full');
  });

  // ------------------------------
  // Client setup utility
  // ------------------------------
  // Opens SwgClientSetup_r.exe from the selected installation. The main process
  // resolves it (nested layouts included) and starts it with the same
  // never-elevated rule the game client uses.
  if (clientSetupButton) {
    clientSetupButton.addEventListener('click', async () => {
      if (!installDir) {
        updateStatus('Please set an install location first');
        showInstallLocationDialog();
        return;
      }

      try {
        updateStatus('Opening the client setup utility...');
        const result = await ipcRenderer.invoke('launch-client-setup', { dir: installDir, version: gameVersion });

        if (result && result.success) {
          const name = path.basename(result.setup || 'SwgClientSetup_r.exe');
          updateStatus(`${name} opened`);
        } else {
          updateStatus(`Client setup unavailable: ${(result && result.error) || 'unknown error'}`);
        }
      } catch (error) {
        updateStatus(`Client setup failed: ${error.message}`);
      }
    });
  }

  if (pauseButton) pauseButton.addEventListener('click', () => {
    isPaused = !isPaused;
    pauseButton.textContent = isPaused ? 'RESUME SCAN' : 'PAUSE SCAN';
    updateStatus(isPaused ? 'Scan paused' : 'Scan resumed');
  });

  clearCacheButton.addEventListener('click', async () => {
    try {
      await ipcRenderer.invoke('clear-cache');
      updateStatus('Cache cleared');
    } catch (error) {
      updateStatus(`Failed to clear cache: ${error.message}`);
    }
  });

  viewLogsButton.addEventListener('click', async () => {
    try {
      await ipcRenderer.invoke('open-logs');
      updateStatus('Opening logs...');
    } catch (error) {
      updateStatus(`Failed to open logs: ${error.message}`);
    }
  });

  donateButton.addEventListener('click', () => {
    require('electron').shell.openExternal('https://www.paypal.me/Fitzpatrick251');
    updateStatus('Opening PayPal donation page...');
  });

  function isSharedUiFile(file) {
    const name = String(file?.name || '').replace(/\\/g, '/').replace(/^[/\\]+/, '').toLowerCase();
    // The shared UI package is intentionally limited to the existing TRE UI
    // overlay plus UI-scaling .dat files. ReShade and unrelated client files
    // remain under the normal manifest.
    return name.startsWith('ui/') || name.endsWith('.dat');
  }


  // Manifest names come from the file host, so they are not guaranteed to be
  // URL-safe. Requesting one segment at a time and escaping each keeps names
  // with spaces or '#' fetchable (a raw '#' would be read as a fragment).
  function encodeManifestName(name) {
    return String(name == null ? '' : name)
      .replace(/\\/g, '/')
      .replace(/^[/\\]+/, '')
      .split('/')
      .map(segment => encodeURIComponent(segment))
      .join('/');
  }

  // ipcRenderer.invoke() re-wraps whatever the main process rejected, e.g.
  // "Error invoking remote method 'download-file': Error: HTTP 404". Strip the
  // wrapper so the player sees the real cause.
  function describeIpcError(error) {
    return String((error && error.message) || error || 'unknown error')
      .replace(/^Error invoking remote method '[^']*':\s*/, '')
      .replace(/^Error:\s*/, '');
  }

  // "name (reason), name (reason)" - the point of naming them is that the old
  // message only said how many files failed.
  function summarizeFailedFiles(failed, limit = 3) {
    const list = Array.isArray(failed) ? failed : [];
    const shown = list.slice(0, limit)
      .map(entry => (entry && entry.reason ? `${entry.name} (${entry.reason})` : String((entry && entry.name) || entry)))
      .join(', ');
    return list.length > limit ? `${shown} (+${list.length - limit} more)` : shown;
  }

  // The advice has to match the cause: telling someone to check their
  // connection when the file host serves bytes that disagree with its own
  // manifest sends them round a loop that can never succeed.
  function verificationHint(failed) {
    const reasons = (Array.isArray(failed) ? failed : [])
      .map(entry => String((entry && entry.reason) || '').toLowerCase());
    const network = reasons.some(r => /timeout|timed out|econnreset|socket|network|refused|unreachable|http 5\d\d|http 429/.test(r));
    const checksum = reasons.some(r => r.includes('md5'));

    if (checksum && !network) {
      return 'The file host served bytes that do not match the checksums in its own manifest, so these files cannot be repaired from the client side. Press Play after the manifest is refreshed on the server.';
    }
    if (checksum && network) {
      return 'Check your connection and press Play again; if the same files fail, the file host manifest is out of date.';
    }
    if (network) {
      return 'Check your connection and press Play again.';
    }
    return 'Run a scan, then press Play again.';
  }

  function versionFileUrl(version) {
    // CU has its own client tree; the Pre-CU client must never be downloaded
    // into the CU install folder.
    if (version === 'cu') return 'https://swg-ghosts.online/tre/cu/';
    // The dormant SD profile ships the Stardust client.
    if (version === 'eif' || version === 'stardust') return 'https://swg-ghosts.online/tre/stardust/';
    return 'https://swg-ghosts.online/tre/';
  }

  async function loadPatchFiles() {
    const selectedFiles = await ipcRenderer.invoke('load-required-files', gameVersion);
    if (!Array.isArray(selectedFiles)) return [];

    const normalFiles = selectedFiles.filter(file => !isSharedUiFile(file));

    // Shared UI/scaling files come from the selected channel's own manifest:
    // the dormant SD (Stardust) profile ships its own complete ui/ tree, so
    // pulling another channel's copy would overwrite it.
    const sharedUiFiles = selectedFiles.filter(isSharedUiFile);

    const seen = new Set(normalFiles.map(file => String(file.name || '').toLowerCase()));
    for (const file of sharedUiFiles) {
      const key = String(file.name || '').toLowerCase();
      if (!seen.has(key)) {
        normalFiles.push(file);
        seen.add(key);
      }
    }

    return normalFiles;
  }

  // ------------------------------
  // Patch reconciliation
  // ------------------------------
  // Scanning used to hash every manifest file one at a time and then download
  // strictly sequentially. Neither scale to a multi-gigabyte client, so both are
  // now done through bounded worker pools, and the hashing itself happens in the
  // main process (see `verify-files`) where it can run several files at once.
  const VERIFY_CONCURRENCY = 8;

  // Both clients are mostly multi-hundred-megabyte TREs and the file host
  // throttles each connection (measured ~1 MB/s per socket, scaling almost
  // linearly), so large files are split across several byte ranges at once (see
  // download.js). Two files in flight times eight connections keeps the total
  // number of sockets the launcher opens against the host bounded at sixteen.
  const DOWNLOAD_CONCURRENCY = 2;
  const DOWNLOAD_SEGMENTS = 8;

  function normalizeManifestName(name) {
    return String(name || '').replace(/\\/g, '/').replace(/^[/\\]+/, '');
  }

  // Local user state is never overwritten — but it is allowed to download when
  // it does not exist yet, which is what makes a fresh install work.
  function isProtectedLocalFile(lowerName, localPath, preserveExecutable) {
    const localStateFile =
      ['options.cfg', 'user.cfg', 'swgemu.cfg', 'swgemu_machineoptions.iff',
       'swgemu_login.cfg', 'login.cfg', 'swgemu_preload.cfg',
       'live.cfg', 'local_machine_options.iff'].includes(lowerName);

    if (localStateFile && fs.existsSync(localPath)) return true;
    if (lowerName.startsWith('profiles/') && fs.existsSync(localPath)) return true;
    if (preserveExecutable &&
        (lowerName === 'swgclient_r.exe' || lowerName === 'swgemu.exe') &&
        fs.existsSync(localPath)) return true;

    return false;
  }

  // Bounded-concurrency worker pool: keeps N jobs in flight, reusing the same
  // helpers for downloads so both phases behave the same way.
  async function runPool(items, worker, concurrency) {
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return [];

    const results = new Array(list.length);
    let next = 0;
    const workers = Math.max(1, Math.min(Number(concurrency) || 1, list.length));

    async function run() {
      for (;;) {
        const index = next++;
        if (index >= list.length) return;
        try {
          results[index] = { ok: true, value: await worker(list[index], index) };
        } catch (error) {
          results[index] = { ok: false, error };
        }
      }
    }

    await Promise.all(Array.from({ length: workers }, run));
    return results;
  }

  // Verify the whole manifest in one batched call, then download only what
  // failed. `useCache` false forces every byte to be re-read.
  async function reconcile(files, options) {
    const opts = options || {};
    const useCache = opts.useCache !== false;
    const label = opts.label || 'Scan';
    const preserveExecutable = opts.preserveExecutable === true;

    const verifyTargets = [];
    const missing = [];
    let preserved = 0;

    for (const file of files) {
      const normalizedName = normalizeManifestName(file.name);
      const localPath = path.join(installDir, normalizedName);
      const lowerName = normalizedName.toLowerCase();

      if (isProtectedLocalFile(lowerName, localPath, preserveExecutable)) {
        preserved++;
        continue;
      }

      if (!fs.existsSync(localPath)) {
        missing.push({ file, localPath, normalizedName });
      } else {
        verifyTargets.push({ file, localPath, normalizedName });
      }
    }

    updateStatus(
      `${label}: verifying ${verifyTargets.length} file(s)` +
      (useCache ? '...' : ' — forced recheck, reading every file...')
    );

    let verifications = [];
    if (verifyTargets.length) {
      verifications = await ipcRenderer.invoke('verify-files', {
        entries: verifyTargets.map(t => ({
          filePath: t.localPath,
          expectedMd5: t.file.md5,
          size: t.file.size
        })),
        useCache,
        concurrency: VERIFY_CONCURRENCY
      });
    }

    const toDownload = [];
    let verified = 0;
    let cacheHits = 0;

    for (let i = 0; i < verifyTargets.length; i++) {
      const res = verifications[i] || {};
      if (res.status === 'ok') {
        verified++;
        if (res.cached) cacheHits++;
      } else {
        toDownload.push(verifyTargets[i]);
      }
    }
    for (const entry of missing) toDownload.push(entry);

    let errors = 0;
    const failed = [];
    if (toDownload.length) {
      updateStatus(
        `${label}: downloading ${toDownload.length} file(s) ` +
        `(${DOWNLOAD_CONCURRENCY} at a time, up to ${DOWNLOAD_SEGMENTS} connections each)`
      );

      let done = 0;
      await runPool(toDownload, async (target) => {
        if (isPaused) {
          while (isPaused) await new Promise(r => setTimeout(r, 120));
        }
        const result = await downloadFile(target.file, target.localPath, { segments: DOWNLOAD_SEGMENTS });
        if (!result.ok) {
          errors++;
          failed.push({
            name: String(target.file && target.file.name ? target.file.name : 'unknown file'),
            reason: result.reason || 'download failed'
          });
        }
        done++;
        updateProgress(done, toDownload.length, 'total');
        return result.ok;
      }, DOWNLOAD_CONCURRENCY);

      updateStatus(`${label}: ${done} file(s) processed`);
    }

    return {
      verified,
      cacheHits,
      downloaded: toDownload.length,
      errors,
      failed,
      failedNames: failed.map(entry => entry.name),
      preserved,
      total: verifyTargets.length + missing.length
    };
  }

  async function runFullScanForLaunch() {
    if (!installDir) return { success: false, errors: 1, failed: [{ name: 'install location', reason: 'no install directory is selected' }] };

    try {
      const files = await loadPatchFiles();
      if (!Array.isArray(files) || files.length === 0) {
        return {
          success: false,
          errors: 1,
          failed: [{ name: 'file manifest', reason: 'the file list could not be loaded from the server' }]
        };
      }

      // Pre-launch runs on the cached result: a file whose size and mtime are
      // unchanged since it was last verified against the same hash cannot have
      // changed, so there is no reason to re-read several gigabytes every time
      // the player presses Play.
      const outcome = await reconcile(files, {
        useCache: true,
        label: 'Pre-launch scan'
      });

      // Re-check using the main-process executable resolver. This supports
      // nested client layouts and all supported case variants.
      const diag = await ipcRenderer.invoke('check-installation', {
        version: gameVersion,
        dir: installDir
      });
      if (!diag.ok) {
        outcome.errors++;
        outcome.failed.push({
          name: diag.expected || 'client executable',
          reason: diag.message || diag.error || 'not found in the install directory'
        });
      }

      // Carry the offending file names and causes up to the Play button so the
      // error it shows says what is actually wrong.
      return { success: outcome.errors === 0, errors: outcome.errors, failed: outcome.failed };
    } catch (error) {
      console.error('Pre-launch full scan failed:', error);
      return {
        success: false,
        errors: 1,
        failed: [{ name: 'pre-launch scan', reason: describeIpcError(error) }]
      };
    }
  }

  async function startScan(mode) {
    if (isScanning) return updateStatus('Scan already in progress');

    isScanning = true;
    isPaused = false;
    if (pauseButton) pauseButton.textContent = 'PAUSE SCAN';
    downloadSpeedElement.textContent = '';
    lastDownloadUpdate = Date.now();
    lastDownloadBytes = 0;

    try {
      updateStatus(`Starting ${mode} scan...`);
      await ipcRenderer.invoke('save-scan-mode', mode);

      updateStatus('Loading file list from server...');
      const files = await loadPatchFiles();

      if (!Array.isArray(files) || files.length === 0) {
        throw new Error(
          `${versionLabel(gameVersion)} file manifest is empty or unavailable. ` +
          `Check the internet connection and server manifest URL.`
        );
      }

      // Quick: trust files unchanged since their last successful verification.
      // Full: re-read every file, so this is the genuine "recheck all".
      const outcome = await reconcile(files, {
        useCache: mode !== 'full',
        preserveExecutable: true,
        label: mode === 'full' ? 'Full scan' : 'Quick scan'
      });

      // A fresh install has no options.cfg (the channel does not ship one, so each
      // machine keeps its own mode). Ask the main process to seed it from this
      // machine's desktop mode; an existing file is never touched.
      let machineNote = '';
      try {
        const state = await ipcRenderer.invoke('ensure-machine-state', { dir: installDir });
        if (state && state.created) {
          machineNote = ` Wrote options.cfg for this machine: ${state.display.width}x${state.display.height}.`;
        }
      } catch (error) {
        console.error('machine state check failed:', error);
      }

      updateStatus(
        `Scan complete. Verified: ${outcome.verified}` +
        (outcome.cacheHits ? ` (${outcome.cacheHits} unchanged)` : '') +
        `, Downloaded: ${outcome.downloaded}, Errors: ${outcome.errors}` +
        machineNote
      );

      if (outcome.errors) {
        updateStatus(`Scan finished with ${outcome.errors} error(s): ${summarizeFailedFiles(outcome.failed)}. ${verificationHint(outcome.failed)}`);
      }
    } catch (error) {
      updateStatus(`Scan error: ${error.message}`);
    } finally {
      isScanning = false;
      downloadSpeedElement.textContent = '';
    }
  }
  // Returns { ok, reason } so callers can report why a file could not be
  // fetched instead of only counting it.
  async function downloadFile(file, destination, options) {
    updateStatus(`Downloading: ${file.name}`);

    try {
      const baseUrl = versionFileUrl(gameVersion);
      // All client files (including the UI overlay) live in the shared /tre/ tree.
      const url = baseUrl + encodeManifestName(file.name);

      await ipcRenderer.invoke('download-file', {
        url,
        destination,
        expectedMd5: file.md5,
        size: file.size,
        // Main splits files above 8 MB across this many range requests when
        // the host supports them; smaller files and hosts without range support
        // use the plain single-stream path.
        segments: (options && options.segments) || 1
      });

      updateStatus(`Downloaded: ${file.name}`);
      return { ok: true };
    } catch (error) {
      const reason = describeIpcError(error);
      updateStatus(`Download failed for ${file.name}: ${reason}`);
      return { ok: false, reason };
    }
  }

  // Progress updates from main
  ipcRenderer.on('file-progress', (event, data) => {
    updateProgress(data.downloaded, data.total, 'file');
    updateDownloadSpeed(data.downloaded);
  });

  // ------------------------------
  // Init
  // ------------------------------
  (async function init() {
    await loadSettings();
    await refreshAccount();
    updateStatus('Ready');
    await loadVersionInstallDir();
    await refreshMaximizeIcon();
  })();
});
