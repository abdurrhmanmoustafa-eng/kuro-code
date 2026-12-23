'use strict';
// The app's name, and the folder its settings, keys and sessions are in. The app was called K3 Labs
// before 1.8.0: a computer that has that folder keeps using it, so the new name loses nothing.
const fs = require('fs');
const path = require('path');

const APP_NAME = 'Kuro Code';
const FORMER_NAME = 'K3 Labs';

// base: the folder programs keep their data in (%APPDATA% on Windows).
function userDataDir(base) {
  const former = path.join(base, FORMER_NAME);
  return fs.existsSync(former) ? former : path.join(base, APP_NAME);
}

module.exports = { APP_NAME, FORMER_NAME, userDataDir };
