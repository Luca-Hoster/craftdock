#!/usr/bin/env node
'use strict';
// CraftDock Kommandozeile – Notfall-Zugang, falls man sich ausgesperrt hat.
//   craftdock users                         Benutzer auflisten
//   craftdock reset-password <name> [pw]    Passwort zurücksetzen (zufällig, wenn leer)
//   craftdock disable-2fa <name>            2FA für Benutzer abschalten
//   craftdock create-admin <name> [pw]      neuen Admin anlegen
const fs = require('fs');
const crypto = require('crypto');
const cliops = require('./core/cliops');
const P = require('./core/paths');
const { tr } = require('./core/i18n');

// Sprache: CRAFTDOCK_LANG, sonst die Standardsprache des Panels, sonst Deutsch (1.7.0)
let LANG = process.env.CRAFTDOCK_LANG;
if (!LANG) { try { LANG = JSON.parse(fs.readFileSync(P.db, 'utf8')).settings.lang; } catch {} }
LANG = LANG === 'en' ? 'en' : 'de';
const L = (de, en) => (LANG === 'en' ? en : de);

const [cmd, a1, a2] = process.argv.slice(2);
const map = { users: 'list-users', 'reset-password': 'reset-password', 'disable-2fa': 'disable-2fa', 'create-admin': 'create-admin' };

function help() {
  console.log(L(`CraftDock CLI
  craftdock users                         Benutzer auflisten
  craftdock reset-password <name> [pw]    Passwort zurücksetzen
  craftdock disable-2fa <name>            2FA abschalten
  craftdock create-admin <name> [pw]      Admin anlegen`, `CraftDock CLI
  craftdock users                         List users
  craftdock reset-password <name> [pw]    Reset password
  craftdock disable-2fa <name>            Turn off 2FA
  craftdock create-admin <name> [pw]      Create admin`));
  process.exit(cmd ? 1 : 0);
}
if (!map[cmd]) help();
if (cmd !== 'users' && !a1) help();

const op = { id: crypto.randomBytes(4).toString('hex'), op: map[cmd], username: a1, password: a2 };

function print(r) {
  if (r.users) for (const u of r.users) console.log(`${u.username.padEnd(24)} ${u.role.padEnd(8)} ${u.disabled ? L('deaktiviert ', 'disabled ') : ''}${u.totp ? '2FA' : ''}`);
  else {
    if (r.username) console.log(`✔ ${L('Benutzer', 'User')}: ${r.username}${r.role ? ' (' + r.role + ')' : ''}`);
    if (r.password) console.log(`  ${L('Passwort', 'Password')}: ${r.password}\n  ${L('Bitte nach dem Login direkt ändern.', 'Please change it right after logging in.')}`);
  }
}

(async () => {
  if (cliops.panelRunning()) {
    // Panel läuft: Auftrag übergeben und auf Antwort warten
    fs.rmSync(cliops.RES, { force: true });
    fs.writeFileSync(cliops.REQ, JSON.stringify(op));
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (!fs.existsSync(cliops.RES)) continue;
      const res = JSON.parse(fs.readFileSync(cliops.RES, 'utf8'));
      if (res.id !== op.id) continue;
      fs.rmSync(cliops.RES, { force: true });
      if (!res.ok) { console.error('✘ ' + tr(res.error, LANG)); process.exit(1); }
      return print(res.result);
    }
    console.error('✘ ' + L('Das Panel hat nicht geantwortet. Läuft es? (systemctl status craftdock)', 'The panel did not respond. Is it running? (systemctl status craftdock)'));
    process.exit(1);
  }
  // Panel gestoppt: direkt in der Datenbank arbeiten
  const db = require('./core/db');
  const auth = require('./core/auth');
  try { print(cliops.apply(db, auth, op)); db.flushNow(); }
  catch (e) { console.error('✘ ' + tr(e.message, LANG)); process.exit(1); }
})();
