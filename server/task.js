// Modalità Esegui: una chat può lavorare davvero in una cartella del Mac. Codex esegue comandi, scrive file e cerca
// sul web dentro una sandbox che gli lascia modificare solo quella cartella (e i file temporanei).
// Qui ci sono le cartelle di lavoro, l'elenco dei file prodotti e l'apertura nel Finder.
import { mkdirSync, existsSync, statSync, writeFileSync, chmodSync, realpathSync } from 'node:fs';
import { mkdir, readdir, stat, access, readFile as readFileP, writeFile as writeFileP, rm } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep, basename } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { DATA_DIR } from './db.js';

const HOME = homedir();
const expandHome = (p) => (p === '~' ? HOME : p.startsWith('~/') ? join(HOME, p.slice(2)) : p);
const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };

/** Dove nascono le cartelle dei task: impostazione taskRoot, altrimenti ~/Documents/chatStorm. */
export function taskRoot(settings = {}) {
  const r = expandHome(String(settings.taskRoot || '').trim());
  return r && isAbsolute(r) ? r : join(HOME, 'Documents', 'chatStorm');
}

/** Nome leggibile per la cartella, dal primo messaggio: "2026-12-03 Analisi dei concorrenti". */
export function folderName(text = '', date = new Date()) {
  const day = date.toISOString().slice(0, 10);
  let name = day;
  for (const w of String(text).replace(/[^\p{L}\p{N}\s-]/gu, ' ').split(/\s+/).filter(w => w && !/^-+$/.test(w)).slice(0, 8)) {
    if ((name + ' ' + w).length > 64) break;
    name += ' ' + w;
  }
  return name === day ? `${day} Task` : name;
}

/**
 * Restituisce la cartella di lavoro della chat, creandola se manca (al primo messaggio in modalità Esegui).
 * Asincrona: se macOS chiede il permesso per Documenti, il motore intanto continua a rispondere (e lo Stop funziona).
 */
export async function ensureWorkDir(chat, firstText, settings) {
  try { return await makeWorkDir(chat, firstText, settings); } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') {
      throw httpError(403, 'macOS non permette a chatStorm di scrivere in questa cartella. Consentilo in Impostazioni di Sistema → Privacy e sicurezza → File e cartelle, oppure scegli un\'altra cartella con Cambia.');
    }
    throw e;
  }
}
const exists = (p) => access(p).then(() => true, () => false);
async function makeWorkDir(chat, firstText, settings) {
  if (chat.work_dir) {
    await mkdir(chat.work_dir, { recursive: true });       // l'utente l'ha spostata o cancellata: la ricreo
    return chat.work_dir;
  }
  const root = taskRoot(settings);
  await mkdir(root, { recursive: true });
  const base = folderName(firstText);
  let dir = join(root, base);
  for (let i = 2; await exists(dir); i++) dir = join(root, `${base} (${i})`);
  await mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Controlla una cartella scelta dall'utente. Codex potrà scriverci dentro, quindi niente cartelle troppo ampie
 * (la home, il disco, le cartelle di sistema) né i dati dell'app.
 */
export function checkWorkDir(p) {
  const abs = resolve(expandHome(String(p || '').trim()));
  if (!p || !isAbsolute(abs)) throw httpError(400, 'Percorso della cartella non valido');
  let st; try { st = statSync(abs); } catch { throw httpError(400, 'La cartella non esiste'); }
  if (!st.isDirectory()) throw httpError(400, 'Il percorso non è una cartella');
  const r = real(abs), home = real(HOME), data = real(DATA_DIR);
  const within = (child, parent) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
  if (within(home, r)) throw httpError(400, 'Cartella troppo ampia: scegline una dentro la tua cartella utente, per esempio in Documenti');
  if (within(r, join(home, 'Library')) || within(r, data)) throw httpError(400, 'Questa cartella contiene dati di sistema o dell\'app: scegline un\'altra');
  if (['/System', '/Applications', '/Library', '/usr', '/bin', '/sbin', '/private', '/etc', '/var'].some(s => within(r, s)))
    throw httpError(400, 'Le cartelle di sistema non si possono usare');
  return abs;
}
const httpError = (status, msg) => Object.assign(new Error(msg), { status });

const SKIP = new Set(['node_modules', '__pycache__', '.git', '.venv', 'venv', '.DS_Store']);
/** File della cartella (fino a 4 livelli), dal più recente. Asincrona, così una cartella grande non blocca il motore. */
export async function listFiles(dir, { max = 400, depth = 4 } = {}) {
  const out = [];
  const walk = async (d, level) => {
    if (out.length >= max * 4) return;
    let entries; try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    const subdirs = [];
    await Promise.all(entries.map(async (e) => {
      if (e.name.startsWith('.') || SKIP.has(e.name)) return;
      const abs = join(d, e.name);
      if (e.isDirectory()) { if (level < depth) subdirs.push(abs); return; }
      if (!e.isFile()) return;
      try { const st = await stat(abs); out.push({ path: relative(dir, abs), size: st.size, mtime: Math.round(st.mtimeMs) }); } catch {}
    }));
    for (const sd of subdirs) await walk(sd, level + 1);
  };
  if (dir && await exists(dir)) await walk(dir, 1);
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, max);
}

/** Fotografia della cartella prima di un task, per capire dopo quali file sono nuovi o cambiati. */
export async function snapshot(dir) {
  return new Map((await listFiles(dir, { max: 5000 })).map(f => [f.path, `${f.size}:${f.mtime}`]));
}
/** File creati o modificati durante il task (anche quelli scritti da script e comandi, non solo dalle modifiche dirette). */
export async function changedFiles(dir, before) {
  return (await listFiles(dir, { max: 5000 }))
    .filter(f => before.get(f.path) !== `${f.size}:${f.mtime}`)
    .map(f => ({ path: f.path, size: f.size, kind: before.has(f.path) ? 'update' : 'add' }))
    .slice(0, 60);
}

/** Percorso assoluto di un file della cartella di lavoro; null se esce dalla cartella (anche con link simbolici). */
export function insideDir(dir, rel = '') {
  const abs = resolve(dir, String(rel));
  const r = real(abs), base = real(dir);
  if (r !== base && !r.startsWith(base + sep)) return null;
  return existsSync(abs) ? abs : null;
}

/** Apre un file (o la cartella) con l'app predefinita del Mac, oppure lo mostra nel Finder. */
export function openPath(abs, reveal = false) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', reveal ? ['-R', abs] : [abs]] : ['xdg-open', [reveal ? resolve(abs, '..') : abs]];
  try {
    const p = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    p.on('error', () => {});
    p.unref();
  } catch {}
}

/**
 * Un comando "node" per l'agente: nell'app Node è il programma stesso di chatStorm (Electron in modalità Node),
 * così i task possono usare script per creare file anche su un Mac dove Node non è installato.
 */
let shimDir = null;
export function nodeShimDir() {
  if (shimDir) return shimDir;
  try {
    const dir = join(DATA_DIR, 'bin');
    mkdirSync(dir, { recursive: true });
    const exe = process.execPath.replace(/(["\\$`])/g, '\\$1');
    writeFileSync(join(dir, 'node'), `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${exe}" "$@"\n`);
    chmodSync(join(dir, 'node'), 0o755);
    shimDir = dir;
  } catch { shimDir = ''; }
  return shimDir;
}

// ---------- Anteprime dei file che il browser non sa mostrare (solo su Mac) ----------
// Word, RTF e OpenDocument diventano HTML con textutil; PDF, Excel, PowerPoint, Keynote, Numbers e Pages
// diventano un'immagine della prima pagina con Quick Look (qlmanage). Le anteprime restano in data/previews.
export const DOC_EXT = new Set(['.docx', '.doc', '.rtf', '.rtfd', '.odt', '.wordml', '.webarchive']);
const PREVIEW_DIR = join(DATA_DIR, 'previews');
function run(cmd, args, ms = 20000) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, ms);
    p.stdout.on('data', d => out.push(d)); p.stderr.on('data', d => err.push(d));
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(Buffer.concat(err).toString().trim() || `${cmd}: codice ${code}`)); });
  });
}
/** Anteprima di un file: { type: 'text/html' | 'image/png', data }. Lancia un errore con status 415 se non è possibile. */
export async function makePreview(abs, ext) {
  if (process.platform !== 'darwin') throw Object.assign(new Error('Anteprima disponibile solo sul Mac'), { status: 415 });
  const st = await stat(abs);
  const key = createHash('sha1').update(`${abs}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 20);
  const doc = DOC_EXT.has(ext);
  const cached = join(PREVIEW_DIR, key + (doc ? '.html' : '.png'));
  const type = doc ? 'text/html; charset=utf-8' : 'image/png';
  try { return { type, data: await readFileP(cached) }; } catch {}
  await mkdir(PREVIEW_DIR, { recursive: true });
  let data;
  if (doc) data = await run('/usr/bin/textutil', ['-convert', 'html', '-stdout', abs]);
  else {
    const out = join(tmpdir(), `chatstorm-ql-${key}`);
    await mkdir(out, { recursive: true });
    try {
      await run('/usr/bin/qlmanage', ['-t', '-s', '1600', '-o', out, abs]);
      data = await readFileP(join(out, basename(abs) + '.png'));
    } catch { throw Object.assign(new Error('Quick Look non ha prodotto un\'anteprima per questo file'), { status: 415 }); }
    finally { rm(out, { recursive: true, force: true }).catch(() => {}); }
  }
  await writeFileP(cached, data).catch(() => {});
  return { type, data };
}
