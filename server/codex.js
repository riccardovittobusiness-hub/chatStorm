// Ponte verso ChatGPT tramite il Codex SDK di OpenAI. Codex viaggia dentro l'app: l'accesso si fa una volta
// con il proprio account ChatGPT (pulsante "Accedi con ChatGPT") e resta nel computer, in ~/.codex.
import cp, { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { DATA_DIR } from './db.js';
import { nodeShimDir } from './task.js';
import { appTurn, StartError } from './appserver.js';

// Modelli disponibili in Codex con l'accesso ChatGPT (dal 14 ottobre 2026 gpt-5.5 è sostituito dalla famiglia 5.6)
export const CODEX_MODELS = [
  { value: 'gpt-5.6-sol', displayName: 'GPT-5.6 Sol', description: 'il più capace' },
  { value: 'gpt-5.6-terra', displayName: 'GPT-5.6 Terra', description: 'equilibrato' },
  { value: 'gpt-5.6-luna', displayName: 'GPT-5.6 Luna', description: 'veloce, consuma meno' },
];
// Cartella vuota in sola lettura per Codex: non vede l'archivio delle chat né le chiavi
const WORKDIR = join(DATA_DIR, 'codex-workspace');
mkdirSync(WORKDIR, { recursive: true });
let sdkPromise = null;

const TRIPLES = { 'darwin-arm64': 'aarch64-apple-darwin', 'darwin-x64': 'x86_64-apple-darwin', 'linux-x64': 'x86_64-unknown-linux-musl', 'linux-arm64': 'aarch64-unknown-linux-musl' };
/** Il programma Codex incluso con l'SDK, per questo sistema (stessa ricerca che fa l'SDK). */
export function codexBinary() {
  try {
    const key = `${process.platform}-${process.arch}`;
    const codexPkg = createRequire(import.meta.url).resolve('@openai/codex/package.json');
    const platformPkg = createRequire(codexPkg).resolve(`@openai/codex-${key}/package.json`);
    const bin = join(dirname(platformPkg), 'vendor', TRIPLES[key], 'bin', 'codex');
    return existsSync(bin) ? bin : null;
  } catch { return null; }
}
/** Codex per "codex app-server" (le richieste di permesso), con le cartelle dei suoi programmi di supporto (rg). */
function codexApp() {
  if (process.env.CHATSTORM_CODEX_APP_PATH) return { bin: process.env.CHATSTORM_CODEX_APP_PATH, pathDirs: [] };   // solo per le prove
  const bin = codexBinary();
  if (!bin) return null;
  const root = dirname(dirname(bin));
  return { bin, pathDirs: [join(root, 'codex-path'), join(root, 'path')].filter(d => existsSync(d)) };
}
const authFile = () => join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json');
function cleanEnv() {
  const env = { ...process.env };
  delete env.OPENAI_API_KEY;            // usa il login ChatGPT (abbonamento), non una API key a consumo
  delete env.CODEX_API_KEY;
  delete env.ELECTRON_RUN_AS_NODE;      // riguarda solo il motore, non i programmi che avvia
  const shim = nodeShimDir();           // "node" per gli script dei task, anche se sul Mac Node non è installato
  if (shim) env.PATH = [shim, env.PATH].filter(Boolean).join(':');
  return env;
}

export function codexStatus() {
  return { installed: !!codexBinary(), loggedIn: existsSync(authFile()) };
}

// ---------- Accesso con ChatGPT: avvia "codex login", che apre il browser e aspetta la conferma ----------
let login = null;      // { proc, out, url, done, ok }
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]/g;
export function codexLoginState() {
  const st = codexStatus();
  return { ...st, running: !!login && !login.done, url: login?.url || null,
    error: login?.done && !login.ok && !st.loggedIn ? (login.out.trim().split('\n').pop() || 'Accesso non completato').slice(0, 300) : null };
}
export function codexLoginStart() {
  if (login && !login.done) return codexLoginState();
  const bin = codexBinary();
  if (!bin) throw Object.assign(new Error('Il componente Codex non è presente in questa installazione: scarica di nuovo chatStorm.'), { status: 500 });
  const proc = spawn(bin, ['login'], { env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  const cur = login = { proc, out: '', url: null, done: false, ok: false };
  const onData = (d) => {
    cur.out = (cur.out + String(d).replace(ANSI, '')).slice(-4000);
    const m = cur.out.match(/https:\/\/[^\s"'<>]+/);                // la pagina di accesso, se il browser non si apre da solo
    if (m) cur.url = m[0];
  };
  proc.stdout.on('data', onData); proc.stderr.on('data', onData);
  proc.on('error', (e) => { cur.done = true; cur.out += `\n${e.message}`; });
  proc.on('exit', (code) => { cur.done = true; cur.ok = code === 0; });
  return codexLoginState();
}
export function codexLoginCancel() {
  if (login && !login.done) { try { login.proc.kill('SIGTERM'); } catch {} }
  login = null;
  return codexLoginState();
}

async function loadSdk() {
  sdkPromise ||= import('@openai/codex-sdk').catch((e) => { sdkPromise = null; throw e; });
  return sdkPromise;
}

function client(Codex, config) {
  // CHATSTORM_CODEX_PATH serve solo alle prove automatiche (un Codex finto); di norma resta vuoto
  return new Codex({ env: cleanEnv(), codexPathOverride: process.env.CHATSTORM_CODEX_PATH || undefined, ...(config ? { config } : {}) });
}

/**
 * Browser per i task (Playwright MCP, con Chrome in una finestra a parte e un profilo suo): i file che produce
 * (schermate, PDF) finiscono nella cartella di lavoro. Serve npx (Node.js installato sul computer).
 * Con "chiedi prima" (solo con codex app-server) le azioni che aprono pagine o cambiano qualcosa chiedono conferma;
 * altrimenti partono da sole (codex exec non può chiedere: le rifiuterebbe).
 */
function npxPath() {
  const near = join(dirname(process.execPath), 'npx');
  return existsSync(near) ? near : 'npx';
}
function browserServer(dir, ask = false) {
  return { command: npxPath(), args: ['-y', '@playwright/mcp@latest', '--output-dir', join(dir, 'browser')],
    startup_timeout_sec: 90, tool_timeout_sec: 180, default_tools_approval_mode: ask ? 'auto' : 'approve' };
}

// ---------- Stop affidabile ----------
// Il kit di Codex, allo Stop, manda a Codex un SIGTERM e poi aspetta che chiuda il suo output. Se Codex non si
// chiude (o un comando lanciato da lui tiene aperto l'output) l'attesa non finisce mai e la chat resta bloccata.
// Per questo: 1) smetto subito di aspettare i suoi eventi; 2) ricordo i processi avviati per ogni risposta e,
// se dopo qualche secondo sono ancora vivi, li chiudo con SIGKILL.
const jobProcs = new AsyncLocalStorage();
const realSpawn = cp.spawn;
cp.spawn = function (...args) {
  const child = realSpawn.apply(this, args);
  jobProcs.getStore()?.add(child);
  return child;
};
syncBuiltinESMExports();               // anche chi importa spawn come modulo ES (il kit di Codex) usa questa versione

function killLater(procs, ms = 2500) {
  setTimeout(() => {
    for (const p of procs) if (p.exitCode === null && p.signalCode === null) { try { p.kill('SIGKILL'); } catch {} }
  }, ms).unref();
}

/** Legge gli eventi di un turno di Codex; si interrompe subito allo Stop, anche se Codex non risponde più. */
async function eachEvent(thread, input, signal, onEvent) {
  const procs = new Set();
  return jobProcs.run(procs, async () => {
    const stopped = new Promise((_, reject) => {
      if (!signal) return;
      const fail = () => { killLater(procs); reject(Object.assign(new Error('Interrotto'), { aborted: true })); };
      if (signal.aborted) fail(); else signal.addEventListener('abort', fail, { once: true });
    });
    stopped.catch(() => {});
    const { events } = await thread.runStreamed(input, { signal });
    const it = events[Symbol.asyncIterator]();
    let finished = false;
    try {
      for (;;) {
        const r = await Promise.race([it.next(), stopped]);
        if (r.done) { finished = true; break; }
        onEvent(r.value);
      }
    } finally {
      if (!finished) { it.return?.().catch(() => {}); killLater(procs); }    // non aspetto: Codex si chiude quando può
    }
  });
}

/**
 * Brainstorming: cartella vuota in sola lettura. Esegui (task): la cartella di lavoro della chat, dove Codex può
 * scrivere; fuori da lì la sandbox di macOS gli impedisce di modificare file. Internet per i comandi solo se attivato.
 */
function threadOptions(settings, task = null, perms = null) {
  const web = perms ? perms.web : settings.webTools === 'true';
  const webSearchMode = web ? 'live' : 'disabled';
  const o = task
    ? { workingDirectory: task.dir, skipGitRepoCheck: true, approvalPolicy: 'never', webSearchMode,
        sandboxMode: ({ full: 'danger-full-access', read: 'read-only' }[perms?.files]) || 'workspace-write',
        networkAccessEnabled: perms ? !!perms.network : settings.taskNetwork === 'true',
        ...(perms?.files !== 'read' && perms?.dirs?.length ? { additionalDirectories: perms.dirs } : {}) }
    : { workingDirectory: WORKDIR, skipGitRepoCheck: true, sandboxMode: 'read-only', approvalPolicy: 'never', webSearchMode };
  if (settings.codexModel) o.model = settings.codexModel;
  return o;
}

// ---------- Passi del lavoro: gli eventi di Codex diventano righe leggibili nel pannello ----------
const SHELL_WRAP = /^(?:\/bin\/|\/usr\/bin\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/;
const tail = (s = '', n = 3000) => (s.length > n ? '…' + s.slice(-n) : s);
function rel(dir, p = '') {
  if (dir && p.startsWith(dir + '/')) return p.slice(dir.length + 1);
  return p;
}
/** Trasforma un elemento di Codex in un passo per l'interfaccia (null se non va mostrato). */
export function toStep(item, evType, dir) {
  const id = item.id || `${item.type}-${Math.random().toString(36).slice(2)}`;
  const done = evType === 'item.completed';
  switch (item.type) {
    case 'todo_list':
      return { id, kind: 'plan', items: (item.items || []).map(i => ({ text: String(i.text || ''), done: !!i.completed })) };
    case 'command_execution': {
      const raw = String(item.command || '');
      const m = raw.match(SHELL_WRAP);
      return { id, kind: 'cmd', command: (m ? m[2] : raw).slice(0, 2000), status: item.status || (done ? 'completed' : 'in_progress'),
        exit: item.exit_code ?? null, output: tail(item.aggregated_output || '') };
    }
    case 'file_change':
      return { id, kind: 'edit', status: item.status || 'completed', changes: (item.changes || []).map(c => ({ path: rel(dir, String(c.path || '')), kind: c.kind })) };
    case 'web_search':
      return { id, kind: 'search', query: String(item.query || ''), status: done ? 'completed' : 'in_progress' };
    case 'mcp_tool_call':
      return { id, kind: 'tool', name: `${item.server || ''}.${item.tool || ''}`, status: item.status || (done ? 'completed' : 'in_progress'), error: item.error?.message || null };
    case 'reasoning': {
      const txt = String(item.text || '').trim();
      const title = (txt.match(/\*\*([^*]+)\*\*/) || [])[1] || txt.split('\n')[0];
      return title ? { id, kind: 'think', text: title.slice(0, 160) } : null;
    }
    case 'error':
      return { id, kind: 'error', message: String(item.message || '').slice(0, 500) };
    default: return null;
  }
}
/** Errori di Codex in parole chiare, con il dettaglio originale per capire cosa è successo. */
function friendly(e) {
  if (e?.aborted) return e;
  const m = String(e?.message || e);
  const exit = m.match(/^Codex Exec exited with (code \S+|signal \S+):\s*([\s\S]*)$/);
  const raw = (exit ? exit[2] : m).trim();
  const lines = raw.split('\n').map(l => l.trim()).filter(l => l && !/^warning/i.test(l));
  const detail = (lines.find(l => /error|errore/i.test(l)) || lines.at(-1) || raw).slice(0, 220);
  if (/not logged in|codex login|log ?in (?:again|to)|sign in (?:again|with)|unauthori[sz]ed|\b401\b|refresh[_ ]token|token (?:has )?expired|auth\.json/i.test(raw))
    return new Error(`chatStorm non è collegato al tuo account ChatGPT, o l'accesso è scaduto. Apri Impostazioni, premi "Accedi con ChatGPT" e riprova. Dettaglio: ${detail}`);
  if (exit) return new Error(`Codex si è chiuso con un errore (${exit[1]})${detail ? `: ${detail}` : ''}`);
  return e instanceof Error ? e : new Error(m);
}

/**
 * Chat in streaming con Codex. Le istruzioni di brainstorming vanno nel primo messaggio del thread,
 * il contesto dalla mappa davanti a ogni messaggio.
 */
export async function codexStream({ prompt, threadId, system, turnSystem, extraSystem, onDelta, onStep, signal, settings, task, perms }) {
  const { Codex } = await loadSdk();
  const codex = client(Codex, task && perms?.browser ? { mcp_servers: { browser: browserServer(task.dir) } } : null);
  const opts = threadOptions(settings, task, task ? perms : null);
  const thread = threadId ? codex.resumeThread(threadId, opts) : codex.startThread(opts);
  const parts = [];
  if (!threadId) parts.push(`<istruzioni>\n${system}\n</istruzioni>`);
  if (turnSystem) parts.push(turnSystem);                 // regole della modalità (Esegui o brainstorming), a ogni messaggio
  if (extraSystem) parts.push(`<contesto_dalla_mappa>\n${extraSystem}\n</contesto_dalla_mappa>`);
  parts.push(prompt);

  let text = '', tid = threadId || null;
  const seen = new Map();
  try {
    await eachEvent(thread, parts.join('\n\n'), signal, (ev) => {
      if (ev.type === 'thread.started') tid = ev.thread_id;
      else if (/^item\./.test(ev.type) && ev.item?.type === 'agent_message') {
        const id = ev.item.id || 'msg';
        const prev = seen.get(id) ?? null;
        const cur = ev.item.text || '';
        if (prev === null && text && cur) { text += '\n\n'; onDelta?.('\n\n'); }
        const base = prev ?? '';
        if (cur.length > base.length && cur.startsWith(base)) { const d = cur.slice(base.length); text += d; onDelta?.(d); }
        seen.set(id, cur);
      } else if (/^item\./.test(ev.type) && ev.item) {
        const step = toStep(ev.item, ev.type, task?.dir);
        if (step) onStep?.(step);
      } else if (ev.type === 'turn.failed') throw new Error(ev.error?.message || 'Codex non è riuscito a rispondere');
      else if (ev.type === 'error') throw new Error(ev.message || 'Errore di Codex');
    });
  } catch (e) { throw friendly(e); }
  return { text: text.trim(), sessionId: tid || thread.id || null };
}

/** Chiamata singola (riassunti, icone, strumenti della mappa). */
export async function codexOneShot(prompt, settings, system) {
  const { Codex } = await loadSdk();
  const thread = client(Codex).startThread(threadOptions({ ...settings, webTools: 'false' }));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3 * 60_000);          // riassunti e icone: mai più di 3 minuti
  let last = '';
  try {
    await eachEvent(thread, `${system}\n\n${prompt}`, ctrl.signal, (ev) => {
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') last = ev.item.text || '';
      else if (ev.type === 'turn.failed') throw new Error(ev.error?.message || 'Codex non è riuscito a rispondere');
    });
    return last;
  } catch (e) { throw e?.aborted ? new Error('Codex non ha risposto in tempo') : friendly(e); }
  finally { clearTimeout(timer); }
}

/**
 * Task con le richieste di permesso: usa "codex app-server". Se Codex server non parte lancia StartError,
 * così chi chiama può ripiegare su codexStream (senza richieste, entro gli stessi limiti).
 */
export async function codexAppStream({ prompt, threadId, system, turnSystem, extraSystem, onDelta, onStep, onApproval, signal, settings, task, perms }) {
  const found = codexApp();
  if (!found) throw new StartError('programma Codex non trovato');
  const parts = [];
  if (turnSystem) parts.push(turnSystem);
  if (extraSystem) parts.push(`<contesto_dalla_mappa>\n${extraSystem}\n</contesto_dalla_mappa>`);
  parts.push(prompt);
  const withSystem = [`<istruzioni>\n${system}\n</istruzioni>`, ...parts].join('\n\n');   // per una conversazione nuova
  const config = { web_search: perms.web ? 'live' : 'disabled' };
  if (perms.browser) for (const [k, v] of Object.entries(browserServer(task.dir, perms.commands === 'ask'))) config[`mcp_servers.browser.${k}`] = v;
  try {
    return await appTurn({ bin: found.bin, pathDirs: found.pathDirs, env: cleanEnv(), threadId, dir: task.dir,
      input: threadId ? parts.join('\n\n') : withSystem, inputNew: withSystem,
      perms, config, model: settings.codexModel || null, signal, onDelta, onStep, onApproval });
  } catch (e) {
    if (e instanceof StartError || e?.aborted) throw e;
    throw friendly(e);
  }
}
export { StartError };
