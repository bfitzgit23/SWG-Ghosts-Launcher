#!/usr/bin/env node
'use strict';

// scripts/updater-selftest.js
//
// Drives updater.js (the exact module main.js uses) against a fake autoUpdater to
// prove the behaviour we cannot easily provoke against the live feeds:
//   * both feeds are checked and the newest version wins, so a stale site feed
//     cannot hide a newer GitHub release,
//   * download falls back to the next-newest feed when the chosen one fails,
//   * a stalled download is cancelled and the fallback feed takes over (this is
//     the "tries to download and just sits there" bug),
//   * both feeds failing ends in a visible error instead of hanging,
//   * partial downloads are cleaned up but the differential baseline is kept,
//   * install is suppressed in test mode and calls quitAndInstall otherwise.
//
// Run: npm run test:updater

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const {
  createUpdaterController,
  forceFullDownloads,
  DEFAULT_STALL_MS,
} = require('../updater');

const FEEDS = [
  { name: 'site', label: 'swg-ghosts.online', config: { provider: 'generic', url: 'https://example.invalid/launcher' } },
  { name: 'github', label: 'github.com/example/repo', config: { provider: 'github', owner: 'example', repo: 'repo' } },
];

function fakeToken() {
  const listeners = [];
  return {
    isCancellationRequested: false,
    onCancelRequested(cb) {
      listeners.push(cb);
      return { dispose() {} };
    },
    cancel() {
      this.isCancellationRequested = true;
      listeners.forEach((cb) => cb());
    },
  };
}

class FakeUpdater extends EventEmitter {
  constructor(script) {
    super();
    this.script = script || {};
    this.autoDownload = true;
    this.autoInstallOnAppQuit = true;
    this.allowDowngrade = true;
    this.feeds = [];
    this.installs = [];
    this.downloads = 0;
    this.checkForUpdatesCalls = 0;
    this.doCheckForUpdatesCalls = 0;
    this.checkForUpdatesPromise = null;
    this.latestByFeed = new Map();
    this.updateInfoAndProvider = null;
    this.downloadedUpdateHelper = this.script.downloadedUpdateHelper || null;
    if (this.script.noUncachedCheck) this.doCheckForUpdates = undefined;
  }

  setFeedURL(config) {
    this.feed = config;
    this.feeds.push(`${config.owner ? 'github' : 'generic'}:${config.url || `${config.owner}/${config.repo}`}`);
  }

  // Model electron-updater 5.x: checkForUpdates() returns the same in-flight
  // promise to every caller, while doCheckForUpdates() performs a fresh check.
  checkForUpdates() {
    this.checkForUpdatesCalls += 1;
    if (this.checkForUpdatesPromise != null) return this.checkForUpdatesPromise;
    const pending = Promise.resolve()
      .then(() => this.script.check(this))
      .then((result) => {
        this.recordCheckResult(result);
        return result;
      });
    const wrapped = pending.finally(() => {
      if (this.checkForUpdatesPromise === wrapped) this.checkForUpdatesPromise = null;
    });
    this.checkForUpdatesPromise = wrapped;
    return wrapped;
  }

  async doCheckForUpdates() {
    this.doCheckForUpdatesCalls += 1;
    const result = await Promise.resolve().then(() => this.script.check(this));
    this.recordCheckResult(result);
    return result;
  }

  recordCheckResult(result) {
    if (result && result.cancellationToken) {
      // Model electron-updater: an available check writes the global provider
      // before its promise resolves, and only that feed's provider is cached here.
      this.latestByFeed.set(JSON.stringify(this.feed), result.updateInfo);
      this.updateInfoAndProvider = { info: result.updateInfo, provider: { feed: this.feed } };
    }
  }

  getUpdateInfoAndProvider() {
    if (this.script.getUpdateInfoAndProvider) {
      return Promise.resolve(this.script.getUpdateInfoAndProvider(this));
    }
    const info = this.latestByFeed.get(JSON.stringify(this.feed)) || { version: '0.0.0' };
    return Promise.resolve({ info, provider: { feed: this.feed } });
  }

  downloadUpdate(token) {
    this.downloads += 1;
    const cancelToken = token || fakeToken();
    return this.script.download(this, cancelToken);
  }

  quitAndInstall(silent, force) {
    this.installs.push([silent, force]);
  }
}

// --- fake feed behaviours ----------------------------------------------------

// Up to date: the check answers, no update-available event.
function upToDate(version = '1.0.0') {
  return () => Promise.resolve({ updateInfo: { version } });
}

// Never answers, like a feed that accepts the connection and goes quiet.
function hangs() {
  return () => new Promise(() => {});
}

function rejects(message) {
  return () => Promise.reject(new Error(message));
}

// Offers an update; the download reports progress then finishes, emitting
// update-downloaded exactly like electron-updater does before resolving.
function offers(version) {
  return (updater) => {
    const token = fakeToken();
    updater.emit('update-available', { version });
    return Promise.resolve({ updateInfo: { version }, cancellationToken: token });
  };
}

// Answers after a delay and emits update-available then. A timed-out check can
// still do this, which must not be allowed to change the feed being downloaded.
function offersAfter(version, delayMs) {
  return (updater) =>
    new Promise((resolve) => {
      setTimeout(() => {
        const token = fakeToken();
        updater.emit('update-available', { version });
        resolve({ updateInfo: { version }, cancellationToken: token });
      }, delayMs);
    });
}

function downloads(version, { progressMs = 15, stallAfter = null, failAfter = null } = {}) {
  return (updater, token) =>
    new Promise((resolve, reject) => {
      let ticks = 0;
      let finished = false;
      if (token && typeof token.onCancelRequested === 'function') {
        token.onCancelRequested(() => {
          if (finished) return;
          finished = true;
          clearInterval(timer);
          const error = new Error('cancelled');
          error.name = 'CancellationError';
          reject(error);
        });
      }
      const timer = setInterval(() => {
        ticks += 1;
        if (stallAfter != null && ticks > stallAfter) return; // goes quiet, like the real stall
        updater.emit('download-progress', {
          percent: Math.min(100, ticks * 10),
          transferred: ticks * 1000,
          total: 10000,
        });
        if (failAfter != null && ticks >= failAfter) {
          finished = true;
          clearInterval(timer);
          reject(new Error('ECONNRESET'));
          return;
        }
        if (ticks >= 3) {
          finished = true;
          clearInterval(timer);
          updater.emit('update-downloaded', { version, downloadedFile: `/tmp/${version}.exe` });
          resolve([`/tmp/${version}.exe`]);
        }
      }, progressMs);
    });
}

function makeController(script, options = {}) {
  const autoUpdater = new FakeUpdater(script);
  const controller = createUpdaterController(Object.assign({
    autoUpdater,
    feeds: FEEDS,
    stallMs: 120,
    checkTimeoutMs: 150,
    firstCheckDelayMs: 0,
    checkIntervalMs: 0,
    currentVersion: '1.0.0',
    log: () => {},
  }, options));
  return { autoUpdater, controller };
}

const passed = [];
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed.push(name);
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
  }
}

async function main() {
  // 1. Full-download enforcement (the differential path is what stalled).
  await test('differential downloads are disabled', async () => {
    const forge = {};
    const lever = forceFullDownloads(forge, () => {});
    assert.strictEqual(lever, 'legacy testOnlyOptions flag');
    assert.deepStrictEqual(forge._testOnlyOptions.isUseDifferentialDownload, false);

    const modern = { disableDifferentialDownload: false };
    assert.strictEqual(forceFullDownloads(modern, () => {}), 'disableDifferentialDownload');
    assert.strictEqual(modern.disableDifferentialDownload, true);
  });

  // 2. A site feed that says "current" must not end the search: GitHub may know
  //    about a newer release.
  await test('stale site current does not hide a newer GitHub release', async () => {
    const { autoUpdater, controller } = makeController({
      check: (updater) => (updater.feed.owner ? offers('3.0.1')(updater) : upToDate('3.0.0')(updater)),
      download: downloads('3.0.1'),
    }, { currentVersion: '3.0.0' });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'ready');
    assert.strictEqual(state.version, '3.0.1');
    assert.strictEqual(state.source, 'github');
    assert.strictEqual(state.attempts.length, 2);
    assert.strictEqual(autoUpdater.downloads, 1);
    assert.deepStrictEqual(autoUpdater.feeds.map((f) => f.split(':')[0]), ['generic', 'github', 'github', 'github']);
  });

  // 2b. The first offered update is not automatically the best one.
  await test('newest feed version wins over the first offered update', async () => {
    const { autoUpdater, controller } = makeController({
      check: (updater) => (updater.feed.owner ? offers('3.0.2')(updater) : offers('3.0.1')(updater)),
      download: downloads('3.0.2'),
    }, { currentVersion: '3.0.0' });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'ready');
    assert.strictEqual(state.version, '3.0.2');
    assert.strictEqual(state.source, 'github');
    assert.strictEqual(autoUpdater.downloads, 1);
  });

  // 2b2. A staged-out feed reports a newer version but gives no cancellation
  //      token. That must stay "current", not become a candidate or an error.
  await test('staged newer feed is not treated as an update', async () => {
    const { autoUpdater, controller } = makeController({
      check: (updater) => (
        updater.feed.owner
          ? Promise.resolve({ updateInfo: { version: '3.0.1', stagingPercentage: 0 } })
          : upToDate('3.0.0')(updater)
      ),
      download: downloads('3.0.1'),
    }, { currentVersion: '3.0.0' });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'current');
    assert.strictEqual(autoUpdater.downloads, 0);
    assert.strictEqual(state.attempts.length, 2);
  });

  // 2b3. A late provider write must not choose the artefact: the selected
  //      feed/provider is fetched directly and pinned before download.
  await test('download uses the selected feed provider after a late provider write', async () => {
    let downloadedProvider;
    const { controller } = makeController({
      check: (updater) => (updater.feed.owner ? offers('3.0.2')(updater) : upToDate('3.0.0')(updater)),
      download: (updater, token) => {
        downloadedProvider = updater.updateInfoAndProvider;
        return downloads('3.0.2')(updater, token);
      },
      getUpdateInfoAndProvider: (updater) => {
        // Simulate a timed-out site check writing its provider late.
        updater.updateInfoAndProvider = { info: { version: '3.0.1' }, provider: { feed: { owner: false } } };
        return Promise.resolve({ info: { version: '3.0.2' }, provider: { feed: updater.feed } });
      },
    }, { currentVersion: '3.0.0' });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'ready');
    assert.strictEqual(state.source, 'github');
    assert.strictEqual(downloadedProvider.info.version, '3.0.2');
    assert.strictEqual(downloadedProvider.provider.feed.owner, 'example');
  });

  // 2b4. A feed that publishes a newer build between recheck and provider
  //      handoff must be downloaded, not skipped for an older feed.
  await test('provider newer than the recheck is used', async () => {
    const { autoUpdater, controller } = makeController({
      check: (updater) => (updater.feed.owner ? offers('3.0.2')(updater) : upToDate('3.0.0')(updater)),
      getUpdateInfoAndProvider: (updater) => Promise.resolve({
        info: { version: '3.0.3' },
        provider: { feed: updater.feed },
      }),
      download: downloads('3.0.3'),
    }, { currentVersion: '3.0.0' });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'ready');
    assert.strictEqual(state.version, '3.0.3');
    assert.strictEqual(state.source, 'github');
    assert.strictEqual(autoUpdater.downloads, 1);
  });

  // 2c. A newer site build still wins when GitHub is current.
  await test('newer site feed wins when GitHub is current', async () => {
    const { autoUpdater, controller } = makeController({
      check: (updater) => (updater.feed.owner ? upToDate('3.0.0')(updater) : offers('3.0.2')(updater)),
      download: downloads('3.0.2'),
    }, { currentVersion: '3.0.0' });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'ready');
    assert.strictEqual(state.version, '3.0.2');
    assert.strictEqual(state.source, 'site');
    assert.strictEqual(autoUpdater.downloads, 1);
  });

  // 2d. One working feed that is current is enough to report current; a failed
  //     secondary feed must not turn that into an error.
  await test('current site feed survives a GitHub failure', async () => {
    const { controller } = makeController({
      check: (updater) => (updater.feed.owner ? rejects('GitHub down')(updater) : upToDate('3.0.0')(updater)),
      download: downloads('3.0.1'),
    }, { currentVersion: '3.0.0' });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'current');
    assert.strictEqual(state.attempts.length, 2);
    assert.ok(/GitHub down/.test(state.attempts[1].error));
  });

  // 2e. If the newest download fails, the controller still tries the next-newest
  //     update instead of giving up.
  await test('download failure falls back to the next-newest feed', async () => {
    const { autoUpdater, controller } = makeController({
      check: (updater) => (updater.feed.owner ? offers('3.0.2')(updater) : offers('3.0.1')(updater)),
      download: (updater, token) => (
        updater.feed.owner
          ? downloads('3.0.2', { failAfter: 1 })(updater, token)
          : downloads('3.0.1')(updater, token)
      ),
    }, { currentVersion: '3.0.0' });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'ready');
    assert.strictEqual(state.version, '3.0.1');
    assert.strictEqual(state.source, 'site');
    assert.strictEqual(autoUpdater.downloads, 2);
  });

  // 2f. A feed that no longer offers the update when rechecked is skipped and
  //     the next-newest feed is used.
  await test('recheck that loses the update falls back to the next feed', async () => {
    let siteChecks = 0;
    const { autoUpdater, controller } = makeController({
      check: (updater) => {
        if (!updater.feed.owner) {
          siteChecks += 1;
          return siteChecks === 1 ? offers('3.0.2')(updater) : upToDate('3.0.0')(updater);
        }
        return offers('3.0.1')(updater);
      },
      download: downloads('3.0.1'),
    }, { currentVersion: '3.0.0' });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'ready');
    assert.strictEqual(state.version, '3.0.1');
    assert.strictEqual(state.source, 'github');
    assert.strictEqual(autoUpdater.downloads, 1);
  });

  // 2g. A provider-fetch failure on the newest feed falls through to the next.
  await test('provider fetch failure falls back to the next feed', async () => {
    const { autoUpdater, controller } = makeController({
      check: (updater) => (updater.feed.owner ? offers('3.0.2')(updater) : offers('3.0.1')(updater)),
      getUpdateInfoAndProvider: (updater) => (
        updater.feed.owner
          ? Promise.reject(new Error('provider down'))
          : Promise.resolve({ info: { version: '3.0.1' }, provider: { feed: updater.feed } })
      ),
      download: downloads('3.0.1'),
    }, { currentVersion: '3.0.0' });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'ready');
    assert.strictEqual(state.version, '3.0.1');
    assert.strictEqual(state.source, 'site');
    assert.strictEqual(autoUpdater.downloads, 1);
  });

  // 2h. With no direct provider getter, the version-checked global provider is
  //     still used for the selected feed.
  await test('no provider getter falls back to the checked provider', async () => {
    const { autoUpdater, controller } = makeController({
      check: (updater) => (updater.feed.owner ? offers('3.0.2')(updater) : offers('3.0.1')(updater)),
      getUpdateInfoAndProvider: undefined,
      download: downloads('3.0.2'),
    }, { currentVersion: '3.0.0' });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'ready');
    assert.strictEqual(state.version, '3.0.2');
    assert.strictEqual(state.source, 'github');
  });

  // 3. Site silently hangs -> check timeout -> GitHub serves the update.
  await test('site check hangs: falls back to GitHub and completes', async () => {
    const { autoUpdater, controller } = makeController({
      check: (updater) => (updater.feed.owner ? offers('9.9.9')(updater) : hangs()(updater)),
      download: downloads('9.9.9'),
      checkTimeoutMs: 150,
    });
    const started = Date.now();
    const state = await controller.runCheck('test');
    const elapsed = Date.now() - started;
    assert.strictEqual(state.phase, 'ready');
    assert.strictEqual(state.version, '9.9.9');
    assert.strictEqual(state.source, 'github');
    assert.strictEqual(state.attempts.length, 2);
    assert.ok(/timed out/i.test(state.attempts[0].error), `site attempt error was: ${state.attempts[0].error}`);
    assert.ok(elapsed < 3000, `fallback took ${elapsed}ms`);
    assert.deepStrictEqual(autoUpdater.feeds.map((f) => f.split(':')[0]), ['generic', 'github', 'github', 'github']);
    assert.strictEqual(autoUpdater.checkForUpdatesCalls, 0, 'the cached checkForUpdates path must not be used');
    assert.ok(autoUpdater.doCheckForUpdatesCalls >= 2, 'both feeds must use the uncached check path');
  });

  // 3a. Older electron-updater builds expose only checkForUpdates(); the
  //     fallback still must compare both feeds rather than stopping at one.
  await test('updater without the uncached check still compares feeds', async () => {
    const { autoUpdater, controller } = makeController({
      noUncachedCheck: true,
      check: (updater) => (updater.feed.owner ? offers('3.0.2')(updater) : offers('3.0.1')(updater)),
      download: downloads('3.0.2'),
    }, { currentVersion: '3.0.0' });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'ready');
    assert.strictEqual(state.version, '3.0.2');
    assert.strictEqual(state.source, 'github');
    assert.ok(autoUpdater.checkForUpdatesCalls >= 2, 'fallback checks must reach both feeds');
    assert.strictEqual(autoUpdater.doCheckForUpdatesCalls, 0);
  });

  // 3b. A timed-out feed can answer later and emit update-available. That event
  //     must not be attributed to the GitHub check that is running at the time.
  await test('late update-available from a timed-out feed is ignored', async () => {
    let githubChecks = 0;
    const { controller } = makeController({
      check: (updater) => {
        if (!updater.feed.owner) return offersAfter('9.9.8', 300)(updater);
        githubChecks += 1;
        return githubChecks === 1 ? offersAfter('9.9.9', 100)(updater) : offers('9.9.9')(updater);
      },
      download: downloads('9.9.9'),
      checkTimeoutMs: 250,
    });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'ready', `phase ${state.phase} error ${state.error}`);
    assert.strictEqual(state.version, '9.9.9');
    assert.strictEqual(state.source, 'github');
    assert.ok(/timed out/i.test(state.attempts[0].error), `site attempt error was: ${state.attempts[0].error}`);
  });

  // 4. Site offers an update but the download goes quiet -> watchdog cancels it
  //    and GitHub takes over. This is the regression the launcher hit in the wild.
  await test('stalled download is cancelled and the fallback feed takes over', async () => {
    const { autoUpdater, controller } = makeController({
      check: (updater) => offers('9.9.9')(updater),
      download: (updater, token) =>
        updater.feed.owner ? downloads('9.9.9')(updater, token) : downloads('9.9.9', { stallAfter: 1 })(updater, token),
    });
    const started = Date.now();
    const state = await controller.runCheck('test');
    const elapsed = Date.now() - started;
    assert.strictEqual(state.phase, 'ready', `phase ${state.phase} error ${state.error}`);
    assert.strictEqual(state.source, 'github');
    assert.strictEqual(autoUpdater.downloads, 2, 'both feeds should have been downloaded from');
    assert.ok(/stalled/i.test(state.attempts[0].error), `site attempt error was: ${state.attempts[0].error}`);
    assert.ok(elapsed < 3000, `stall recovery took ${elapsed}ms`);
  });

  // 5. Everything down -> visible error, quickly, instead of an endless wait.
  await test('both feeds failing ends in an error state', async () => {
    const { controller } = makeController({
      check: rejects('getaddrinfo ENOTFOUND swg-ghosts.online'),
      download: downloads('9.9.9'),
    });
    const started = Date.now();
    const state = await controller.runCheck('test');
    const elapsed = Date.now() - started;
    assert.strictEqual(state.phase, 'error');
    assert.ok(/ENOTFOUND/.test(state.error), `error was: ${state.error}`);
    assert.strictEqual(state.attempts.length, 2);
    assert.ok(elapsed < 2000, `error path took ${elapsed}ms`);
  });

  // 6. A download that dies mid-way cleans its partial but keeps the cached
  //    installer that later differential attempts would use as a baseline; a
  //    failed *check* must not touch the cache at all.
  await test('failed download removes temp partials only', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghosts-updater-'));
    fs.writeFileSync(path.join(dir, 'temp-Ghosts Launcher Setup 9.9.9.exe'), 'partial');
    fs.writeFileSync(path.join(dir, 'installer.exe'), 'baseline');
    fs.writeFileSync(path.join(dir, 'update-info.json'), '{}');
    const { controller } = makeController({
      check: offers('9.9.9'),
      download: (updater, token) => downloads('9.9.9', { failAfter: 2 })(updater, token),
      downloadedUpdateHelper: { cacheDirForPendingUpdate: dir },
    });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'error');
    assert.ok(/ECONNRESET/.test(state.error), `error was: ${state.error}`);
    assert.ok(!fs.existsSync(path.join(dir, 'temp-Ghosts Launcher Setup 9.9.9.exe')), 'partial not removed');
    assert.ok(fs.existsSync(path.join(dir, 'installer.exe')), 'baseline installer was removed');
    assert.ok(fs.existsSync(path.join(dir, 'update-info.json')), 'update-info.json was removed');

    const second = fs.mkdtempSync(path.join(os.tmpdir(), 'ghosts-updater-'));
    fs.writeFileSync(path.join(second, 'temp-partial.exe'), 'partial');
    const checkOnly = makeController({
      check: rejects('feed down'),
      download: downloads('9.9.9'),
      downloadedUpdateHelper: { cacheDirForPendingUpdate: second },
    });
    await checkOnly.controller.runCheck('test');
    assert.ok(fs.existsSync(path.join(second, 'temp-partial.exe')), 'a failed check must not clear the cache');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(second, { recursive: true, force: true });
  });

  // 7. Install is suppressed when asked, silent+relaunch otherwise.
  await test('installNow respects suppression and is silent with relaunch', async () => {
    const suppressed = makeController({ check: upToDate(), download: downloads('1.0.0') }, { noInstall: true });
    await suppressed.controller.runCheck('test');
    assert.strictEqual(suppressed.controller.installNow(), false);
    assert.strictEqual(suppressed.autoUpdater.installs.length, 0);
    assert.strictEqual(suppressed.autoUpdater.autoInstallOnAppQuit, false);

    const normal = makeController({
      check: offers('9.9.9'),
      download: downloads('9.9.9'),
    });
    const state = await normal.controller.runCheck('test');
    assert.strictEqual(state.phase, 'ready');
    assert.strictEqual(normal.controller.installNow(), true);
    assert.deepStrictEqual(normal.autoUpdater.installs, [[true, true]]);
    assert.strictEqual(normal.autoUpdater.autoInstallOnAppQuit, true);
  });

  // 7b. A check error that arrives after a successful download must not replace
  //     the ready state; only an install-stage failure should surface.
  await test('late check error after ready is ignored until install', async () => {
    const { autoUpdater, controller } = makeController({ check: offers('9.9.9'), download: downloads('9.9.9') });
    const state = await controller.runCheck('test');
    assert.strictEqual(state.phase, 'ready');
    assert.strictEqual(state.error, null);
    autoUpdater.emit('error', new Error('late check failed'));
    assert.strictEqual(controller.getState().error, null);
    controller.installNow();
    autoUpdater.emit('error', new Error('installer failed'));
    assert.ok(/installer failed/.test(controller.getState().error));
  });

  // 8. A run that is already in flight is not restarted by a second caller.
  await test('concurrent checks are coalesced', async () => {
    const { controller } = makeController({ check: upToDate(), download: downloads('1.0.0') });
    const [a, b] = await Promise.all([controller.runCheck('test'), controller.runCheck('test')]);
    assert.strictEqual(a.phase, 'current');
    assert.strictEqual(b.phase, 'current');
  });

  // 9. The relaunch watchdog is armed before the install starts, and a watchdog
  //    that cannot be armed never blocks the install (the launcher must still
  //    update even if starting it again is impossible).
  await test('relaunch watchdog is armed before the install', async () => {
    const order = [];
    const armed = makeController(
      {
        check: offers('9.9.9'),
        download: downloads('9.9.9'),
        downloadedUpdateHelper: { file: '/tmp/Ghosts Launcher Setup 9.9.9.exe' },
      },
      {
        armRelaunch: (installerPath) => {
          order.push(`arm:${installerPath}`);
          return true;
        },
      }
    );
    await armed.controller.runCheck('test');
    armed.autoUpdater.quitAndInstall = (silent, force) => order.push(`install:${silent}:${force}`);
    assert.strictEqual(armed.controller.installNow(), true);
    assert.deepStrictEqual(order, [
      'arm:/tmp/Ghosts Launcher Setup 9.9.9.exe',
      'install:true:true',
    ]);

    const refusing = makeController(
      {
        check: offers('9.9.9'),
        download: downloads('9.9.9'),
        downloadedUpdateHelper: { file: '/tmp/Ghosts Launcher Setup 9.9.9.exe' },
      },
      {
        armRelaunch: () => {
          throw new Error('spawn failed');
        },
      }
    );
    await refusing.controller.runCheck('test');
    assert.strictEqual(refusing.controller.installNow(), true);
    assert.deepStrictEqual(refusing.autoUpdater.installs, [[true, true]]);
  });

  assert.strictEqual(DEFAULT_STALL_MS, 60000);

  console.log(`updater selftest: ${passed.length} passed, ${failures.length} failed`);
  for (const name of passed) console.log(`  PASS ${name}`);
  for (const failure of failures) console.log(`  FAIL ${failure}`);
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(`selftest crashed: ${error.stack || error}`);
  process.exit(1);
});
