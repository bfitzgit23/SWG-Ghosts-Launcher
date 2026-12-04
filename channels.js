'use strict';

// The channels the launcher offers. Main and renderer share this list so a
// removed channel cannot linger in one process after it leaves the other.
const GAME_VERSION_VALUES = ['precu', 'precu-testcenter', 'cu'];

// CU is the ProjectSWG/Holocore client: its own installer, login server
// (169.58.32.19) and saved session, so it is its own channel rather than an
// alias of a Pre-CU profile.
function resolveSavedGameVersion(savedVersion) {
  // Old profiles may name channels this launcher no longer offers (NGE, the
  // dormant SD channel); those come back on Pre-CU rather than leaving no
  // version selected. The Test Center and CU choices are preserved.
  if (savedVersion === 'precu-testcenter') return 'precu-testcenter';
  if (savedVersion === 'cu') return 'cu';
  return 'precu';
}

module.exports = { GAME_VERSION_VALUES, resolveSavedGameVersion };
