'use strict';
// "Crash-Doktor": erkennt typische Fehler und schlägt konkrete Lösungen vor.
const fsp = require('fs/promises');
const path = require('path');

const CLASS_TO_JAVA = { 52: 8, 53: 9, 54: 10, 55: 11, 56: 12, 57: 13, 58: 14, 59: 15, 60: 16, 61: 17, 62: 18, 63: 19, 64: 20, 65: 21, 66: 22, 67: 23, 68: 24, 69: 25, 70: 26, 71: 27 };

const RULES = [
  {
    re: /class file version (\d+)\.0.*?recognizes class file versions up to (\d+)\.0/i,
    make: (m) => {
      const need = CLASS_TO_JAVA[m[1]] || '?';
      return { title: 'Falsche Java-Version', hint: `Diese Software braucht Java ${need}, gestartet wurde aber eine ältere Version (Java ${CLASS_TO_JAVA[m[2]] || '?'}).`, fix: { type: 'java', major: need, label: `Java ${need} verwenden` } };
    },
  },
  { re: /Unsupported Java detected \((\d+)/i, make: (m) => ({ title: 'Nicht unterstützte Java-Version', hint: `Der Server lehnt Java ${m[1]} ab.`, fix: { type: 'java', major: 'auto', label: 'Passende Java-Version automatisch wählen' } }) },
  { re: /Unrecognized VM option '([^']+)'|Could not create the Java Virtual Machine/i, make: (m) => ({ title: 'Ungültige Java-Option', hint: m[1] ? `Die Option „${m[1]}" gibt es in dieser Java-Version nicht.` : 'Java konnte mit den eingestellten Optionen nicht starten.', fix: { type: 'jvm', label: 'Java-Optionen zurücksetzen' } }) },
  { re: /FAILED TO BIND TO PORT|Address already in use|BindException/i, make: () => ({ title: 'Port ist belegt', hint: 'Ein anderes Programm (oder ein zweiter Server) nutzt bereits diesen Port.', fix: { type: 'port', label: 'Freien Port zuweisen' } }) },
  { re: /java\.lang\.OutOfMemoryError/i, make: () => ({ title: 'Arbeitsspeicher voll', hint: 'Der Server hatte zu wenig RAM. Erhöhe den maximalen Arbeitsspeicher.', fix: { type: 'ram', label: 'RAM um 50 % erhöhen' } }) },
  { re: /Could not reserve enough space for .*object heap|Invalid maximum heap size/i, make: () => ({ title: 'Zu viel RAM angefordert', hint: 'Das System kann den eingestellten RAM nicht bereitstellen. Verringere den maximalen Arbeitsspeicher.' }) },
  { re: /You need to agree to the EULA/i, make: () => ({ title: 'EULA nicht akzeptiert', hint: 'Die Minecraft-EULA muss akzeptiert werden.', fix: { type: 'eula', label: 'EULA akzeptieren' } }) },
  { re: /Invalid or corrupt jarfile|Unable to access jarfile/i, make: () => ({ title: 'Server-Datei fehlt oder ist beschädigt', hint: 'Die Server-Software sollte neu installiert werden.', fix: { type: 'reinstall', label: 'Software neu installieren' } }) },
  // NeoForge/Forge: "- Bosses of Mass Destruction (bosses_of_mass_destruction) encountered an error …"
  { id: 'modfail', re: /-\s+(.+?)\s+\(([a-z0-9_.-]+)\)\s+(?:encountered an error|has failed to load correctly)/i, make: (m) => ({ title: `Fehler im Mod „${m[1]}"`, hint: `Der Mod „${m[1]}" (${m[2]}) ist beim Laden gescheitert. Häufig hilft ein Update des Mods (Add-ons → „Update") oder genau die Version, die das Modpack vorsieht. Details stehen in den Fehlerzeilen.` }) },
  // Fabric/Quilt: Modpack braucht einen anderen Loader-Build ("Replace mod 'Fabric Loader' (fabricloader) 0.19.5 with version 0.18.4.")
  { id: 'loader', re: /Replace mod '(Fabric|Quilt) Loader' \((?:fabricloader|quilt_loader)\) (\S+) with version ([0-9][\w.+-]*?)\.?\s*$/im, make: (m) => ({ title: `Falscher ${m[1]}-Loader-Build`, hint: `Ein Mod im Modpack verlangt genau ${m[1]} Loader ${m[3]}, installiert ist ${m[2]}. Der Build wird gewechselt – Welten, Mods und Einstellungen bleiben unverändert.`, fix: { type: 'loaderBuild', build: m[3], label: `Auf Loader ${m[3]} wechseln` } }) },
  { id: 'incompat', re: /Incompatible mods? (found|set)|Mod resolution failed/i, make: () => ({ title: 'Inkompatible Mods (Fabric/Quilt)', hint: 'Ein oder mehrere Mods passen nicht zusammen oder zur Minecraft-Version. Details stehen in den markierten Zeilen.' }) },
  { id: 'missingdep', re: /Missing or unsupported mandatory dependencies|requires.*?(mod|dependency)/i, make: () => ({ title: 'Fehlende Mod-Abhängigkeit', hint: 'Ein Mod benötigt einen anderen Mod (oder eine andere Version). Installiere die genannte Abhängigkeit über Add-ons.' }) },
  { re: /Mixin apply .*failed|MixinApplyError|InvalidMixinException/i, make: () => ({ title: 'Mixin-Fehler', hint: 'Zwei Mods verändern denselben Code auf inkompatible Weise, oder ein Mod ist für eine andere Version.' }) },
  { re: /UnknownDependencyException|Unknown\/missing dependency plugins/i, make: () => ({ title: 'Fehlende Plugin-Abhängigkeit', hint: 'Ein Plugin braucht ein anderes Plugin, das nicht installiert ist.' }) },
  { re: /The server has stopped responding|Watchdog|A single server tick took/i, make: () => ({ title: 'Server hing (Watchdog)', hint: 'Ein Tick dauerte zu lange. Ursache sind oft Plugins/Mods, riesige Farmen oder zu wenig CPU. Ein spark-Profil hilft bei der Analyse.' }) },
  { re: /Exception in server tick loop|Encountered an unexpected exception/i, make: () => ({ title: 'Absturz im Server-Tick', hint: 'Der Server ist während des Spielbetriebs abgestürzt. Der Crash-Report enthält Details.' }) },
  { re: /Failed to (load|start) the minecraft server|Failed to start the minecraft server/i, make: () => ({ title: 'Start fehlgeschlagen', hint: 'Der Server konnte nicht starten. Sieh dir die markierten Zeilen an.' }) },
  { re: /Session lock|session\.lock|already locked/i, make: () => ({ title: 'Welt ist gesperrt', hint: 'Die Welt wird noch von einem anderen Prozess verwendet. Warte kurz oder beende hängende Java-Prozesse.' }) },
];

async function latestCrashReport(dir, since) {
  const d = path.join(dir, 'crash-reports');
  try {
    const files = await fsp.readdir(d);
    let best = null;
    for (const f of files) {
      const st = await fsp.stat(path.join(d, f));
      if (st.mtimeMs >= since - 5000 && (!best || st.mtimeMs > best.t)) best = { f, t: st.mtimeMs };
    }
    if (!best) return null;
    return { file: 'crash-reports/' + best.f, text: (await fsp.readFile(path.join(d, best.f), 'utf8')).slice(0, 20000) };
  } catch { return null; }
}

// ---------- Client-Mod-Abstürze: Schuldigen finden ----------
// Typische Zeichen: Klassen, die es nur im Spiel gibt (net.minecraft.client, Grafik-Bibliothek LWJGL, blaze3d),
// "invalid dist DEDICATED_SERVER" (Forge/NeoForge) oder Fabric-Umgebungsfehler.
const CLIENT_SIGNS = /invalid dist DEDICATED_SERVER|net[./]minecraft[./]client[./]|org[./]lwjgl|com[./]mojang[./]blaze3d|ImmediateWindowHandler|Environment type CLIENT|net\/minecraft\/class_310\b|(?:NoClassDefFoundError|ClassNotFoundException):\s*net[./]minecraft[./]class_\d+|(cannot|can't|can not|must not) be (installed|used|loaded)[^\n]{0,40}server[- ]?side|client[- ]side only|only (works|runs) on (the )?client/i;
const CORE_IDS = new Set(['minecraft', 'neoforge', 'forge', 'fml', 'fml_loader', 'javafml', 'fabricloader', 'fabric_loader', 'mixin', 'mixinextras', 'cpw', 'securejarhandler', 'modlauncher', 'bootstraplauncher', 'java', 'jdk']);
// Nur den eigentlichen Fehlerblock auswerten (Fehlermeldungen + Stackframes), NIE das ganze Startprotokoll:
// dort stehen beim Laden alle Mods einmal drin ("Found mod file …", Mixin-Listen) – das ergäbe falsche Schuldige.
function errorBlock(lines, reportText) {
  const clean = lines.map((l) => String(l).replace(/\u001b\[[0-9;]*m/g, '').replace(/^.*?\[STDERR\/?\]:\s*(\[[^\]]*\]:\s*)?/, ''));
  const out = [];
  for (const l of clean.slice(-400)) {
    if (/Error loading class:|@Mixin target .* was not found/.test(l)) continue; // nur Warnungen beim Laden
    if (/^\s*at\s+\S+\(/.test(l) || /^\s*Caused by:/.test(l) || /(Exception|Error)(:|$)/.test(l) || /has failed to load|Failed to load mod/i.test(l)) out.push(l);
  }
  if (reportText) {
    // Crash-Report: nur bis "System Details" (danach folgt die komplette Mod-Liste)
    const head = reportText.split(/^-- System Details --/m)[0];
    for (const l of head.split(/\r?\n/)) if (/^\s*at\s+\S+\(/.test(l) || /Suspected Mods?:/i.test(l) || /(Exception|Error)(:|$)/.test(l)) out.push(l);
    const sus = reportText.match(/Suspected Mods?:[^\n]*(\n\t[^\n]*)*/i);
    if (sus) out.push(sus[0]);
  }
  return out.join('\n');
}

// Mixin-Methoden enthalten die Mod-ID: "handler$bpl000$entity_texture_features$etf$…", "wrapOperation$abc123$modid$…"
const MIXIN_RE = /(?:handler|redirect|modify[a-z]*|wrap[a-z]*|localvar|inject)\$[a-z0-9]{3,8}\$([a-z0-9_]+)\$/i;
// Bibliotheken des Loaders/Minecraft selbst – nie "Täter"
const CORE_JAR = /^(forge|fmlcore|fmlloader|fml_loader|javafmllanguage|lowcodelanguage|mclanguage|modlauncher|securejarhandler|mixin|mixinextras|bootstraplauncher|server|minecraft|client|neoforge|loader|eventbus|coremods|accesstransformers|nashorn|asm|unprotect|jarjar|spongepowered|fabric-loader|fabric-server-launch|server-intermediary|intermediary|sponge-mixin)[-_.]/i;
// Schlüssel eines Client-Fehlers (die angefragte Client-Klasse), um Fehler aus Liste und Stack zu verbinden
const clientKey = (s) => { const m = String(s).match(/(net[./]minecraft[./]client[./][\w/.$]+|org[./]lwjgl[\w/.$]*|com[./]mojang[./]blaze3d[\w/.$]*)/); return m ? m[1].replace(/\./g, '/') : null; };

// Mixin-Fehler mit Client-Klasse (z. B. "ClassMetadataNotFoundException: net.minecraft.client.Minecraft"): Welcher Mod
// das Mixin mitbringt, steht nur im ausführlichen Log (logs/debug.log) – als letzte "Mixing X from <datei>.mixins.json"-
// Zeile vor dem Fehler. Liefert den Namen der Mixin-Datei.
async function mixinConfigFromDebugLog(dir) {
  const f = path.join(dir, 'logs', 'debug.log');
  let txt;
  try {
    const st = await fsp.stat(f);
    const fd = await fsp.open(f, 'r');
    const len = Math.min(st.size, 4 * 1048576); // nur das Ende lesen
    const buf = Buffer.alloc(len);
    await fd.read(buf, 0, len, st.size - len);
    await fd.close();
    txt = buf.toString('utf8');
  } catch { return null; }
  const L = txt.split(/\r?\n/);
  for (let i = L.length - 1; i >= 0; i--) {
    if (!/ClassMetadataNotFoundException:\s*net\.minecraft\.client|MixinTransformerError/.test(L[i])) continue;
    // Gehört der Fehler zu einer Client-Klasse? (im Umfeld nach "client" suchen)
    const near = L.slice(Math.max(0, i - 3), i + 40).join('\n');
    if (!CLIENT_SIGNS.test(near)) continue;
    for (let j = i - 1; j >= Math.max(0, i - 80); j--) {
      const m = L[j].match(/Mixing \S+ from ([\w.\-]+\.json) into/);
      if (m) return m[1];
    }
  }
  return null;
}
// Sucht die Mod-Datei, die eine bestimmte Mixin-Datei enthält
function jarHasEntry(file, name) {
  return new Promise((resolve) => {
    require('yauzl').open(file, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err) return resolve(false);
      let found = false;
      zip.on('entry', (e) => { if (e.fileName === name) { found = true; zip.close(); resolve(true); } else zip.readEntry(); });
      zip.on('end', () => !found && resolve(false));
      zip.on('error', () => resolve(false));
      zip.readEntry();
    });
  });
}

async function clientModCulprits(lines, reportText, dir) {
  const text = errorBlock(lines, reportText);
  if (!CLIENT_SIGNS.test(text)) return null;
  const L = text.split('\n');
  const ids = new Set();   // Täter als Mod-ID (NeoForge-Stack "TRANSFORMER/modid@…", Mixin-Namen)
  const files = new Set(); // Täter als Dateiname (Forge-Stack "~[datei.jar%23…]")
  const solvedKeys = new Set(); // Client-Fehler, deren Täter im Stack gefunden wurde
  const isFrame = (l) => /^\s*at\s+\S/.test(l) || /^\s*\.\.\. \d+ more/.test(l);
  // 1. Stackbasiert: Bei jedem Client-Fehler ist die ERSTE Mod-Stelle direkt darunter der Täter.
  //    (Weiter unten stehen oft nur "Opfer", z. B. Framework, das beim Einlesen der Configs Controllable lädt.)
  for (let i = 0; i < L.length; i++) {
    if (isFrame(L[i]) || !CLIENT_SIGNS.test(L[i])) continue;
    for (let j = i + 1; j < Math.min(L.length, i + 80) && isFrame(L[j]); j++) {
      const f = L[j];
      const mx = f.match(MIXIN_RE);
      if (mx && !CORE_IDS.has(mx[1].toLowerCase())) { ids.add(mx[1].toLowerCase()); solvedKeys.add(clientKey(L[i])); break; }
      const jar = f.match(/~\[([^\]\s%:]+?\.jar)(?:%23|:)/);
      if (jar && !CORE_JAR.test(jar[1])) { files.add(jar[1]); solvedKeys.add(clientKey(L[i])); break; }
      const tr = f.match(/\bat (?:TRANSFORMER|MOD|LAYER\s+\w+)\/([a-z0-9_.-]+)@/i);
      if (tr && !CORE_IDS.has(tr[1].toLowerCase())) { ids.add(tr[1].toLowerCase()); solvedKeys.add(clientKey(L[i])); break; }
    }
  }
  // 2. Fehlerliste des Loaders: "- Wakes (wakes) has failed to load correctly" + Grund. Nur übernehmen, wenn der Grund
  //    ein Client-Problem ist UND für genau diesen Fehler kein anderer Täter im Stack gefunden wurde (sonst ist der
  //    gelistete Mod nur Opfer). Solche Treffer sind eindeutig und zählen mehr als eine Modrinth-Angabe.
  const definite = new Set();
  for (const m of text.matchAll(/\(([a-z0-9_\-.]+)\) has failed to load correctly[^\n]*\n([^\n]*)/gi)) {
    if (!CLIENT_SIGNS.test(m[2])) continue;
    const key = clientKey(m[2]);
    if (key && solvedKeys.has(key)) continue;
    definite.add(m[1].toLowerCase());
    ids.add(m[1].toLowerCase());
  }
  // 2b. Fabric nennt den Mod, dessen Startpunkt gescheitert ist – bei Client-Fehler eindeutig
  for (const m of text.matchAll(/Could not execute entrypoint stage '\w+' due to errors, provided by '([\w.-]+)'/g)) {
    if (CORE_IDS.has(m[1].toLowerCase())) continue;
    if (!CLIENT_SIGNS.test(text.slice(m.index, m.index + 6000))) continue; // Ursache (Caused by) muss ein Client-Fehler sein
    definite.add(m[1].toLowerCase());
    ids.add(m[1].toLowerCase());
  }
  // 3. Mixin-Fehler ohne Täter im Stack: im Debug-Log nach der Mixin-Datei suchen und die Mod-Datei dazu finden
  if (!ids.size && !files.size && /MixinTransformerError|ClassMetadataNotFoundException/.test(text)) {
    const cfg = await mixinConfigFromDebugLog(dir);
    if (cfg) {
      let jars = [];
      try { jars = (await fsp.readdir(path.join(dir, 'mods'))).filter((f) => /\.jar$/i.test(f)); } catch {}
      // Dateien, deren Name zum Anfang der Mixin-Datei passt, zuerst prüfen (spart bei großen Packs viel Zeit)
      const stem = cfg.split(/[.\-_]/)[0].toLowerCase();
      const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
      jars.sort((a, b) => (norm(b).includes(norm(stem)) ? 1 : 0) - (norm(a).includes(norm(stem)) ? 1 : 0));
      for (const f of jars) if (await jarHasEntry(path.join(dir, 'mods', f), cfg)) { files.add(f); break; }
    }
  }
  if (!ids.size && !files.size) {
    const sus = text.match(/Suspected Mods?:([^\n]*(\n\t[^\n]*)*)/i);
    if (sus) for (const m of sus[1].matchAll(/\(([a-z0-9_\-.]+)\)/gi)) ids.add(m[1].toLowerCase());
  }
  for (const c of CORE_IDS) ids.delete(c);
  if (!ids.size && !files.size) return { culprits: [] };
  // Mod-IDs den Dateien im mods-Ordner zuordnen
  const out = [];
  const modsDir = path.join(dir, 'mods');
  let jars = [];
  try { jars = (await fsp.readdir(modsDir)).filter((f) => /\.jar$/i.test(f)); } catch { return { culprits: [] }; }
  const { modInfoFor } = require('./clientmods');
  const infos = [];
  for (const f of jars) {
    const info = await modInfoFor(path.join(modsDir, f)).catch(() => null);
    if (!info) continue;
    infos.push({ file: f, info });
    if (out.length < 5 && (files.has(f) || info.ids.some((x) => ids.has(x.toLowerCase())))) out.push({ file: f, title: info.name || f.replace(/\.jar$/i, ''), ids: info.ids });
  }
  // Mods, die den Schuldigen zwingend brauchen, müssen mit deaktiviert werden – sonst scheitert der nächste Start
  // an der fehlenden Abhängigkeit (z. B. "WaterMedia: Youtube Extension" ohne WaterMedia).
  for (const c of out) {
    const need = new Set(c.ids);
    const deps = [];
    for (let changed = true; changed;) {
      changed = false;
      for (const x of infos) {
        if (x.file === c.file || deps.some((d) => d.file === x.file) || out.some((o) => o.file === x.file)) continue;
        if (x.info.deps.some((d) => d.required && d.side !== 'CLIENT' && need.has(d.id))) {
          deps.push({ file: x.file, title: x.info.name || x.file.replace(/\.jar$/i, '') });
          x.info.ids.forEach((i) => need.add(i));
          changed = true;
        }
      }
    }
    c.dependents = deps.slice(0, 20);
  }
  // Gegenprüfung bei Modrinth: Läuft der verdächtige Mod laut Modrinth auf Servern, steht er eher nur in der
  // Fehlerspur (Folgefehler) – dann kein Ein-Klick-Deaktivieren, nur ein Hinweis.
  try {
    const { projectSidesFor } = require('./clientmods');
    const sides = await projectSidesFor(out.flatMap((c) => c.ids.flatMap((x) => [x, x.replace(/_/g, '-')])));
    for (const c of out) {
      const p = c.ids.map((x) => sides[x] || sides[x.replace(/_/g, '-')]).find(Boolean);
      c.definite = c.ids.some((x) => definite.has(x.toLowerCase()));
      c.serverMod = !c.definite && !!(p && (p.server === 'required' || p.server === 'optional'));
    }
  } catch {}
  return { culprits: out };
}

async function analyze(lines, dir, startedAt, opts = {}) {
  const report = await latestCrashReport(dir, startedAt || 0);
  const text = lines.join('\n') + '\n' + (report ? report.text : '');
  const findings = [];
  // Client-Mod-Absturz zuerst: der konkrete Mod lässt sich direkt deaktivieren (umkehrbar)
  // Nur Mod-Server (mit mods-Ordner) – bei Plugin-Servern gibt es keine Client-Mods
  const hasMods = opts.modServer !== false && await fsp.stat(path.join(dir, 'mods')).then((st) => st.isDirectory()).catch(() => false);
  const cm = hasMods ? await clientModCulprits(lines, report && report.text, dir).catch(() => null) : null;
  if (cm) {
    for (const c of cm.culprits.filter((x) => x.serverMod)) findings.push({ title: `Absturz-Spur zeigt auf: ${c.title}`, hint: `„${c.file}" läuft laut Modrinth auch auf Servern – vermutlich nur ein Folgefehler. Nicht automatisch deaktiviert; bitte die Fehlerzeilen ansehen.` });
    for (const c of cm.culprits.filter((x) => !x.serverMod)) {
      const dep = c.dependents || [];
      findings.push({
        title: `Client-Mod lässt den Server abstürzen: ${c.title}`,
        hint: `„${c.file}" läuft nur im Spiel (Client), nicht auf einem Server.${dep.length ? ` Diese Mods brauchen ihn und werden mit deaktiviert: ${dep.map((d) => d.title).join(', ')}.` : ''} Deaktivieren lässt sich jederzeit rückgängig machen (Add-ons → „Alle wiederherstellen").`,
        fix: { type: 'disableMod', file: c.file, title: c.title, also: dep, label: `„${c.title}" deaktivieren${dep.length ? ` (+${dep.length} abhängige${dep.length > 1 ? '' : 'r'} Mod${dep.length > 1 ? 's' : ''})` : ''}` },
      });
    }
    findings.push({ title: cm.culprits.length ? 'Weitere Client-Mods prüfen' : 'Ein Client-Mod lässt den Server abstürzen', hint: cm.culprits.length ? 'Oft sind mehrere Client-Mods im Ordner. Die Prüfung findet alle auf einmal.' : 'Im Absturz tauchen Teile auf, die es nur im Spiel gibt (z. B. Grafik). Die Client-Mod-Prüfung findet die Ursache.', fix: { type: 'clientScan', label: 'Client-Mods prüfen' } });
  }
  // Betreffen alle gemeldeten Fabric-Probleme nur den Loader-Build, sind die allgemeinen Mod-Hinweise überflüssig
  const fabricIssues = text.split(/\r?\n/).filter((l) => /^\s*- (Replace|Mod '|Install|Remove)/.test(l));
  const onlyLoader = fabricIssues.length > 0 && fabricIssues.every((l) => /'(Fabric|Quilt) Loader'/.test(l));
  let loaderHit = false;
  for (const r of RULES) {
    if (r.id === 'modfail' && cm && cm.culprits.length) continue; // schon als Client-Mod benannt
    if (loaderHit && onlyLoader && (r.id === 'incompat' || r.id === 'missingdep')) continue;
    const m = text.match(r.re);
    if (m) { findings.push(r.make(m)); if (r.id === 'loader') loaderHit = true; }
  }
  const errLines = lines.filter((l) => /ERROR|Exception|Caused by|FATAL|requires|Missing|Incompatible/i.test(l)).slice(-25);
  const desc = report && (report.text.match(/^Description: (.+)$/m) || [])[1];
  return { at: Date.now(), findings, errLines, report: report && { file: report.file, description: desc || null } };
}

module.exports = { analyze };
