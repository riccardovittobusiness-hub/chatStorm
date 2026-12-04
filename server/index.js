// Motore locale dell'app chatStorm: API, streaming, file dell'interfaccia. Lo avvia l'app per Mac (mac/electron/main.js)
// su un socket locale (un file, non una porta di rete): nessun browser può raggiungerlo. Solo la modalità simulata
// (npm run mock, per lo sviluppo) usa una porta e si apre nel browser.
import { createServer } from 'node:http';
import { unlinkSync, chmodSync, mkdirSync, readFileSync, createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join, extname, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as db from './db.js';
import { streamChat, MOCK } from './model.js';
import { codexStatus, codexLoginState, codexLoginStart, codexLoginCancel, CODEX_MODELS } from './codex.js';
import { checkUpdate } from './update.js';
import * as ai from './ai.js';
import { generateImage } from './images.js';
import * as portable from './portable.js';
import * as task from './task.js';
import * as perms from './perms.js';
import * as split from './split.js';
import { homedir } from 'node:os';

// Un errore imprevisto non deve spegnere il motore (la finestra resterebbe senza risposte): lo scrivo nel registro e vado avanti.
process.on('uncaughtException', (e) => console.error('[errore non gestito]', e?.stack || e));
process.on('unhandledRejection', (e) => console.error('[promessa non gestita]', e?.stack || e));

const PORT = Number(process.env.PORT || 4317);
const STARTED = Date.now();
const SOCKET = process.env.CHATSTORM_SOCKET || '';   // passato dall'app
if (!SOCKET && !MOCK) {
  console.error("\n  Il motore di chatStorm parte dall'app: npm run app.\n  Per provare l'interfaccia nel browser con risposte simulate: npm run mock\n");
  process.exit(1);
}
const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.json': 'application/json' };

// File delle cartelle di lavoro mostrati nel pannello anteprime
const TEXT = 'text/plain; charset=utf-8';
const RAW_MIME = { ...MIME, '.htm': MIME['.html'], '.gif': 'image/gif', '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.avif': 'image/avif',
  '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.mjs': MIME['.js'], '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' };
for (const e of ['.md', '.markdown', '.txt', '.csv', '.tsv', '.log', '.py', '.ts', '.tsx', '.jsx', '.sh', '.zsh', '.rb', '.go', '.rs', '.java', '.kt', '.swift',
  '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.sql', '.yaml', '.yml', '.toml', '.ini', '.xml', '.r', '.lua', '.pl', '.tex', '.env', '.gitignore']) RAW_MIME[e] ||= TEXT;
// Le pagine dei task girano isolate: niente accesso all'app né ai suoi dati, anche se un file venisse aperto da solo.
const SANDBOX = 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads';
async function serveWorkFile(res, chatId, kind, rel) {
  const chat = db.getChat(chatId);
  const abs = chat?.work_dir && task.insideDir(chat.work_dir, rel);
  if (!abs) return send(res, 404, { error: 'File non trovato nella cartella del task' });
  const st = await stat(abs);
  if (!st.isFile()) return send(res, 404, { error: 'Non è un file' });
  const ext = extname(abs).toLowerCase();
  const head = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (kind === 'preview') {
    const p = await task.makePreview(abs, ext);
    res.writeHead(200, { ...head, 'Content-Type': p.type, 'Content-Security-Policy': 'sandbox' });
    return res.end(p.data);
  }
  const type = RAW_MIME[ext] || 'application/octet-stream';
  if (!/^(image\/(?!svg)|video\/|audio\/|font\/|application\/pdf)/.test(type)) head['Content-Security-Policy'] = SANDBOX;   // SVG compreso: può contenere script
  res.writeHead(200, { ...head, 'Content-Type': type, 'Content-Length': st.size });
  createReadStream(abs).on('error', () => res.destroy()).pipe(res);
}

db.ensureDefaultBoard();
db.adoptOrphans();

// ---------- Eventi push (SSE) verso la finestra dell'app ----------
const clients = new Set();
function broadcast(type, data) {
  const payload = `data: ${JSON.stringify({ type, data })}\n\n`;
  for (const res of clients) res.write(payload);
}
const chatUpdated = (chat) => chat && broadcast('chat', { ...chat, perms_effective: perms.forChat(chat, db.getSettings()) });

// Avviato dall'app per Mac: si spegne da solo se nessuna finestra è aperta per N minuti.
const AUTO_EXIT_MIN = Number(process.env.CANVAS_AUTO_EXIT || 0);
let lastSeen = Date.now();
if (AUTO_EXIT_MIN > 0) {
  setInterval(() => {
    if (clients.size || busy.size) { lastSeen = Date.now(); return; }
    if (Date.now() - lastSeen > AUTO_EXIT_MIN * 60_000) {
      console.log(`Nessuna finestra aperta da ${AUTO_EXIT_MIN} minuti: chiudo il server.`);
      process.exit(0);
    }
  }, 30_000).unref();
}

// ---------- Lavori in background dopo una risposta ----------
const busy = new Set();
async function afterReply(chatId) {
  if (busy.has(chatId)) return;
  busy.add(chatId);
  try {
    const s = db.getSettings();
    const chat = db.getChat(chatId);
    const every = Math.max(2, Number(s.resummarizeEvery) || 6);
    const source = s.iconSource || 'svg';
    const wantsAuto = s.autoIcon === 'true' && chat.icon_status === 'none' && !chat.icon_mode;
    if (wantsAuto && source === 'badge') {
      chatUpdated(await ai.summarizeChat(chatId, s));
      chatUpdated(db.updateChat(chatId, { icon_mode: 'badge', icon_status: 'ready' }));
    } else if (wantsAuto && (source === 'svg' || s.imageProvider !== 'none')) {
      chatUpdated(await ai.generateIcon(chatId, s, { onUpdate: chatUpdated }));
    } else if (!chat.summary || chat.msg_count - chat.summarized_at_count >= every) {
      chatUpdated(await ai.summarizeChat(chatId, s));
    }
  } catch (e) {
    console.error('[afterReply]', e.message);
  } finally { busy.delete(chatId); }
}

// ---------- Utilità HTTP ----------
function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}
async function serveStatic(res, base, rel) {
  const file = normalize(join(base, rel));
  if (!file.startsWith(normalize(base))) return send(res, 403, { error: 'Vietato' });
  try {
    const st = await stat(file);
    if (st.isDirectory()) return serveStatic(res, base, join(rel, 'index.html'));
    res.writeHead(200, { 'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(await readFile(file));
  } catch { send(res, 404, { error: 'Non trovato' }); }
}

// ---------- Router ----------
const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
};

const VERSION = process.env.CHATSTORM_VERSION || '';           // la passa l'app; vuota in sviluppo
route('GET', '/api/status', () => ({ mock: MOCK, started: STARTED, version: VERSION, windows: clients.size, home: homedir(),
  platform: process.platform, settings: maskSettings(db.getSettings()) }));
route('GET', '/api/update', () => (MOCK ? { current: VERSION, latest: null } : checkUpdate(VERSION)));
route('GET', '/api/licenses', () => {
  const read = (f) => { try { return readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'); } catch { return ''; } };
  return { license: read('LICENSE.md'), thirdParty: read('LICENZE-TERZE-PARTI.txt') };
});
// Usato dall'app per Mac per spegnere un motore rimasto acceso da una chiusura brusca
route('POST', '/api/shutdown', () => { setTimeout(() => process.exit(0), 150); return { ok: true }; });

// Impostazioni
const SECRET = ['pollinationsKey', 'cloudflareToken'];
function maskSettings(s) {
  const out = { ...s };
  for (const k of SECRET) out[k] = s[k] ? '••••' + s[k].slice(-4) : '';
  return out;
}
route('GET', '/api/settings', () => maskSettings(db.getSettings()));
route('GET', '/api/providers', () => ({ codex: codexStatus() }));
// Accesso con ChatGPT dall'app: avvia, controlla e annulla "codex login"
route('GET', '/api/codex/login', () => codexLoginState());
route('POST', '/api/codex/login', () => codexLoginStart());
route('DELETE', '/api/codex/login', () => codexLoginCancel());
route('GET', '/api/models', () => ({ codex: CODEX_MODELS }));
route('PUT', '/api/settings', async ({ body }) => {
  for (const k of SECRET) if (typeof body[k] === 'string' && body[k].startsWith('••••')) delete body[k];
  // permessi predefiniti: valori ammessi, cartelle controllate, regole dei comandi ben formate
  if (body.permCommands !== undefined && !perms.COMMANDS.includes(body.permCommands)) delete body.permCommands;
  if (body.permFiles !== undefined && !perms.FILES.includes(body.permFiles)) delete body.permFiles;
  if (body.permDirs !== undefined) body.permDirs = JSON.stringify(perms.clean({ dirs: body.permDirs }).dirs);
  if (body.allowedCommands !== undefined) {
    const rules = (Array.isArray(body.allowedCommands) ? body.allowedCommands : JSON.parse(body.allowedCommands || '[]'))
      .filter(r => Array.isArray(r?.prefix) && r.prefix.length && r.prefix.every(t => typeof t === 'string' && t.length < 80)).slice(0, 200);
    body.allowedCommands = JSON.stringify(rules.map(r => ({ prefix: r.prefix.slice(0, 4), added: r.added || Date.now() })));
  }
  return maskSettings(db.saveSettings(body));
});
route('POST', '/api/images/test', async () => {
  const s = db.getSettings();
  const img = await generateImage('a small paper airplane, ' + s.iconStyle, s);
  return { ok: true, bytes: img.buffer.length, dataUrl: `data:image/${img.ext === 'svg' ? 'svg+xml' : img.ext};base64,${img.buffer.toString('base64')}` };
});

// Mappe
route('GET', '/api/boards', () => db.listBoards());
route('POST', '/api/boards', ({ body }) => db.createBoard(body.name || undefined));
route('GET', '/api/boards/:id', ({ id }) => db.getBoard(id) || Promise.reject(Object.assign(new Error('Mappa non trovata'), { status: 404 })));
route('PATCH', '/api/boards/:id', ({ id, body }) => db.updateBoard(id, body));
route('DELETE', '/api/boards/:id', ({ id }) => {
  const removedChats = db.deleteBoard(id);
  for (const c of removedChats) broadcast('chat-deleted', { id: c });
  db.ensureDefaultBoard();
  return { ok: true, removedChats };
});

// Chat
route('GET', '/api/chats', () => db.listChats());
route('GET', '/api/chats/:id', ({ id }) => {
  const chat = db.getChatPublic(id);
  if (!chat) throw Object.assign(new Error('Chat non trovata'), { status: 404 });
  const job = running.get(id);
  return { ...chat, messages: db.getMessages(id), busy: !!job, partial: job?.acc || '', steps: job ? [...job.steps.values()] : [],
    approvals: job ? [...job.approvals.values()].map(p => p.approval) : [], perms_effective: perms.forChat(chat, db.getSettings()),
    task_root: task.taskRoot(db.getSettings()) };
});
route('POST', '/api/chats', async ({ body }) => {
  // Nuova chat semplice, "dirama" (forkOf) o "unisci" (mergeItems + boardId)
  if (body.forkOf) {
    const parent = db.getChat(body.forkOf);
    if (!parent) throw new Error('Chat di partenza non trovata');
    // Codex non ha il "fork" della sessione: la nuova chat riceve la conversazione come contesto
    const tr = db.getMessages(parent.id).map(m => `${m.role === 'user' ? 'UTENTE' : 'ASSISTENTE'}: ${m.content}`).join('\n\n');
    const chat = db.createChat({ parentChatId: parent.id,
      seedContext: `Questa conversazione continua da un'altra chat. Ecco quanto detto finora:\n${tr.length > 12000 ? '[...]\n' + tr.slice(-12000) : tr}` });
    db.copyMessages(parent.id, chat.id);
    db.updateChat(chat.id, { title: `↳ ${parent.title}`.slice(0, 80) });
    return db.getChatPublic(chat.id);
  }
  if (body.mergeItems?.length && body.boardId) {
    const s = db.getSettings();
    const board = db.getBoard(body.boardId);
    const parts = [];
    for (const it of board.state.items.filter(i => body.mergeItems.includes(i.id))) {
      if (it.type === 'chat') {
        let c = db.getChat(it.chatId);
        if (c && !c.summary && c.msg_count) { try { c = { ...c, ...(await ai.summarizeChat(c.id, s)) }; } catch {} }
        if (c) parts.push(`- Chat "${c.title}": ${c.summary || '(vuota)'}`);
      } else if (it.text) parts.push(`- ${it.type === 'note' ? 'Nota' : 'Testo'}: ${it.text.slice(0, 500)}`);
    }
    const seed = `Questa conversazione nasce per far convergere queste idee dalla mappa:\n${parts.join('\n')}\nAiuta l'utente a integrarle, confrontarle e sintetizzarle.`;
    return db.createChat({ title: body.title || db.tr('Sintesi di idee'), seedContext: seed });
  }
  return db.createChat({ title: body.title });
});
route('PATCH', '/api/chats/:id', ({ id, body }) => {
  const patch = {};
  if (typeof body.title === 'string') { patch.title = body.title.slice(0, 80); patch.title_locked = 1; }
  if (body.use_neighbor_context !== undefined) patch.use_neighbor_context = body.use_neighbor_context ? 1 : 0;
  if (['svg', 'image', 'badge', null].includes(body.icon_mode)) patch.icon_mode = body.icon_mode;
  if (body.badge !== undefined) patch.badge = body.badge ? JSON.stringify(body.badge).slice(0, 400) : null;
  // Modalità Esegui e cartella di lavoro: non si cambiano mentre la chat sta lavorando
  if (body.mode !== undefined || body.work_dir !== undefined) {
    if (running.has(id)) throw Object.assign(new Error('Aspetta che la chat finisca il lavoro in corso'), { status: 409 });
    if (body.mode !== undefined) patch.mode = body.mode === 'task' ? 'task' : 'chat';
    if (body.work_dir !== undefined) patch.work_dir = body.work_dir ? task.checkWorkDir(body.work_dir) : null;
  }
  // Permessi della chat: null = torna ai predefiniti. Valgono dal prossimo messaggio.
  if (body.perms !== undefined) {
    if (body.perms === null) patch.perms = null;
    else {
      const cur = perms.forChat(db.getChat(id), db.getSettings());
      const next = { ...cur, ...perms.clean(body.perms) };
      delete next.custom;
      patch.perms = JSON.stringify(next);
    }
  }
  const chat = db.updateChat(id, patch);
  chatUpdated(chat);
  return { ...chat, perms_effective: perms.forChat(chat, db.getSettings()) };
});
// Risposta a una richiesta di permesso: accept (una volta) · session (per questa risposta / chat) · always (regola) · decline
route('POST', '/api/chats/:id/approvals/:aid', ({ id, aid, body }) => {
  const job = running.get(id);
  const p = job?.approvals.get(aid);
  if (!p) throw Object.assign(new Error('Questa richiesta non è più in attesa'), { status: 404 });
  return resolveApproval(id, job, p, body);
});
// File della cartella di lavoro di un task, e apertura con l'app predefinita del Mac o nel Finder
function workDirOf(id) {
  const chat = db.getChat(id);
  if (!chat) throw Object.assign(new Error('Chat non trovata'), { status: 404 });
  return chat.work_dir;
}
route('GET', '/api/chats/:id/files', async ({ id }) => { const dir = workDirOf(id); return { dir, files: dir ? await task.listFiles(dir) : [] }; });
route('POST', '/api/chats/:id/open', ({ id, body }) => {
  const dir = workDirOf(id);
  const abs = dir && task.insideDir(dir, body.path || '');
  if (!abs) throw Object.assign(new Error('File non trovato nella cartella del task'), { status: 404 });
  task.openPath(abs, !!body.reveal);
  return { ok: true };
});
route('POST', '/api/chats/:id/stop', ({ id }) => { running.get(id)?.ctrl.abort(); return { ok: true }; });
route('GET', '/api/busy', () => [...running.keys()]);
route('GET', '/api/waiting', () => [...new Set([...[...running.entries()].filter(([, j]) => j.approvals.size).map(([id]) => id), ...db.chatsWithProposal()])]);
// Proposta di divisione in sotto-chat: accept (con le parti, eventualmente modificate) o decline
route('POST', '/api/chats/:id/split/:mid', ({ id, mid, body }) => (body.action === 'accept' ? acceptSplit(id, mid, body) : declineSplit(id, mid, body)));
route('DELETE', '/api/chats/:id', ({ id }) => { running.get(id)?.ctrl.abort(); db.deleteChat(id); broadcast('chat-deleted', { id }); return { ok: true }; });
route('POST', '/api/chats/:id/summarize', async ({ id }) => {
  const chat = await ai.summarizeChat(id, db.getSettings());
  chatUpdated(chat);
  return chat;
});
route('POST', '/api/chats/:id/icon', async ({ id, body }) => {
  const mode = ['svg', 'image'].includes(body.mode) ? body.mode : undefined;
  const chat = await ai.generateIcon(id, db.getSettings(), { refreshPrompt: !!body.refreshPrompt, mode, onUpdate: chatUpdated });
  chatUpdated(chat);
  if (chat.icon_status === 'error') throw new Error(chat.icon_error);
  return chat;
});

// Strumenti della mappa
// Mappe portatili: esporta gli elementi che il client ha sulla lavagna (con le chat complete) e importa un documento JSON
route('POST', '/api/export', ({ body }) => portable.exportMap(body, db.getSettings().uiLang));
route('POST', '/api/import', ({ body }) => portable.importMap(body.data));

route('POST', '/api/ai/suggest-links', async ({ body }) => ({ links: await ai.suggestLinks(body.boardId, db.getSettings()) }));
route('POST', '/api/ai/clusters', async ({ body }) => ({ groups: await ai.clusterThemes(body.boardId, db.getSettings(), body.itemIds) }));
route('POST', '/api/ai/synthesis', async ({ body }) => ({ markdown: await ai.synthesize(body.boardId, db.getSettings(), body.itemIds) }));

// ---------- Messaggio in streaming ----------
// Le risposte continuano anche se il pannello si chiude o si cambia chat: si fermano solo con /stop.
const running = new Map();   // chatId -> { ctrl, acc, steps }
const setBusy = (chatId, busy) => broadcast('chat-busy', { chatId, busy });

/** Controlla che si possa rispondere ora in questa chat; restituisce l'errore (con lo stato HTTP) oppure null. */
function cannotRun(chatId, text) {
  if (!db.getChat(chatId)) return Object.assign(new Error('Chat non trovata'), { status: 404 });
  if (!text) return Object.assign(new Error('Messaggio vuoto'), { status: 400 });
  if (running.has(chatId)) return Object.assign(new Error('Il modello sta già rispondendo in questa chat'), { status: 409 });
  return null;
}
async function handleMessage(req, res, chatId) {
  const body = await readBody(req);
  const text = String(body.text || '').trim();
  const err = cannotRun(chatId, text);
  if (err) return send(res, err.status, { error: err.message });
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  let clientGone = false;
  res.on('close', () => { clientGone = true; });
  await runMessage(chatId, text, { boardId: body.boardId, emit: (type, data) => { if (!clientGone) res.write(`data: ${JSON.stringify({ type, data })}\n\n`); } });
  if (!clientGone) res.end();
}
/** Avvia una risposta senza nessuno che legga lo stream (sotto-chat, ripresa dopo un rifiuto): si segue con gli eventi. */
function startMessage(chatId, text, opts = {}) {
  const err = cannotRun(chatId, text);
  if (err) throw err;
  runMessage(chatId, text, opts).catch(e => console.error(`[chat ${chatId.slice(0, 8)}]`, e.message));
}

async function runMessage(chatId, text, { boardId = null, emit = () => {}, noSplit = false } = {}) {
  const chat = db.getChat(chatId);
  const job = { ctrl: new AbortController(), acc: '', steps: new Map(), approvals: new Map() };
  running.set(chatId, job);
  setBusy(chatId, true);

  if (db.expireProposals(chatId)) broadcast('chat-split', { chatId });   // scrivere di nuovo supera la proposta di divisione
  db.addMessage(chatId, 'user', text);
  const s = db.getSettings();
  const chatPerms = perms.forChat(chat, s);
  const extra = [chat.seed_context, chat.use_neighbor_context ? ai.neighborContext(chatId, boardId) : ''].filter(Boolean).join('\n\n');
  // Sotto-chat: il modello può proporre di dividere più richieste (non dentro una sotto-chat, e non dopo un rifiuto)
  const canSplit = s.splitChats !== 'false' && !chat.split_from && !noSplit;
  const filter = new split.SplitFilter((d) => { job.acc += d; emit('delta', d); broadcast('chat-delta', { chatId, d, len: job.acc.length }); });
  // Modalità Esegui: cartella di lavoro (creata al primo messaggio) e fotografia dei file, per sapere poi cosa è stato prodotto
  let dir = null, before = null;
  const meta = async () => {
    try {
      // un comando ancora in corso quando il lavoro si ferma resta "interrotto", non "in corso" per sempre
      const steps = [...job.steps.values()].filter(st => st.kind !== 'think').slice(-200)
        .map(st => (st.status === 'in_progress' ? { ...st, status: 'stopped' } : st));
      const files = dir && before ? await task.changedFiles(dir, before) : [];
      return steps.length || files.length ? { steps, files } : null;
    } catch (e) { console.error('[task] passi non salvati:', e.message); return null; }
  };
  // allo Stop smetto di aspettare anche la cartella (macOS può tenerla in sospeso mentre chiede il permesso)
  const abortable = (p) => new Promise((resolve, reject) => {
    if (job.ctrl.signal.aborted) return reject(new Error('Interrotto'));
    job.ctrl.signal.addEventListener('abort', () => reject(new Error('Interrotto')), { once: true });
    p.then(resolve, reject);
  });
  try {
    if (chat.mode === 'task') {
      dir = await abortable(task.ensureWorkDir(chat, text, s));
      if (dir !== chat.work_dir) chatUpdated(db.updateChat(chatId, { work_dir: dir }));
      before = await abortable(task.snapshot(dir));
    }
    const out = await streamChat({
      prompt: text, sessionId: chat.sdk_session_id,
      extraSystem: extra, settings: s, signal: job.ctrl.signal,
      task: dir ? { dir } : null, wasTask: !!chat.work_dir, perms: chatPerms, canSplit,
      onApproval: (req) => askApproval(chatId, job, req),
      onDelta: (d) => filter.push(d),
      onStep: (step) => { job.steps.set(step.id, step); broadcast('chat-step', { chatId, step }); },
    });
    filter.end();
    if (job.ctrl.signal.aborted) throw new Error('Interrotto');
    const final = split.extractSplit(out.text || job.acc);
    const proposal = canSplit ? (filter.found || final.split) : null;
    let m = await meta();
    if (proposal) m = { ...(m || {}), split: { ...proposal, state: 'proposed', original: text.slice(0, 6000) } };
    const reply = final.text || (proposal ? (proposal.reason || '') : '');
    const msgId = db.addMessage(chatId, 'assistant', reply || '(nessuna risposta)', 0, m);
    if (out.sessionId) db.updateChat(chatId, { sdk_session_id: out.sessionId, fork_from_session: null });
    if (proposal) broadcast('chat-split', { chatId, messageId: msgId, split: m.split });
    emit('done', db.getChatPublic(chatId));
    chatUpdated(db.getChatPublic(chatId));
    afterReply(chatId);
  } catch (e) {
    const stopped = job.ctrl.signal.aborted;
    try {
      filter.end();
      const m = await meta();
      if (!db.getChat(chatId)) { /* chat eliminata mentre lavorava: niente da salvare */ }
      else if (job.acc || (stopped && m)) db.addMessage(chatId, 'assistant', job.acc + (db.getSettings().uiLang === 'en' ? '\n\n_(stopped)_' : '\n\n_(interrotto)_'), 0, m);
      else if (!stopped) db.addMessage(chatId, 'assistant', `_(Errore: ${String(e.message || e).slice(0, 400)})_`, 0, m);
      if (!stopped) console.error(`[chat ${chatId.slice(0, 8)}]`, String(e.message || e).slice(0, 400));
      chatUpdated(db.getChatPublic(chatId));
    } catch (e2) { console.error('[chat] errore nel salvare la risposta:', e2.message); }
    emit('error', stopped ? 'Interrotto' : String(e.message || e));
  } finally {
    for (const [aid, p] of job.approvals) { p.resolve('cancel'); broadcast('chat-approval-done', { chatId, id: aid }); }
    job.approvals.clear();
    running.delete(chatId);
    setBusy(chatId, false);
    broadcast('chat-waiting', { chatId, waiting: proposalWaiting(chatId) });
  }
}
const proposalWaiting = (chatId) => { try { return db.chatsWithProposal().includes(chatId); } catch { return false; } };

// ---------- Divisione in sotto-chat ----------
/** La proposta di una risposta, se è ancora da decidere. */
function proposalOf(chatId, messageId) {
  const msg = db.getMessage(Number(messageId));
  if (!msg || msg.chat_id !== chatId || !msg.meta?.split) throw Object.assign(new Error('Proposta non trovata'), { status: 404 });
  if (msg.meta.split.state !== 'proposed') throw Object.assign(new Error('Questa proposta è già stata decisa'), { status: 409 });
  if (running.has(chatId)) throw Object.assign(new Error('Aspetta che la chat finisca la risposta in corso'), { status: 409 });
  return msg;
}
/** Accetta: crea le sotto-chat (stessa modalità, sottocartelle della cartella della chat, stessi permessi) e le fa partire. */
function acceptSplit(chatId, messageId, body) {
  const msg = proposalOf(chatId, messageId);
  const parent = db.getChat(chatId);
  const parts = split.cleanParts(body.parts ?? msg.meta.split.parts);
  if (!parts.length) throw Object.assign(new Error('Scegli almeno una parte'), { status: 400 });
  const original = msg.meta.split.original || '';
  const created = parts.map((p, i) => db.createChat({
    title: p.title, parentChatId: parent.id, splitFrom: parent.id, mode: parent.mode,
    seedContext: split.seedFor(parent, original, parts, i),
    workDir: parent.mode === 'task' && parent.work_dir ? join(parent.work_dir, split.subFolderName(p.title, i)) : null,
    perms: parent.perms || null,
  }));
  const meta = { ...msg.meta, split: { ...msg.meta.split, parts, state: 'accepted', chats: created.map(c => c.id) } };
  db.setMessageMeta(msg.id, meta);
  for (const c of created) chatUpdated(c);
  broadcast('chat-split', { chatId, messageId: msg.id, split: meta.split });
  broadcast('chat-waiting', { chatId, waiting: proposalWaiting(chatId) });
  // ognuna parte con la sua richiesta; se una non parte le altre vanno avanti
  created.forEach((c, i) => { try { startMessage(c.id, parts[i].prompt, { boardId: body.boardId || null }); } catch (e) { console.error('[split]', e.message); } });
  return { chats: created.map(c => db.getChatPublic(c.id)), boards: db.boardsWithChat(chatId) };
}
/** Rifiuta: la chat continua da sola, con un messaggio che lo dice al modello. */
function declineSplit(chatId, messageId, body) {
  const msg = proposalOf(chatId, messageId);
  const meta = { ...msg.meta, split: { ...msg.meta.split, state: 'declined' } };
  db.setMessageMeta(msg.id, meta);
  broadcast('chat-split', { chatId, messageId: msg.id, split: meta.split });
  broadcast('chat-waiting', { chatId, waiting: proposalWaiting(chatId) });
  if (body.continue !== false) startMessage(chatId, split.DECLINE_TEXT[db.getSettings().uiLang === 'en' ? 'en' : 'it'], { boardId: body.boardId || null, noSplit: true });
  return { ok: true };
}

// ---------- Richieste di permesso (comandi, file, accessi in più, browser, domande) ----------
// "Per questa chat": comandi e strumenti consentiti finché chatStorm resta aperto (Codex lo ricorderebbe solo per una risposta)
const chatAllow = new Map();                              // chatId → { rules: [{prefix}], exact: Set, tools: Set }
const allowOf = (id) => { if (!chatAllow.has(id)) chatAllow.set(id, { rules: [], exact: new Set(), tools: new Set() }); return chatAllow.get(id); };
const toolKey = (r) => `${r.server || ''}/${r.tool || ''}`;
const shellOf = (c = '') => String(c).replace(/^(?:\/bin\/)?(?:ba|z)?sh -l?c (['"])([\s\S]*)\1$/, '$2');
function askApproval(chatId, job, req) {
  if (job.ctrl.signal.aborted) return Promise.resolve('cancel');
  const s = db.getSettings();
  const mine = chatAllow.get(chatId);
  if (req.type === 'command') {
    const rule = perms.allowedBy(s.allowedCommands, req.command);
    if (rule) {                                           // "consentito sempre": niente domanda, ma resta traccia nei passi
      noteStep(chatId, job, { text: `Consentito in automatico (regola «${rule.prefix.join(' ')}»)`, ok: true, detail: shellOf(req.command), verdict: 'rule', what: 'command', rule: rule.prefix });
      return Promise.resolve('accept');
    }
    const own = mine && (perms.allowedBy(mine.rules, req.command) || (mine.exact.has(req.command) && { prefix: [] }));
    if (own) {
      noteStep(chatId, job, { text: own.prefix.length ? `Consentito per questa chat (regola «${own.prefix.join(' ')}»)` : 'Consentito per questa chat', ok: true, detail: shellOf(req.command), verdict: 'chat', what: 'command', rule: own.prefix });
      return Promise.resolve('accept');
    }
  }
  if (req.type === 'elicitation' && req.tool && mine?.tools.has(toolKey(req))) {
    noteStep(chatId, job, { text: `Consentito per questa chat: ${req.tool}`, ok: true, detail: [req.tool, req.params?.url].filter(Boolean).join(' · '), verdict: 'chat', what: 'elicitation' });
    return Promise.resolve('accept');
  }
  const aid = Math.random().toString(36).slice(2, 10);
  const approval = { id: aid, chatId, createdAt: Date.now(), ...req,
    rule: req.type === 'command' ? perms.suggestRule(req.command, req.amendment) : null };
  delete approval.amendment;
  return new Promise((resolve) => {
    job.approvals.set(aid, { approval, resolve });
    broadcast('chat-approval', { chatId, approval });
    broadcast('chat-waiting', { chatId, waiting: true });
    // Stop mentre aspetta: la richiesta si chiude subito come annullata
    job.ctrl.signal.addEventListener('abort', () => {
      if (!job.approvals.delete(aid)) return;
      resolve('cancel');
      broadcast('chat-approval-done', { chatId, id: aid });
      broadcast('chat-waiting', { chatId, waiting: job.approvals.size > 0 });
    }, { once: true });
  });
}
function noteStep(chatId, job, { text, ok, detail, verdict, what, rule = null }) {
  const step = { id: `ap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, kind: 'approval', text, ok, verdict, what, rule,
    detail: detail ? String(detail).slice(0, 300) : null };
  job.steps.set(step.id, step);
  broadcast('chat-step', { chatId, step });
}
const LABEL = { command: 'il comando', files: 'le modifiche ai file', permissions: 'l\'accesso richiesto', elicitation: 'l\'azione nel browser', question: 'la domanda' };
function resolveApproval(chatId, job, p, body = {}) {
  const a = p.approval;
  let decision = ['accept', 'session', 'always', 'decline'].includes(body.decision) ? body.decision : 'decline';
  let result;
  if (a.type === 'question') {
    result = body.answers && typeof body.answers === 'object' ? body.answers : {};
    decision = Object.keys(result).length ? 'accept' : 'decline';
  } else if (decision === 'always' && a.type === 'command' && a.rule) {
    const s = db.getSettings();
    const rules = JSON.parse(s.allowedCommands || '[]');
    if (!rules.some(r => r.prefix.join(' ') === a.rule.join(' '))) rules.push({ prefix: a.rule, added: Date.now() });
    db.saveSettings({ allowedCommands: JSON.stringify(rules) });
    broadcast('settings', {});
    result = 'accept';
  } else if (decision === 'session') {
    result = 'acceptForSession';
    if (a.type === 'command') { const m = allowOf(chatId); if (a.rule) m.rules.push({ prefix: a.rule }); else m.exact.add(a.command); }
    if (a.type === 'elicitation' && a.tool) allowOf(chatId).tools.add(toolKey(a));
    if (a.type === 'permissions') {                       // "per questa chat": lo ricordo nei permessi della chat
      const chat = db.getChat(chatId);
      if (chat) {
        const cur = perms.forChat(chat, db.getSettings()); delete cur.custom;
        if (a.permissions?.network?.enabled) cur.network = true;
        const write = a.permissions?.fileSystem?.write || [];
        for (const d of write) { try { cur.dirs = [...new Set([...(cur.dirs || []), task.checkWorkDir(d)])]; } catch {} }
        chatUpdated(db.updateChat(chatId, { perms: JSON.stringify(cur) }));
      }
    }
  } else result = decision === 'accept' || decision === 'always' ? 'accept' : 'decline';
  const ok = a.type === 'question' ? decision === 'accept' : result !== 'decline';
  const what = a.type === 'command' ? shellOf(a.command) : null;
  noteStep(chatId, job, {
    text: ok ? (decision === 'always' ? `Consentito sempre: «${a.rule.join(' ')}»` : decision === 'session' ? `Consentito per questa chat: ${LABEL[a.type] || 'la richiesta'}`
      : `Consentito: ${LABEL[a.type] || 'la richiesta'}`) : `Rifiutato: ${LABEL[a.type] || 'la richiesta'}`,
    ok, detail: what || (a.type === 'question' && ok && !a.questions?.some(q => q.secret) ? Object.values(result).join(', ') : null) || (a.tool ? [a.tool, a.params?.url].filter(Boolean).join(' · ') : null) || a.message || a.reason || null,
    verdict: !ok ? 'decline' : decision, what: a.type, rule: decision === 'always' ? a.rule : null,
  });
  job.approvals.delete(a.id);
  p.resolve(result);
  broadcast('chat-approval-done', { chatId, id: a.id });
  broadcast('chat-waiting', { chatId, waiting: job.approvals.size > 0 });
  return { ok: true };
}

// ---------- Server ----------
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  let path; try { path = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'Indirizzo non valido' }); }
  // Modalità simulata su porta: solo pagine servite da questo server possono usare l'API (niente siti esterni né DNS rebinding).
  // Sul socket dell'app non serve: lo raggiungono solo i programmi del tuo utente.
  if (!SOCKET) {
    const local = new RegExp(`^(localhost|127\\.0\\.0\\.1):${PORT}$`);
    if (!local.test(req.headers.host || '')) return send(res, 403, { error: 'Host non consentito' });
    if (path.startsWith('/api/') && req.method !== 'GET') {
      const origin = req.headers.origin;
      if (origin && !local.test(origin.replace(/^http:\/\//, ''))) return send(res, 403, { error: 'Origine non consentita' });
    }
  }
  try {
    if (path === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': ok\n\n');
      clients.add(res); lastSeen = Date.now();
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      req.on('close', () => { clients.delete(res); clearInterval(ping); lastSeen = Date.now(); });
      return;
    }
    const m = path.match(/^\/api\/chats\/([^/]+)\/message$/);
    if (m && req.method === 'POST') return await handleMessage(req, res, m[1]);
    const wf = path.match(/^\/api\/chats\/([^/]+)\/(raw|preview)\/(.+)$/);
    if (wf && req.method === 'GET') return await serveWorkFile(res, wf[1], wf[2], wf[3]);
    if (path.startsWith('/icons/')) return await serveStatic(res, db.ICON_DIR, path.slice('/icons/'.length));
    if (!path.startsWith('/api/')) return await serveStatic(res, PUBLIC, path === '/' ? 'index.html' : path.slice(1));

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const match = path.match(r.re);
      if (!match) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, match[i + 1]]));
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      return send(res, 200, await r.handler({ ...params, body }));
    }
    send(res, 404, { error: 'Endpoint non trovato' });
  } catch (e) {
    console.error('[api]', req.method, path, e.message);
    if (!res.headersSent) send(res, e.status || 500, { error: String(e.message || e) });
    else res.end();
  }
});
if (SOCKET) {
  try { unlinkSync(SOCKET); } catch {}               // socket rimasto da una chiusura brusca (l'app controlla prima che non sia in uso)
  mkdirSync(dirname(SOCKET), { recursive: true });
  server.listen(SOCKET, ready);
} else server.listen(PORT, '127.0.0.1', ready);

function ready() {
  if (SOCKET) { try { chmodSync(SOCKET, 0o600); } catch {} }
  console.log(SOCKET ? `\n  chatStorm  →  motore pronto per l'app\n` : `\n  chatStorm  →  http://localhost:${PORT}   (modalità simulata)\n`);
}
