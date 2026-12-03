'use strict';

// The channels the launcher offers. Main and renderer share this list so a
// removed channel cannot linger in one process after it leaves the other.
const GAME_VERSION_VALUES = ['precu', 'precu-testcenter'];

function resolveSavedGameVersion(savedVersion) {
  // Old profiles may name channels this launcher no longer offers (NGE, the
  // dormant SD channel); those come back on Pre-CU rather than leaving no
  // version selected. The Test Center choice is preserved.
  return savedVersion === 'precu-testcenter' ? 'precu-testcenter' : 'precu';
}

module.exports = { GAME_VERSION_VALUES, resolveSavedGameVersion };
