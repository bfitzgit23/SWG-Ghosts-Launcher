'use strict';

// updater.js — Ghosts Launcher auto-update orchestration.
//
// This file exists for two reasons:
//
// 1. Where updates come from. The launcher checks our own site and the GitHub
//    release feed, compares the versions each reports, and downloads the newest
//    one. A stale site feed therefore cannot hide a newer GitHub release. If the
//    newest feed cannot be downloaded, the next-newest feed is tried.
//
// 2. Updates must never hang. electron-updater has no download timeout, and its
//    *differential* downloader (which plans a long sequence of small HTTP range
//    requests against the previous release's block map) can stall forever with
//    no progress and no error: the launcher "tries to download" and nothing ever
//    finishes. So we (a) never use the differential path, (b) put a stall
//    watchdog on every download and a timeout on every feed check, and (c) move
//    on to the next feed when an attempt stalls or errors, leaving the failure
//    visible in the log and the UI instead of silent.
//
// Deliberately free of Electron imports so scripts/updater-selftest.js can drive
// this exact code with a fake autoUpdater.

const fs = require('fs');
const path = require('path');
const semver = require('semver');

const SITE_URL = 'https://swg-ghosts.online/launcher';
const GITHUB_REPO = 'bfitzgit23/SWG-Ghosts-Launcher';

// Tunables (ms). A stalled download is one that has reported no progress *at all*
// for this long; a check is abandoned if the feed does not answer in time.
//
// 60s is chosen against measured reality: the site sits behind Cloudflare and the
// same 85 MB installer has been clocked from 162 KB/s to 6.4 MB/s, so a slow but
// moving download must never be cancelled (it keeps reporting progress, however
// little, and nothing here looks at throughput). A whole minute of silence means
// the connection is dead, and then the other feed gets a turn.
const DEFAULT_STALL_MS = 60000;
const DEFAULT_CHECK_TIMEOUT_MS = 45000;
const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // re-check every 6 hours
const DEFAULT_FIRST_CHECK_DELAY_MS = 3000;

function buildFeeds(env = process.env) {
  const githubRepo = env.GHOSTS_FEED_GITHUB_REPO || GITHUB_REPO;
  const [owner, repo] = githubRepo.split('/');
  return [
    {
      name: 'site',
      label: 'swg-ghosts.online',
      config: {
        provider: 'generic',
        url: env.GHOSTS_FEED_SITE_URL || SITE_URL,
        channel: 'latest',
      },
    },
    {
      name: 'github',
      label: `github.com/${githubRepo}`,
      config: { provider: 'github', owner, repo },
    },
  ];
}

function describeError(error) {
  if (error == null) return 'unknown error';
  if (typeof error === 'string') return error;
  const code = error.code ? `${error.code}: ` : '';
  return `${code}${error.message || String(error)}`;
}

// Compare the versions reported by the feeds. electron-updater already knows
// whether a feed offers an update relative to the installed build, but it only
// tells us about that one feed at a time. Keeping the comparison here lets the
// controller rank every feed's answer before choosing what to download.
function normalizeVersion(value) {
  if (value == null) return null;
  if (typeof value === 'object' && value.version != null) return normalizeVersion(value.version);
  const text = String(value).trim();
  return text || null;
}

function isUpdateCandidate(version, currentVersion) {
  const candidate = semver.valid(normalizeVersion(version));
  const current = semver.valid(normalizeVersion(currentVersion));
  return Boolean(candidate && current && semver.gt(candidate, current));
}

function getReportedVersion(result) {
  const infoVersion = result && result.updateInfo && result.updateInfo.version;
  return normalizeVersion(infoVersion);
}

function getInfoVersion(info) {
  return normalizeVersion(info && info.version);
}

// electron-updater only returns a cancellation token when its own
// isUpdateAvailable() check says the update is eligible (newer and, when
// staged, selected for this user). Do not replace that decision with a local
// version comparison: a staged-out feed reports a newer version but no token.
function hasAvailableUpdate(result) {
  return Boolean(result && result.cancellationToken);
}

function sameVersion(a, b) {
  const left = semver.valid(normalizeVersion(a));
  const right = semver.valid(normalizeVersion(b));
  return Boolean(left && right && semver.eq(left, right));
}

function compareCandidates(a, b) {
  const aVersion = semver.valid(normalizeVersion(a.version));
  const bVersion = semver.valid(normalizeVersion(b.version));
  if (!aVersion && !bVersion) return a.order - b.order;
  if (!aVersion) return 1;
  if (!bVersion) return -1;
  return semver.rcompare(aVersion, bVersion) || (a.order - b.order);
}

function withTimeout(promise, ms, label) {
  if (!(ms > 0)) return promise;
  let timer = null;
  const timeout = new Promise((_resolve, reject) => {
    // Deliberately referenced: an unref'd timer can let an otherwise-idle process
    // exit while this race is still pending, which would turn a timeout into a
    // silent hang. It is always cleared once the race settles.
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// electron-updater >= 6 exposes disableDifferentialDownload; 5.3.x only has the
// private switch. Either way the differential path is what stalled us, so we
// force the plain full-file download.
function forceFullDownloads(autoUpdater, log) {
  if (typeof autoUpdater.disableDifferentialDownload === 'boolean') {
    autoUpdater.disableDifferentialDownload = true;
    return 'disableDifferentialDownload';
  }
  autoUpdater._testOnlyOptions = { platform: process.platform, isUseDifferentialDownload: false };
  return 'legacy testOnlyOptions flag';
}

// Drop partial downloads left by a failed attempt: electron-updater resumes them,
// and resuming a truncated file from a feed that just stalled is not worth the
// risk of a corrupted artefact later.
function clearStalePartials(autoUpdater, log) {
  let dir = null;
  try {
    const helper = autoUpdater.downloadedUpdateHelper;
    if (helper && typeof helper.cacheDirForPendingUpdate === 'string') {
      dir = helper.cacheDirForPendingUpdate;
    } else if (helper && typeof helper.cacheDir === 'string') {
      dir = path.join(helper.cacheDir, 'pending');
    }
  } catch (_) {}
  if (!dir) return;
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch (_) {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith('temp-')) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
      log(`[updater] removed partial download ${name}`);
    } catch (_) {}
  }
}

// The installer electron-updater downloaded and verified. Needed by the relaunch
// watchdog, which has to know which process is doing the installing.
function getInstallerPath(autoUpdater) {
  try {
    const helper = autoUpdater.downloadedUpdateHelper;
    if (!helper) return null;
    return helper.file || helper.packageFile || null;
  } catch (_) {
    return null;
  }
}

function createUpdaterController(options) {
  const autoUpdater = options.autoUpdater;
  if (!autoUpdater) throw new Error('createUpdaterController requires an autoUpdater');

  const feeds = options.feeds || buildFeeds();
  // Optional: arms a watchdog that starts the launcher again once the installer
  // finishes. Returns false when it cannot be armed, in which case the install
  // still goes ahead and relies on the installer's own relaunch flag.
  const armRelaunch = options.armRelaunch || null;
  const log = options.log || (() => {});
  const onState = options.onState || (() => {});
  const stallMs = options.stallMs > 0 ? options.stallMs : DEFAULT_STALL_MS;
  const checkTimeoutMs = options.checkTimeoutMs > 0 ? options.checkTimeoutMs : DEFAULT_CHECK_TIMEOUT_MS;
  const checkIntervalMs = options.checkIntervalMs > 0 ? options.checkIntervalMs : DEFAULT_CHECK_INTERVAL_MS;
  const firstCheckDelayMs = options.firstCheckDelayMs >= 0 ? options.firstCheckDelayMs : DEFAULT_FIRST_CHECK_DELAY_MS;
  const currentVersion = normalizeVersion(options.currentVersion)
    || normalizeVersion(autoUpdater.currentVersion)
    || null;
  const installEnabled = options.noInstall !== true;

  let state = {
    phase: 'idle', // idle | checking | downloading | ready | current | error
    feed: null,
    feedLabel: null,
    version: null,
    percent: 0,
    transferred: 0,
    total: 0,
    error: null,
    checkedAt: null,
    downloadedAt: null,
    source: null,
  };
  let initialised = false;
  let running = null;
  let currentAttempt = null;
  let installRequested = false;
  let intervalTimer = null;

  function setState(patch) {
    const previous = state;
    state = Object.assign({}, state, patch);
    try {
      onState(state, previous);
    } catch (_) {}
    return state;
  }

  function init() {
    if (initialised) return;
    initialised = true;
    const lever = forceFullDownloads(autoUpdater, log);
    log(`[updater] full (non-differential) downloads enforced via ${lever}`);
    // autoInstallOnAppQuit keeps a verified update installable on exit even if the
    // player never presses the restart button; autoDownload stays off because we
    // drive the download ourselves so it can be watched and cancelled.
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = installEnabled;
    autoUpdater.allowDowngrade = false;

    // Feed results are read from each check's returned updateInfo. Do not use the
    // global 'update-available' event: a timed-out check can emit it after the
    // next feed has started, which would attribute one feed's version to another.
    autoUpdater.on('download-progress', (progress) => {
      if (currentAttempt) currentAttempt.lastProgressAt = Date.now();
      setState({
        percent: progress && progress.percent ? progress.percent : 0,
        transferred: progress && progress.transferred ? progress.transferred : 0,
        total: progress && progress.total ? progress.total : 0,
      });
    });
    autoUpdater.on('update-downloaded', (info) => {
      if (currentAttempt) currentAttempt.downloaded = info || {};
    });
    // This listener must always be attached (not only mid-attempt): install and
    // install-on-quit failures are dispatched as 'error' after the check has
    // finished, when currentAttempt is already null. Without this they vanish
    // except for electron-updater's own console line — the user is never told
    // why the update didn't install.
    autoUpdater.on('error', (error) => {
      const message = describeError(error);
      log(`[updater] error: ${message}`);
      // Surface failures that happen once an install was requested (e.g. the
      // installer failing to spawn). A late error from a timed-out check must
      // not turn a successfully staged update into an error.
      if (state.phase === 'ready' && installRequested) setState({ error: message });
    });
  }

  function applyFeed(feed) {
    // setFeedURL replaces the provider built from app-update.yml, so one installed
    // launcher can try the site and then GitHub without a reinstall.
    autoUpdater.setFeedURL(feed.config);
  }

  // electron-updater 5.x caches its in-flight check promise in
  // `checkForUpdatesPromise`, and setFeedURL() does not clear it. A check that
  // times out would therefore make the next feed reuse the dead request. The
  // implementation's uncached check is the same work without that cache; use it
  // when present, and clear the cache on the public fallback if it times out.
  function beginFeedCheck() {
    if (typeof autoUpdater.doCheckForUpdates === 'function') {
      return autoUpdater.doCheckForUpdates();
    }
    if (autoUpdater.checkForUpdatesPromise != null) autoUpdater.checkForUpdatesPromise = null;
    return autoUpdater.checkForUpdates();
  }

  async function checkFeed(feed, label) {
    const pending = beginFeedCheck();
    try {
      return await withTimeout(pending, checkTimeoutMs, label);
    } catch (error) {
      // Only clear the public cache if it still belongs to this check. The
      // uncached path has no cache to clear, but old electron-updater versions
      // fall back to the public method.
      if (autoUpdater.checkForUpdatesPromise === pending) autoUpdater.checkForUpdatesPromise = null;
      throw error;
    }
  }

  // Fetch the provider for the exact feed we are about to download. Reading
  // autoUpdater.updateInfoAndProvider after a check is unsafe: a timed-out
  // earlier check can finish later and replace it. getUpdateInfoAndProvider()
  // returns this feed's info and provider without writing that global slot.
  async function prepareProvider(feed, expectedVersion) {
    let result;
    if (typeof autoUpdater.getUpdateInfoAndProvider === 'function') {
      applyFeed(feed);
      result = await withTimeout(
        autoUpdater.getUpdateInfoAndProvider(),
        checkTimeoutMs,
        `Preparing ${feed.label}`
      );
    } else {
      // Older electron-updater builds have no direct provider getter. The check
      // result still populated the global slot, so verify its version below.
      result = autoUpdater.updateInfoAndProvider;
      if (!result) throw new Error(`${feed.label} provider is not available`);
    }

    const version = getInfoVersion(result && result.info);
    if (sameVersion(version, expectedVersion)) return { provider: result, version };

    // The feed can publish while we are switching to it. A newer provider is
    // still the newest available build, so accept it after electron-updater's
    // own eligibility check (which also enforces staging). An older provider is
    // stale and must fall through to the next candidate.
    const providerVersion = semver.valid(normalizeVersion(version));
    const selectedVersion = semver.valid(normalizeVersion(expectedVersion));
    if (!providerVersion || !selectedVersion || !semver.gt(providerVersion, selectedVersion)) {
      throw new Error(`${feed.label} provider returned ${version || 'unknown'} instead of ${expectedVersion || 'the selected version'}`);
    }
    if (typeof autoUpdater.isUpdateAvailable === 'function') {
      const available = await withTimeout(
        autoUpdater.isUpdateAvailable(result.info),
        checkTimeoutMs,
        `Validating ${feed.label} provider`
      );
      if (!available) throw new Error(`${feed.label} provider version ${version} is not eligible`);
    }
    return { provider: result, version };
  }

  async function downloadWithWatchdog(attempt, feed) {
    const token = attempt.cancellationToken;
    if (!token) throw new Error(`${feed.label}: update has no cancellation token`);
    attempt.lastProgressAt = Date.now();
    let stalled = false;
    const watchEveryMs = Math.max(1000, Math.min(5000, Math.round(stallMs / 4)));
    const watchdog = setInterval(() => {
      if (attempt.downloaded) return;
      const idle = Date.now() - (attempt.lastProgressAt || attempt.startedAt);
      if (idle < stallMs) return;
      stalled = true;
      log(`[updater] ${feed.label}: no download progress for ${Math.round(idle / 1000)}s — cancelling this attempt`);
      try {
        token.cancel();
      } catch (_) {}
    }, watchEveryMs);
    if (watchdog.unref) watchdog.unref();

    try {
      await withTimeout(
        autoUpdater.downloadUpdate(token),
        20 * 60 * 1000,
        `Downloading from ${feed.label}`
      );
      if (!attempt.downloaded) {
        throw new Error('download finished without a verified update');
      }
      return attempt.downloaded;
    } catch (error) {
      if (stalled) {
        const stallError = new Error(`download stalled (no progress for ${Math.round(stallMs / 1000)}s)`);
        stallError.code = 'ERR_UPDATER_STALLED';
        throw stallError;
      }
      throw error;
    } finally {
      clearInterval(watchdog);
    }
  }

  async function runCheck(reason) {
    if (running) return running;
    running = doRunCheck(reason || 'auto').finally(() => {
      running = null;
    });
    return running;
  }

  async function doRunCheck(reason) {
    init();
    const attempts = [];
    const candidates = [];
    let successfulChecks = 0;
    setState({
      phase: 'checking',
      error: null,
      version: null,
      percent: 0,
      transferred: 0,
      total: 0,
      checkedAt: Date.now(),
      source: null,
      attempts: [],
    });

    // Check every feed. Do not download yet: a later feed may know about a newer
    // release, including when this feed incorrectly says the launcher is current.
    for (let feedIndex = 0; feedIndex < feeds.length; feedIndex += 1) {
      const feed = feeds[feedIndex];
      const attempt = { feed: feed.name, label: feed.label, startedAt: Date.now() };
      attempts.push(attempt);
      currentAttempt = attempt;
      setState({ feed: feed.name, feedLabel: feed.label, attempts });
      log(`[updater] (${reason}) checking ${feed.label}`);

      try {
        applyFeed(feed);

        const result = await checkFeed(feed, `Checking ${feed.label}`);
        successfulChecks += 1;

        const version = getReportedVersion(result);
        attempt.version = version;
        if (!hasAvailableUpdate(result)) {
          log(`[updater] ${feed.label}: launcher is up to date (feed version ${version || 'unknown'})`);
          attempt.upToDate = true;
          continue;
        }
        if (!isUpdateCandidate(version, currentVersion)) {
          log(`[updater] ${feed.label}: version ${version || 'unknown'} is not newer than ${currentVersion}`);
          attempt.upToDate = true;
          continue;
        }

        candidates.push({ feed, attempt, version, order: feedIndex });
        log(`[updater] ${feed.label}: version ${version || 'unknown'} available — comparing feeds`);
      } catch (error) {
        attempt.error = describeError(error);
        attempt.failedAt = Date.now();
        log(`[updater] ${feed.label} failed: ${attempt.error}`);
        // A failed check leaves no download behind, so do not touch the cache.
        setState({ attempts, error: attempt.error });
      } finally {
        currentAttempt = null;
      }
    }

    if (candidates.length === 0) {
      if (successfulChecks === 0) {
        const last = attempts[attempts.length - 1];
        const message = last && last.error ? last.error : 'no update feed answered';
        log(`[updater] every feed failed; last error: ${message}`);
        setState({ phase: 'error', error: message, attempts });
      } else {
        log('[updater] no feed offers a newer version');
        setState({ phase: 'current', version: null, percent: 0, error: null, attempts });
      }
      return state;
    }

    candidates.sort(compareCandidates);

    // The newest feed may not be the one checked last. Re-check it immediately
    // before downloading so electron-updater's updateInfo belongs to this feed,
    // then fall through to the next-newest candidate if it cannot deliver.
    for (const candidate of candidates) {
      const feed = candidate.feed;
      const attempt = candidate.attempt;
      attempt.downloaded = null;
      attempt.cancellationToken = null;
      attempt.error = null;
      attempt.downloading = false;
      currentAttempt = attempt;
      setState({ feed: feed.name, feedLabel: feed.label, attempts, phase: 'checking', source: null, error: null });
      log(`[updater] selected ${feed.label} (${candidate.version || 'unknown'}) — rechecking before download`);

      try {
        applyFeed(feed);
        const result = await checkFeed(feed, `Rechecking ${feed.label}`);
        const version = getReportedVersion(result) || candidate.version;
        attempt.version = version;
        if (!hasAvailableUpdate(result)) {
          throw new Error(`feed no longer offers ${candidate.version || 'an update'}`);
        }
        if (!isUpdateCandidate(version, currentVersion)) {
          throw new Error(`feed no longer offers ${candidate.version || 'an update'}`);
        }

        attempt.cancellationToken = result && result.cancellationToken;
        const prepared = await prepareProvider(feed, version);
        const finalVersion = prepared.version || version;
        attempt.version = finalVersion;
        log(`[updater] ${feed.label}: version ${finalVersion || 'unknown'} selected — downloading (full file)`);
        setState({ attempts, phase: 'downloading', version: finalVersion || null, percent: 0, source: feed.name, error: null });

        // downloadUpdate() captures this global synchronously at its first line;
        // setting it here, in the same turn, prevents a late check write from
        // choosing the provider after the version verification above.
        autoUpdater.updateInfoAndProvider = prepared.provider;
        attempt.downloading = true;
        const downloaded = await downloadWithWatchdog(attempt, feed);
        const file = downloaded && downloaded.downloadedFile ? downloaded.downloadedFile : 'verified download';
        log(`[updater] ${feed.label}: version ${finalVersion || 'unknown'} downloaded and checksum-verified (${file})`);
        setState({
          attempts,
          phase: 'ready',
          version: finalVersion || null,
          percent: 100,
          error: null,
          downloadedAt: Date.now(),
          source: feed.name,
        });
        return state;
      } catch (error) {
        attempt.error = describeError(error);
        attempt.failedAt = Date.now();
        log(`[updater] ${feed.label} failed: ${attempt.error}`);
        // Only clear partials if this attempt got as far as downloading: a failed
        // re-check leaves nothing behind, and the cache's installer.exe must
        // survive either way.
        if (attempt.downloading) clearStalePartials(autoUpdater, log);
        setState({ attempts, error: attempt.error });
        attempt.cancellationToken = null;
      } finally {
        currentAttempt = null;
      }
    }

    const lastError = attempts.slice().reverse().find((attempt) => attempt.error);
    const message = lastError ? lastError.error : 'no update feed completed';
    log(`[updater] every feed failed; last error: ${message}`);
    setState({ phase: 'error', error: message, attempts });
    return state;
  }

  function scheduleAutoChecks() {
    setTimeout(() => {
      runCheck('startup').catch((error) => log(`[updater] startup check failed: ${describeError(error)}`));
    }, firstCheckDelayMs);
    if (checkIntervalMs > 0) {
      if (intervalTimer) clearInterval(intervalTimer);
      intervalTimer = setInterval(() => {
        runCheck('periodic').catch((error) => log(`[updater] periodic check failed: ${describeError(error)}`));
      }, checkIntervalMs);
      if (intervalTimer.unref) intervalTimer.unref();
    }
  }

  function installNow() {
    if (!installEnabled) {
      log('[updater] install suppressed (updates disabled in this build)');
      return false;
    }
    if (state.phase !== 'ready') {
      log(`[updater] install requested but no verified update is ready (phase ${state.phase})`);
      return false;
    }
    log(`[updater] installing ${state.version} silently and restarting the launcher`);
    installRequested = true;

    // The installer's own relaunch is not reliable in the field (the launcher
    // closed and stayed closed after an update), so arm a watchdog that brings it
    // back as soon as the installer is done. It is started before the quit below
    // because this process is the one it waits on.
    const installerPath = getInstallerPath(autoUpdater);

    if (armRelaunch) {
      let armed = false;
      try {
        armed = armRelaunch(installerPath) !== false;
      } catch (error) {
        log(`[updater] relaunch watchdog threw: ${describeError(error)}`);
      }
      if (!armed) log('[updater] relaunch watchdog unavailable; relying on the installer to restart the launcher');
    }

    // Silent install (no NSIS wizard) and relaunch afterwards.
    autoUpdater.quitAndInstall(true, true);
    return true;
  }

  function getState() {
    return state;
  }

  function dispose() {
    if (intervalTimer) clearInterval(intervalTimer);
    intervalTimer = null;
  }

  return { init, runCheck, scheduleAutoChecks, installNow, getState, dispose };
}

module.exports = {
  buildFeeds,
  createUpdaterController,
  forceFullDownloads,
  getInstallerPath,
  clearStalePartials,
  describeError,
  DEFAULT_STALL_MS,
  DEFAULT_CHECK_TIMEOUT_MS,
  DEFAULT_CHECK_INTERVAL_MS,
  SITE_URL,
  GITHUB_REPO,
};
