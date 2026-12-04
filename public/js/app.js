// Avvio dell'app: lavagna, mappe ruotabili, barra laterale, pannello chat, impostazioni e strumenti AI.
import { api } from './api.js';
import { Board, iconHTML } from './board.js';
import { ChatPanel } from './chatpanel.js';
import { Viewer } from './viewer.js';
import { Overview } from './overview.js';
import { badgeOf, initials } from './badge.js';
import { t, tn, setLang, translateDOM, LANG } from './i18n.js';
import { permsFieldsHTML, wirePerms, fillPerms, readPerms } from './perms.js';
import * as G from './geom.js';

const $ = (id) => document.getElementById(id);
const chats = new Map();
const busyChats = new Set();          // chat in cui il modello sta rispondendo
const waitingChats = new Set();       // chat che aspettano un permesso o una risposta
let boardId = null;
let boardsCache = [];
let turning = false;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

// ---------- Avvisi ----------
let toastTimer;
function toast(msg, { spin = false, error = false, ms = 3500, action = null } = {}) {
  const t = $('toast');
  clearTimeout(toastTimer);
  t.hidden = false;
  t.className = error ? 'error' : '';
  t.innerHTML = (spin ? '<div class="spin"></div>' : '') + '<span></span>' + (action ? '<button type="button"></button>' : '');
  t.querySelector('span').textContent = msg;
  if (action) { const b = t.querySelector('button'); b.textContent = action.label; b.onclick = () => { t.hidden = true; action.fn(); }; }
  if (!spin) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  return () => { t.hidden = true; };
}
async function withSpinner(msg, fn) {
  const done = toast(msg, { spin: true });
  try { const r = await fn(); done(); return r; }
  catch (e) { done(); toast(e.message, { error: true, ms: 6000 }); return null; }
}

/** Finestra di conferma. Restituisce true se l'utente conferma. */
function confirmModal({ title, body, ok = 'Conferma' }) {
  const d = $('confirm-dialog');
  $('confirm-title').textContent = title;
  $('confirm-body').textContent = body;
  $('confirm-ok').textContent = ok;
  d.returnValue = '';
  d.showModal();
  $('confirm-cancel').focus();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true }));
}

// ---------- Salvataggio ----------
let saveTimer = null, savePromise = Promise.resolve(), viewTimer = null;
function scheduleSave(state) {
  clearTimeout(saveTimer);
  const id = boardId;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    savePromise = api.updateBoard(id, { state }).catch(e => toast(t('Salvataggio non riuscito: {msg}', { msg: e.message }), { error: true }));
  }, 350);
  renderChatList(); updateEmptyHint(); renderBoardList();
}
async function flushSave() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; savePromise = api.updateBoard(boardId, { state: board.state }); }
  await savePromise;
}

// ---------- Lavagna ----------
const board = new Board({
  getChat: (id) => chats.get(id),
  isBusy: (id) => busyChats.has(id),
  isWaiting: (id) => waitingChats.has(id),
  onSave: scheduleSave,
  onViewChange: (v) => {
    clearTimeout(viewTimer);
    const id = boardId;
    viewTimer = setTimeout(() => id && !turning && api.updateBoard(id, { viewport: v }).catch(() => {}), 600);
  },
  onSuggestions: (n) => {
    $('suggest-bar').hidden = !n;
    $('suggest-text').textContent = tn(n, '1 collegamento suggerito dall\'AI. Passa sopra l\'etichetta per leggere il motivo.',
      '{n} collegamenti suggeriti dall\'AI. Passa sopra un\'etichetta per leggere il motivo.');
  },
  onDeleteChats: (ids) => deleteChats(ids),
  actions: {
    openChat: (id) => panel.open(id),
    createChatAt: (p) => newChat(p),
    forkChat: (item) => forkChat(item.chatId),
    editIcon: async (id) => { if (panel.chatId !== id) await panel.open(id); panel.showIconEditor(); },
    bulkIcons: (kind, ids) => bulkIcons(kind, ids),
    merge: () => mergeSelection(),
    synthesis: () => synthesis(),
  },
});

const panel = new ChatPanel({
  chats,
  toast,
  getBoardId: () => boardId,
  beforeSend: flushSave,
  onOpenChange: (id) => {
    board.openChatId = id;
    board.els.forEach(el => { el.dataset.key = ''; });
    board.render(); renderChatList();
    setTimeout(() => board.applyView(), 0);
  },
  onChatUpdated: (c) => chatUpdated(c),
  onFork: (id) => forkChat(id),
  onDelete: (id) => deleteChats([id]),
  onLayout: () => board.applyView(),
  onPerms: (id) => openPermsDialog(id),
  onSplit: (id, messageId, sp) => openSplitDialog(id, messageId, sp),
  onOpenChat: (id) => openChatOnMap(id),
  onPreview: (chatId, path) => viewer.openFile(chatId, path),
  onPreviewContent: (src) => viewer.openContent(src),
});

// Pannello anteprime accanto alla chat (se la chat è a schermo intero, torna affiancata)
const viewer = new Viewer({
  toast,
  onOpen: () => { if (document.body.classList.contains('chat-full')) panel.toggleFull(false); },
});

const overview = new Overview({
  boards: () => boardsCache.map(b => (b.id === boardId ? { ...b, chat_count: liveChatCount() } : b)),
  states: async () => {
    await flushSave();
    const entries = await Promise.all(boardsCache.map(async b =>
      [b.id, b.id === boardId ? board.state : (await api.board(b.id).catch(() => null))?.state]));
    return new Map(entries);
  },
  currentId: () => boardId,
  getChat: (id) => chats.get(id),
  onOpen: async (id) => { if (id !== boardId) await switchBoard(id, 0); overview.close(); },
  onNew: async () => { await overview.close({ flyIn: false }); newBoard(); },
});
const openOverview = () => { if (!turning) overview.open().catch(e => toast(t('Vista non disponibile: {msg}', { msg: e.message }), { error: true })); };

function chatUpdated(c) {
  chats.set(c.id, { ...chats.get(c.id), ...c });
  board.render();
  if (panel.chatId === c.id) panel.renderHeader();
  renderChatList();
}

// ---------- Chat ----------
async function newChat(at) {
  const chat = await api.createChat({});
  chats.set(chat.id, chat);
  const it = board.addChatItem(chat.id, at || board.visibleCenter());
  await panel.open(chat.id);
  setTimeout(() => board.reveal(it.id), 60);
}

async function forkChat(chatId) {
  const src = board.state.items.find(i => i.type === 'chat' && i.chatId === chatId);
  const chat = await api.createChat({ forkOf: chatId });
  chats.set(chat.id, chat);
  const at = src ? { x: src.x + src.w * 1.5 + 170, y: src.y + src.w / 2 + 40 } : board.visibleCenter();
  const it = board.addChatItem(chat.id, at, src ? { w: src.w } : {});
  if (src) board.addEdge(src.id, it.id, { label: t('dirama'), color: 'purple' });
  await panel.open(chat.id);
  setTimeout(() => board.reveal(it.id), 60);
}

async function deleteChats(ids) {
  const list = ids.map(id => chats.get(id)).filter(Boolean);
  if (!list.length) return false;
  const ok = await confirmModal({
    title: list.length === 1 ? t('Eliminare la chat "{title}"?', { title: list[0].title }) : t('Eliminare {n} chat?', { n: list.length }),
    body: t('Le icone spariscono dalla mappa e dall\'elenco, e tutti i messaggi vengono cancellati. L\'operazione non si può annullare.'),
    ok: list.length === 1 ? t('Elimina chat') : t('Elimina {n} chat', { n: list.length }),
  });
  if (!ok) return false;
  for (const c of list) {
    try { await api.deleteChat(c.id); }
    catch (e) { toast(t('"{title}" non eliminata: {msg}', { title: c.title, msg: e.message }), { error: true }); continue; }
    chats.delete(c.id);
    board.removeChatEverywhere(c.id);
    if (panel.chatId === c.id) panel.close();
  }
  renderChatList();
  toast(list.length === 1 ? t('Chat eliminata') : t('Chat eliminate'));
  return true;
}

/** Azioni sulle icone di più chat: numeri in ordine di selezione, iniziali, o nuove icone disegnate dall'AI. */
async function bulkIcons(kind, ids) {
  if (kind === 'redraw') {
    const todo = ids.filter(id => chats.get(id)?.msg_count);
    if (!todo.length) return toast(t('Le chat selezionate sono vuote: scrivi almeno un messaggio'));
    for (let i = 0; i < todo.length; i++) {
      const done = toast(t('Disegno le icone ({i} di {n})…', { i: i + 1, n: todo.length }), { spin: true });
      try { chatUpdated(await api.icon(todo[i], false, 'svg')); }
      catch (e) { toast(e.message, { error: true }); } finally { done(); }
    }
    return toast(t('Icone ridisegnate'));
  }
  await Promise.all(ids.map((id, i) => {
    const c = chats.get(id); if (!c) return null;
    const base = badgeOf(c);
    const badge = kind === 'number' ? { ...base, kind: 'number', text: String(i + 1) } : { ...base, kind: 'letters', text: initials(c.title) };
    chatUpdated({ ...c, icon_mode: 'badge', badge: JSON.stringify(badge) });
    return api.updateChat(id, { icon_mode: 'badge', badge });
  }));
}

async function mergeSelection() {
  const items = board.selectedItems().filter(i => i.type !== 'frame');
  if (items.length < 2) return toast(t('Seleziona almeno due elementi da unire'));
  await flushSave();
  const chat = await withSpinner(t('Preparo il contesto con i riassunti…'), () => api.createChat({ mergeItems: items.map(i => i.id), boardId }));
  if (!chat) return;
  chats.set(chat.id, chat);
  const u = G.unionBounds(items);
  const it = board.addChatItem(chat.id, { x: u.x + u.w + 220, y: u.y + u.h / 2 });
  board.mutate(() => items.forEach(src => board.addEdge(src.id, it.id, { label: t('confluisce in'), color: 'green' }, { record: false })));
  await panel.open(chat.id);
  setTimeout(() => board.reveal(it.id), 60);
}

async function synthesis() {
  const sel = board.selectedItems().filter(i => i.type !== 'frame');
  const items = sel.length ? sel : board.state.items.filter(i => i.type !== 'frame');
  if (!items.length) return toast(t('La mappa è vuota'));
  await flushSave();
  const r = await withSpinner(sel.length ? t('Sintetizzo la selezione…') : t('Sintetizzo la mappa…'), () => api.synthesis(boardId, sel.map(i => i.id)));
  if (r?.markdown) board.addNoteText(r.markdown, G.unionBounds(items), 'blue');
}

async function aiAction(kind) {
  if (kind === 'merge') return mergeSelection();
  if (kind === 'synthesis') return synthesis();
  await flushSave();
  if (kind === 'links') {
    const r = await withSpinner(t('Cerco collegamenti tra le idee…'), () => api.suggestLinks(boardId));
    if (!r) return;
    if (!r.links.length) return toast(t('Nessun nuovo collegamento suggerito'));
    board.addSuggestions(r.links);
    board.fit();
  }
  if (kind === 'clusters') {
    const sel = board.selectedItems().filter(i => i.type !== 'frame').map(i => i.id);
    const r = await withSpinner(t('Raggruppo le idee per temi…'), () => api.clusters(boardId, sel.length > 1 ? sel : []));
    if (r?.groups?.length) board.applyClusters(r.groups);
  }
}

// ---------- Mappe e rotazione ----------
const boardIndex = (id) => boardsCache.findIndex(b => b.id === id);
const currentBoard = () => boardsCache.find(b => b.id === boardId);

async function loadBoards() { boardsCache = await api.boards(); }

function applyBoard(b) {
  boardId = b.id;
  localStorage.setItem('cc:board', b.id);
  const items = b.state.items.filter(i => i.type !== 'chat' || chats.has(i.chatId));
  const ids = new Set(items.map(i => i.id));
  board.load({ items, edges: b.state.edges.filter(e => ids.has(e.from) && ids.has(e.to)) }, b.viewport);
  if (panel.chatId && !items.some(i => i.chatId === panel.chatId)) panel.close();
  renderBoardList(); renderChatList(); renderFaceNav(); updateEmptyHint();
}

/** Passa a un'altra mappa ruotando il piano di 90° (dir: 1 avanti, -1 indietro, 0 senza animazione). */
async function switchBoard(id, dir = 0) {
  if (turning || !id || id === boardId) return;
  turning = true;
  try {
    if (boardId) {
      await flushSave();
      const cur = currentBoard(); if (cur) cur.chat_count = liveChatCount();
    }
    const dataP = api.board(id);
    const plane = $('plane');
    if (!dir || !boardId) { applyBoard(await dataP); return; }
    plane.classList.add('turning');
    board.setSelection([]);
    const reduce = reduceMotion.matches;
    plane.style.transformOrigin = `50% 50% ${-plane.offsetWidth / 2}px`;
    const out = plane.animate(reduce
      ? [{ opacity: 1 }, { opacity: 0 }]
      : [{ transform: 'rotateY(0deg)', filter: 'brightness(1)' }, { transform: `rotateY(${-90 * dir}deg)`, filter: 'brightness(.5)' }],
      { duration: reduce ? 120 : 340, easing: 'cubic-bezier(.55,0,.85,.35)', fill: 'forwards' });
    await out.finished;
    applyBoard(await dataP);
    out.cancel();
    const inn = plane.animate(reduce
      ? [{ opacity: 0 }, { opacity: 1 }]
      : [{ transform: `rotateY(${90 * dir}deg)`, filter: 'brightness(.5)' }, { transform: 'rotateY(0deg)', filter: 'brightness(1)' }],
      { duration: reduce ? 120 : 460, easing: 'cubic-bezier(.15,.75,.3,1)' });
    await inn.finished;
    plane.classList.remove('turning');
  } catch (e) {
    $('plane').classList.remove('turning');
    toast(t('Mappa non caricata: {msg}', { msg: e.message }), { error: true });
  } finally { turning = false; }
}
function rotate(step) {
  if (boardsCache.length < 2) return toast(t('C\'è una sola mappa: creane un\'altra con ＋ nel pannello a sinistra'));
  const i = boardIndex(boardId);
  const next = boardsCache[(i + step + boardsCache.length) % boardsCache.length];
  switchBoard(next.id, step);
}
function goToBoard(id) {
  const d = Math.sign(boardIndex(id) - boardIndex(boardId)) || 1;
  switchBoard(id, d);
}

function liveChatCount() { return new Set(board.state.items.filter(i => i.type === 'chat').map(i => i.chatId)).size; }

function renderBoardList() {
  const ul = $('board-list');
  if (ul.querySelector('li.renaming')) return;
  ul.innerHTML = '';
  for (const b of boardsCache) {
    const li = document.createElement('li');
    li.className = b.id === boardId ? 'active' : '';
    li.dataset.id = b.id;
    const n = b.id === boardId ? liveChatCount() : b.chat_count;
    li.innerHTML = `<span class="face"></span><span class="name"></span><span class="count">${n || ''}</span>
      <span class="acts"><button data-a="rename" title="${t('Rinomina')}">✎</button><button data-a="delete" title="${t('Elimina mappa')}">🗑</button></span>`;
    li.querySelector('.name').textContent = b.name;
    li.onclick = (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'rename') return startRename(b.id);
      if (a === 'delete') return deleteBoard(b);
      if (!li.classList.contains('renaming')) goToBoard(b.id);
    };
    li.querySelector('.name').ondblclick = (e) => { e.stopPropagation(); startRename(b.id); };
    ul.appendChild(li);
  }
}

function startRename(id) {
  renderBoardList();
  const li = $('board-list').querySelector(`li[data-id="${id}"]`);
  const b = boardsCache.find(x => x.id === id);
  if (!li || !b) return;
  li.classList.add('renaming');
  const input = document.createElement('input');
  input.value = b.name;
  input.setAttribute('aria-label', t('Nome della mappa'));
  li.querySelector('.name').replaceWith(input);
  input.focus(); input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    const name = input.value.trim();
    li.classList.remove('renaming');
    if (save && name && name !== b.name) {
      b.name = name;
      try { await api.updateBoard(id, { name }); } catch (e) { toast(t('Nome non salvato: {msg}', { msg: e.message }), { error: true }); }
    }
    renderBoardList(); renderFaceNav();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (e) => e.stopPropagation());
}

async function deleteBoard(b) {
  const n = b.id === boardId ? liveChatCount() : b.chat_count;
  const ok = await confirmModal({
    title: t('Eliminare la mappa "{name}"?', { name: b.name }),
    body: n ? tn(n, 'Verrà eliminata anche la chat che contiene, con tutti i messaggi. L\'operazione non si può annullare.',
      'Verranno eliminate anche le {n} chat che contiene, con tutti i messaggi. L\'operazione non si può annullare.')
      : t('La mappa e tutto ciò che contiene verranno eliminati. L\'operazione non si può annullare.'),
    ok: t('Elimina mappa'),
  });
  if (!ok) return;
  const wasCurrent = b.id === boardId;
  const idx = boardIndex(b.id);
  if (wasCurrent) { clearTimeout(saveTimer); saveTimer = null; await savePromise; }
  try {
    const r = await api.deleteBoard(b.id);
    for (const c of r.removedChats || []) { chats.delete(c); if (panel.chatId === c) panel.close(); }
  } catch (e) { return toast(t('Mappa non eliminata: {msg}', { msg: e.message }), { error: true }); }
  await loadBoards();
  if (wasCurrent) {
    const next = boardsCache[Math.min(idx, boardsCache.length - 1)];
    boardId = '__deleted__';
    await switchBoard(next.id, 1);
  } else { renderBoardList(); renderFaceNav(); }
  toast(t('Mappa eliminata'));
}

async function newBoard() {
  const b = await api.createBoard(t('Nuova mappa'));
  await loadBoards();
  await switchBoard(b.id, 1);
  startRename(b.id);
}

function renderFaceNav() {
  const b = currentBoard();
  $('face-name').textContent = b?.name || '';
  const dots = $('face-dots');
  dots.innerHTML = '';
  boardsCache.forEach((x) => {
    const d = document.createElement('button');
    d.className = x.id === boardId ? 'on' : '';
    d.title = x.name;
    d.onclick = () => goToBoard(x.id);
    dots.appendChild(d);
  });
  $('face-prev').disabled = $('face-next').disabled = boardsCache.length < 2;
}
function updateEmptyHint() { $('empty-hint').hidden = board.state.items.length > 0; }

// ---------- Chat della mappa (barra laterale) ----------
function renderChatList() {
  const q = $('chat-search').value.trim().toLowerCase();
  const itemOf = new Map();
  for (const i of board.state.items) if (i.type === 'chat' && chats.has(i.chatId)) itemOf.set(i.chatId, i.id);
  const all = [...itemOf.keys()].map(id => chats.get(id)).sort((a, b) => b.updated_at - a.updated_at);
  const list = all.filter(c => !q || `${c.title} ${c.summary || ''} ${c.keywords || ''}`.toLowerCase().includes(q));
  $('chat-count').textContent = all.length ? `(${all.length})` : '';
  const ul = $('chat-list');
  ul.innerHTML = '';
  if (!list.length) {
    ul.innerHTML = `<li class="empty">${q ? t('Nessuna chat corrisponde alla ricerca.') : t('Nessuna chat in questa mappa. Fai doppio clic sulla lavagna per crearne una.')}</li>`;
    return;
  }
  for (const c of list) {
    const li = document.createElement('li');
    li.className = panel.chatId === c.id ? 'open' : '';
    li.title = c.summary || '';
    const busyText = t(c.mode === 'task' ? 'ChatGPT sta lavorando…' : 'ChatGPT sta rispondendo…');
    const state = waitingChats.has(c.id) ? `<span class="wait-text">${t('Aspetta una tua risposta')}</span>`
      : busyChats.has(c.id) ? `<span class="busy-text">${busyText}</span>` : tn(c.msg_count, '1 messaggio', '{n} messaggi');
    li.innerHTML = `<div class="thumb">${iconHTML(c)}${c.mode === 'task' ? '<i class="task-mark">›_</i>' : ''}</div><div class="t"><div></div><small>${state}</small></div>
      <button class="del" title="${t('Elimina la chat')}">🗑</button>`;
    li.querySelector('.t div').textContent = c.title;
    li.onclick = (e) => {
      if (e.target.closest('.del')) return deleteChats([c.id]);
      board.focusItem(itemOf.get(c.id));
      panel.open(c.id);
    };
    ul.appendChild(li);
  }
}

// ---------- Impostazioni ----------
const STYLE_PRESETS = {
  'Flat': 'flat vector app icon, simple bold shapes, soft blue gradient background, centered symbol, no text',
  'Isometrico 3D': 'isometric 3D icon, soft clay render, pastel blue palette, studio lighting, plain background, no text',
  'Acquerello': 'watercolor illustration, loose brush strokes in blues, paper texture, centered subject, no text',
  'Pixel art': '16-bit pixel art icon, limited blue palette, crisp pixels, plain background, no text',
  'Line art': 'minimal line art icon, cobalt blue thick strokes on light background, no text',
};
let modelsCache = null;
/** Riempie i selettori dei modelli; un valore non in elenco va in "Altro…". */
async function fillModelSelects(s) {
  modelsCache ||= await api.models().catch(() => ({ codex: [] }));
  for (const sel of document.querySelectorAll('select[data-model]')) {
    const list = modelsCache[sel.dataset.model] || [];
    const custom = sel.parentNode.querySelector('.custom-model');
    const opt = (v, label) => { const o = document.createElement('option'); o.value = v; o.textContent = label; return o; };
    sel.replaceChildren(opt('', t('Predefinito')),
      ...list.filter(m => m.value && m.value !== 'default').map(m => opt(m.value, m.displayName + (m.description ? ` — ${t(m.description)}` : ''))),
      opt('__custom', t('Altro…')));
    const cur = s[sel.name] || '';
    const known = cur === '' || list.some(m => m.value === cur);
    sel.value = known ? cur : '__custom';
    custom.value = known ? '' : cur;
    custom.hidden = known;
    sel.onchange = () => { custom.hidden = sel.value !== '__custom'; if (!custom.hidden) custom.focus(); };
  }
}

async function openSettings() {
  const s = await api.settings();
  const f = $('settings-form');
  await fillModelSelects(s);
  fillPerms($('settings-perms'), { commands: s.permCommands, files: s.permFiles, dirs: parseList(s.permDirs), network: s.taskNetwork === 'true', browser: s.permBrowser === 'true' });
  allowedRules = parseList(s.allowedCommands); renderAllowed();
  for (const el of f.elements) {
    if (!el.name || !(el.name in s) || el.dataset.model || el.closest('[data-perms]')) continue;
    if (el.type === 'radio') el.checked = el.value === s[el.name];
    else if (el.type === 'checkbox') el.checked = s[el.name] === 'true';
    else el.value = s[el.name];
  }
  $('test-result').textContent = '';
  updateProviderFields();
  api.providers().then(p => {
    const el = $('codex-status'), c = p.codex;
    el.className = 'status ' + (c.loggedIn ? 'ok' : 'warn');
    el.textContent = t(c.loggedIn ? 'ChatGPT: collegato al tuo account.' : 'ChatGPT: non sei ancora collegato. Senza accesso le chat non possono rispondere.');
    $('login-open').hidden = c.loggedIn;
  }).catch(() => {});
  $('settings-dialog').showModal();
}
function readSettingsForm() {
  const p = readPerms($('settings-perms'));
  const out = { permCommands: p.commands, permFiles: p.files, permDirs: JSON.stringify(p.dirs), taskNetwork: p.network ? 'true' : 'false',
    permBrowser: p.browser ? 'true' : 'false', allowedCommands: JSON.stringify(allowedRules) };
  for (const el of $('settings-form').elements) {
    if (!el.name || el.closest('[data-perms]')) continue;
    if (el.type === 'radio') { if (el.checked) out[el.name] = el.value; }
    else if (el.type === 'checkbox') out[el.name] = el.checked ? 'true' : 'false';
    else if (el.dataset.model && el.value === '__custom') out[el.name] = el.parentNode.querySelector('.custom-model').value.trim();
    else out[el.name] = el.value.trim();
  }
  return out;
}
// ---------- Permessi (modalità Esegui) ----------
const parseList = (v) => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
const prettyPath = (p = '') => (panel.home && p.startsWith(panel.home) ? '~' + p.slice(panel.home.length) : p);
let allowedRules = [];
function renderAllowed() {
  $('allowed-list').innerHTML = allowedRules.length
    ? allowedRules.map((r, i) => `<li><code></code><button type="button" class="ghost" data-del="${i}" title="${t('Togli')}" aria-label="${t('Togli')}">✕</button></li>`).join('')
    : `<li class="none">${t('Nessuno per ora.')}</li>`;
  $('allowed-list').querySelectorAll('code').forEach((c, i) => { c.textContent = allowedRules[i].prefix.join(' ') + ' …'; });
}
/** Sceglie una cartella con la finestra del Mac (o, fuori dall'app, scrivendo il percorso). */
async function pickDir(from) {
  let p = await api.chooseFolder(from || panel.taskRoot || '', LANG);
  if (p === undefined) p = window.prompt(t('Percorso della cartella'), from || '');
  return p ? p.trim() : null;
}
let permsChatId = null;
async function openPermsDialog(chatId) {
  const c = chats.get(chatId); if (!c) return;
  let p = c.perms_effective;
  if (!p) { try { p = (await api.chat(chatId)).perms_effective; } catch (e) { return toast(e.message, { error: true }); } }
  permsChatId = chatId;
  fillPerms($('perms-fields'), p);
  $('perms-error').textContent = '';
  $('perms-intro').textContent = (p.custom ? t('Questa chat ha permessi suoi.') : t('Questa chat segue i permessi predefiniti delle Impostazioni.'))
    + ' ' + t(busyChats.has(chatId) ? 'Le modifiche valgono dalla prossima risposta.' : 'Valgono dalla prossima risposta.');
  $('perms-reset').hidden = !p.custom;
  $('perms-dialog').showModal();
}
async function savePerms(body) {
  try {
    const c = await api.updateChat(permsChatId, { perms: body });
    chatUpdated(c);
    $('perms-dialog').close();
    toast(body ? t('Permessi della chat salvati') : t('La chat ora segue i permessi predefiniti'));
  } catch (e) { $('perms-error').textContent = e.message; }
}
// ---------- Sotto-chat: la proposta di dividere il lavoro ----------
let splitCtx = null;                  // { chatId, messageId, split } della finestra aperta
async function openChatOnMap(chatId) {
  if (!chats.has(chatId)) return toast(t('Questa chat non c\'è più'), { error: true });
  const it = board.state.items.find(i => i.type === 'chat' && i.chatId === chatId);
  if (it) board.focusItem(it.id);
  await panel.open(chatId);
}
function openSplitDialog(chatId, messageId, sp) {
  if (!sp || sp.state !== 'proposed') return;
  if ($('split-dialog').open && splitCtx?.messageId === String(messageId)) return;
  if (document.querySelector('dialog[open]')) return;                 // un'altra finestra è aperta: la proposta resta nella chat
  splitCtx = { chatId, messageId: String(messageId), split: sp };
  const c = chats.get(chatId);
  $('split-reason').textContent = sp.reason || '';
  $('split-reason').hidden = !sp.reason;
  $('split-parts').innerHTML = sp.parts.map((p, i) => `<div class="sp-part"><label class="check" title="${t('Includi questa parte')}"><input type="checkbox" checked data-i="${i}"><span class="sp-n">${i + 1}</span></label>`
    + `<div class="sp-fields"><input class="sp-t" maxlength="80" spellcheck="false"><textarea class="sp-p" rows="3"></textarea></div></div>`).join('');
  $('split-parts').querySelectorAll('.sp-part').forEach((el, i) => { el.querySelector('.sp-t').value = sp.parts[i].title; el.querySelector('.sp-p').value = sp.parts[i].prompt; });
  const task = c?.mode === 'task';
  $('split-note').textContent = t('Ogni sotto-chat lavora con un contesto suo, in parallelo, ed è collegata a questa sulla mappa.')
    + (task && c.work_dir ? ' ' + t('I file finiscono in sottocartelle di {dir}.', { dir: prettyPath(c.work_dir) }) : '')
    + (c?.use_neighbor_context ? ' ' + t('Quando hanno finito, scrivi qui per riunire i risultati: questa chat legge i riassunti delle chat collegate.') : '');
  $('split-error').textContent = '';
  updateSplitCount();
  $('split-dialog').showModal();
}
function updateSplitCount() {
  const n = $('split-parts').querySelectorAll('input[type=checkbox]:checked').length;
  $('split-title').textContent = t('Dividere il lavoro in {n} sotto-chat?', { n });
  $('split-accept').textContent = n === 1 ? t('Apri 1 sotto-chat') : t('Dividi in {n} chat', { n });
  $('split-accept').disabled = !n;
}
async function decideSplit(action) {
  const ctx = splitCtx; if (!ctx) return;
  const parts = [...$('split-parts').querySelectorAll('.sp-part')].filter(el => el.querySelector('input[type=checkbox]').checked)
    .map(el => ({ title: el.querySelector('.sp-t').value.trim(), prompt: el.querySelector('.sp-p').value.trim() }));
  if (action === 'accept' && parts.some(p => !p.prompt)) { $('split-error').textContent = t('Ogni parte scelta ha bisogno di una richiesta.'); return; }
  $('split-accept').disabled = $('split-decline').disabled = true;
  try {
    await flushSave();
    const r = await api.split(ctx.chatId, ctx.messageId, { action, parts, boardId });
    splitCtx = null;
    $('split-dialog').close();
    if (action === 'accept') {
      for (const c of r.chats) chats.set(c.id, c);
      // le icone nascono accanto alla chat di partenza, sulla mappa in cui si trova
      if (!board.state.items.some(i => i.type === 'chat' && i.chatId === ctx.chatId) && r.boards?.length && !r.boards.includes(boardId)) await switchBoard(r.boards[0], 1);
      placeSubChats(ctx.chatId, r.chats);
      toast(tn(r.chats.length, 'Ho aperto 1 sotto-chat: lavora per conto suo.', 'Ho aperto {n} sotto-chat: lavorano in parallelo.'), { ms: 5000 });
    }
  } catch (e) {
    $('split-error').textContent = e.message;
    if (/già|already/i.test(e.message)) setTimeout(() => $('split-dialog').close(), 1500);
  } finally { $('split-accept').disabled = $('split-decline').disabled = false; updateSplitCount(); }
}
function placeSubChats(parentId, list) {
  const src = board.state.items.find(i => i.type === 'chat' && i.chatId === parentId);
  const w = src?.w || 96, gap = w + 86, n = list.length;
  const c0 = src ? { x: src.x + w * 1.5 + 230, y: src.y + w / 2 } : board.visibleCenter();
  const made = list.map((c, i) => board.addChatItem(c.id, { x: c0.x, y: c0.y + (i - (n - 1) / 2) * gap }, src ? { w } : {}));
  if (src) board.mutate(() => made.forEach(it => board.addEdge(src.id, it.id, { label: t('sotto-chat'), color: 'blue' }, { record: false })));
  board.setSelection([]); board.render(); renderChatList();
  setTimeout(() => board.fit(true, src ? [src, ...made] : made), 80);
}
/** Arriva una proposta (o cambia stato): la mostro se la chat è aperta, altrimenti lo dico con un avviso. */
function onSplitEvent({ chatId, messageId, split: sp }) {
  if (splitCtx?.chatId === chatId && (!sp || String(messageId) === splitCtx.messageId) && sp?.state !== 'proposed' && $('split-dialog').open) { splitCtx = null; $('split-dialog').close(); }
  if (panel.chatId === chatId && !panel.streaming) panel.reload(chatId).catch(() => {});
  if (sp?.state !== 'proposed') return;
  const c = chats.get(chatId), title = c?.title || t('Una chat');
  const open = async () => { await openChatOnMap(chatId); openSplitDialog(chatId, messageId, sp); };
  const notify = () => {
    if (document.hasFocus() || !('Notification' in window) || Notification.permission !== 'granted') return;
    try { const n = new Notification('chatStorm', { body: t('«{title}» propone di dividere il lavoro in {n} sotto-chat', { title, n: sp.parts.length }) }); n.onclick = () => { window.focus(); open(); }; } catch {}
  };
  if (panel.chatId === chatId) { setTimeout(() => openSplitDialog(chatId, messageId, sp), 250); return notify(); }
  toast(t('«{title}» propone di dividere il lavoro in {n} sotto-chat', { title, n: sp.parts.length }), { ms: 12000, action: { label: t('Rivedi'), fn: open } });
  notify();
}

/** Dopo aver cambiato i predefiniti: i permessi delle chat vanno riletti (quella aperta subito, le altre quando servono). */
function refreshOpenPerms() {
  for (const c of chats.values()) delete c.perms_effective;
  const id = panel.chatId;
  if (id) api.chat(id).then(d => chatUpdated({ id, perms_effective: d.perms_effective })).catch(() => {});
}
/** Una chat chiede un permesso: se non è aperta lo dico (e, con la finestra in secondo piano, anche con una notifica del Mac). */
function notifyApproval({ chatId }) {
  if (panel.chatId === chatId && document.hasFocus()) return;
  const c = chats.get(chatId), title = c?.title || t('Una chat');
  const open = () => { const it = board.state.items.find(i => i.chatId === chatId); if (it) board.focusItem(it.id); panel.open(chatId); };
  if (panel.chatId !== chatId) toast(t('«{title}» aspetta il tuo permesso', { title }), { ms: 12000, action: { label: t('Apri'), fn: open } });
  if (!document.hasFocus() && 'Notification' in window && Notification.permission === 'granted') {
    try { const n = new Notification('chatStorm', { body: t('«{title}» aspetta il tuo permesso', { title }), silent: false }); n.onclick = () => { window.focus(); open(); }; } catch {}
  }
}

function updateProviderFields() {
  const f = $('settings-form');
  const v = f.querySelector('[name=imageProvider]:checked')?.value;
  document.querySelectorAll('[data-provider]').forEach(d => { d.hidden = d.dataset.provider !== v; });
  const src = f.querySelector('[name=iconSource]:checked')?.value;
  document.querySelectorAll('[data-source]').forEach(d => { d.hidden = d.dataset.source !== src; });
}

// ---------- Collegamenti UI ----------
function wire() {
  $('btn-new-board').onclick = newBoard;
  $('face-prev').onclick = () => rotate(-1);
  $('face-next').onclick = () => rotate(1);
  $('face-all').onclick = openOverview;
  $('btn-overview').onclick = openOverview;
  $('face-name').onclick = openOverview;
  $('face-name').title = 'Vedi tutte le mappe (M)';
  $('chat-search').addEventListener('input', renderChatList);
  $('chat-search').addEventListener('keydown', (e) => e.stopPropagation());
  $('btn-collapse').onclick = () => { $('sidebar').classList.add('collapsed'); document.body.classList.add('sidebar-hidden'); $('btn-expand').hidden = false; board.applyView(); };
  $('btn-expand').onclick = () => { $('sidebar').classList.remove('collapsed'); document.body.classList.remove('sidebar-hidden'); $('btn-expand').hidden = true; board.applyView(); };

  document.querySelectorAll('[data-tool]').forEach(b => { b.onclick = () => board.setTool(b.dataset.tool); });
  $('add-chat').onclick = () => newChat();
  $('add-note').onclick = () => board.addItem('note', board.visibleCenter());
  $('add-text').onclick = () => board.addItem('text', board.visibleCenter());
  $('add-frame').onclick = () => {
    const sel = board.selectedItems().filter(i => i.type !== 'frame');
    if (sel.length) {
      const u = G.unionBounds(sel), pad = 40;
      board.addItem('frame', { x: u.x + u.w / 2, y: u.y + u.h / 2 }, { w: u.w + pad * 2, h: u.h + pad * 2 });
    } else board.addItem('frame', board.visibleCenter());
  };
  document.querySelectorAll('[data-layout]').forEach(b => { b.onclick = () => { closeMenus(); board.layout(b.dataset.layout); }; });
  document.querySelectorAll('[data-ai]').forEach(b => { b.onclick = () => { closeMenus(); aiAction(b.dataset.ai); }; });
  $('snap-toggle').onchange = (e) => { board.snapOn = e.target.checked; localStorage.setItem('cc:snap', e.target.checked ? '1' : ''); };
  $('undo').onclick = () => board.undo();
  $('redo').onclick = () => board.redo();
  $('zoom-in').onclick = () => board.zoomAt(1.2);
  $('zoom-out').onclick = () => board.zoomAt(1 / 1.2);
  $('zoom-label').onclick = () => board.fit();
  $('wheel-mode').onclick = () => setWheelMode(board.wheelMode === 'zoom' ? 'scroll' : 'zoom');
  $('suggest-accept').onclick = () => board.acceptAll();
  $('suggest-reject').onclick = () => board.rejectAll();

  const fileName = (ext) => `${(currentBoard()?.name || 'mappa').replace(/[\\/:*?"<>|]/g, '-')}.${ext}`;
  $('export-png').onclick = async () => {
    closeMenus();
    try { download(await board.exportPNG(), fileName('png')); }
    catch (e) { toast(e.message, { error: true }); }
  };
  // mappe portatili: copia, scarica, incolla, importa
  $('map-copy').onclick = () => { closeMenus(); copyMap(false); };
  $('map-download').onclick = async () => {
    closeMenus();
    try {
      const doc = await buildPortable(false);
      if (doc) download(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }), fileName('chatstorm.json'));
    } catch (e) { toast(e.message, { error: true }); }
  };
  $('map-paste').onclick = async () => {
    closeMenus();
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch { toast(t('Premi Ctrl+V sulla lavagna per incollare'), { ms: 5000 }); return; }
    pasteMap(text);
  };
  $('map-import').onclick = () => { closeMenus(); $('map-file').click(); };
  $('map-file').onchange = async (e) => {
    const file = e.target.files[0]; e.target.value = '';
    if (file) pasteMap(await file.text());
  };
  board.canvas.addEventListener('pointermove', (e) => { lastPointer = { x: e.clientX, y: e.clientY }; });
  board.canvas.addEventListener('pointerleave', () => { lastPointer = null; });
  const busyElsewhere = (e) => e.target.closest?.('input, textarea, [contenteditable="true"]') || document.querySelector('dialog[open]') || overview.isOpen;
  document.addEventListener('paste', (e) => {
    if (busyElsewhere(e)) return;
    const text = e.clipboardData?.getData('text/plain') || '';
    if (!looksPortable(text)) return;
    e.preventDefault();
    pasteMap(text, { at: lastPointer && board.toWorld(lastPointer.x, lastPointer.y) });
  });
  document.addEventListener('copy', (e) => {           // se la scorciatoia arriva dal menu Modifica dell'app
    if (busyElsewhere(e) || !board.sel.size || String(getSelection()).trim()) return;
    e.preventDefault(); copyMap(true);
  });

  document.querySelectorAll('.dropdown > button:not(#add-chat)').forEach(b => {
    b.onclick = (e) => { e.stopPropagation(); const d = b.parentNode; const open = d.classList.contains('open'); closeMenus(); d.classList.toggle('open', !open); };
  });
  document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.dropdown')) closeMenus(); });

  $('btn-settings').onclick = openSettings;
  $('login-start').onclick = startLogin;
  $('login-later').onclick = closeLogin;
  $('welcome-dialog').addEventListener('cancel', () => { clearTimeout(loginTimer); api.loginCancel().catch(() => {}); });
  $('login-open').onclick = () => { $('settings-dialog').close(); showLogin(); };
  $('show-licenses').onclick = () => { $('help-dialog').close(); showLicenses(); };
  $('btn-help').onclick = () => $('help-dialog').showModal();
  $('settings-form').addEventListener('change', (e) => { if (['imageProvider', 'iconSource'].includes(e.target.name)) updateProviderFields(); });
  $('style-presets').innerHTML = Object.keys(STYLE_PRESETS).map(k => `<button type="button" data-style="${k}">${t(k)}</button>`).join('');
  $('style-presets').onclick = (e) => { const k = e.target.dataset.style; if (k) $('settings-form').elements.iconStyle.value = STYLE_PRESETS[k]; };
  $('settings-save').onclick = async (e) => {
    e.preventDefault();
    const before = (await api.settings()).uiLang;
    let saved;
    try { saved = await api.saveSettings(readSettingsForm()); } catch (err) { return toast(t('Impostazioni non salvate: {msg}', { msg: err.message }), { error: true, ms: 7000 }); }
    $('settings-dialog').close();
    if (saved.uiLang !== before) { await flushSave(); location.reload(); return; }   // nuova lingua: ricarico l'interfaccia
    toast(t('Impostazioni salvate'));
    refreshOpenPerms();
  };
  // permessi: nelle Impostazioni (predefiniti) e nella finestra di ogni chat
  $('settings-perms').innerHTML = permsFieldsHTML('sp');
  $('perms-fields').innerHTML = permsFieldsHTML('cp', { web: true });
  const onPermError = (err) => toast(err.message, { error: true });
  wirePerms($('settings-perms'), { pickDir, pretty: prettyPath, onError: onPermError });
  wirePerms($('perms-fields'), { pickDir, pretty: prettyPath, onError: onPermError });
  $('allowed-list').onclick = (e) => { const d = e.target.closest('[data-del]'); if (d) { allowedRules.splice(+d.dataset.del, 1); renderAllowed(); } };
  $('perms-save').onclick = (e) => { e.preventDefault(); savePerms(readPerms($('perms-fields'))); };
  $('perms-reset').onclick = () => savePerms(null);
  // proposta di sotto-chat
  $('split-parts').addEventListener('change', updateSplitCount);
  $('split-accept').onclick = (e) => { e.preventDefault(); decideSplit('accept'); };
  $('split-decline').onclick = () => decideSplit('decline');
  $('split-dialog').addEventListener('close', () => { splitCtx = null; });
  $('test-image').onclick = async () => {
    await api.saveSettings(readSettingsForm());
    $('test-result').innerHTML = '<span class="spin" style="display:inline-block;vertical-align:middle"></span> ' + t('genero…');
    try { const r = await api.testImage(); $('test-result').innerHTML = `<img src="${r.dataUrl}" alt=""> ${t('Funziona')}`; }
    catch (err) { $('test-result').textContent = t('Non riuscita: {msg}', { msg: err.message }); }
  };

  window.addEventListener('keydown', (e) => {
    if (overview.isOpen && !document.querySelector('dialog[open]')) { if (overview.onKey(e)) e.preventDefault(); return; }
    const t = e.target;
    const typing = t.closest?.('input, textarea, [contenteditable="true"]') || document.querySelector('dialog[open]');
    if (e.key === 'Escape' && viewer.isOpen && !document.querySelector('dialog[open]') && !document.querySelector('.dropdown.open')) { viewer.close(); return; }
    if (e.key === 'Escape' && document.body.classList.contains('chat-full') && !document.querySelector('dialog[open]')) { panel.toggleFull(false); return; }
    if (e.key === 'Escape' && !typing) {
      if (board.sel.size || board.selEdge) board.setSelection([]);
      else if (!panel.el.hidden) panel.close();
      return;
    }
    if (typing || turning) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c' && board.sel.size && !String(getSelection()).trim()) {
      e.preventDefault(); copyMap(true); return;
    }
    if (e.key === ' ' && !board.space) { board.space = true; board.canvas.classList.add('space'); e.preventDefault(); return; }
    if (board.onKey(e)) { e.preventDefault(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'q') rotate(-1);
    else if (k === 'e') rotate(1);
    else if (k === 'm') openOverview();
    else if (k === 'v') board.setTool('select');
    else if (k === 'h') board.setTool('hand');
    else if (k === 'c') newChat();
    else if (k === 'n') board.addItem('note', board.visibleCenter());
    else if (k === 't') board.addItem('text', board.visibleCenter());
    else if (k === 'f') $('add-frame').click();
    else if (k === '?') $('help-dialog').showModal();
  });
  window.addEventListener('keyup', (e) => { if (e.key === ' ') { board.space = false; board.canvas.classList.remove('space'); } });
}
// ---------- Primo avvio: accesso a ChatGPT, nuove versioni, licenze ----------
let loginTimer = null;
function showLogin() {
  const d = $('welcome-dialog');
  $('login-status').hidden = true; $('login-link').hidden = true; $('login-start').disabled = false;
  if (!d.open) d.showModal();
}
async function pollLogin() {
  clearTimeout(loginTimer);
  if (!$('welcome-dialog').open) return;
  let st; try { st = await api.loginState(); } catch { st = null; }
  if (st?.loggedIn) { $('welcome-dialog').close(); toast(t('Collegato a ChatGPT: puoi iniziare')); return; }
  const status = $('login-status');
  if (st?.url && /^https:\/\//.test(st.url)) { $('login-link').hidden = false; $('login-link').querySelector('a').href = st.url; }
  if (st && !st.running) {
    status.hidden = false; status.className = 'status warn';
    status.textContent = t('Accesso non completato: {msg}', { msg: st.error || t('riprova') });
    $('login-start').disabled = false;
    return;
  }
  loginTimer = setTimeout(pollLogin, 1500);
}
async function startLogin() {
  const status = $('login-status');
  $('login-start').disabled = true;
  status.hidden = false; status.className = 'status'; status.textContent = t('Ho aperto il browser: completa l\'accesso lì, poi torna qui.');
  try { await api.loginStart(); pollLogin(); }
  catch (e) { status.className = 'status warn'; status.textContent = e.message; $('login-start').disabled = false; }
}
function closeLogin() { clearTimeout(loginTimer); api.loginCancel().catch(() => {}); $('welcome-dialog').close(); }
async function showLicenses() {
  $('licenses-text').textContent = '…';
  $('licenses-dialog').showModal();
  try {
    const l = await api.licenses();
    $('licenses-text').textContent = [l.license, l.thirdParty].filter(Boolean).join('\n\n' + '='.repeat(70) + '\n\n') || t('Testo non disponibile in questa versione.');
  } catch (e) { $('licenses-text').textContent = e.message; }
}
/** All'avvio dell'app: se manca l'accesso a ChatGPT lo propongo; poi guardo se c'è una versione più recente. */
function startupChecks(status) {
  if (status.version) $('app-version').textContent = `chatStorm ${status.version}`;
  api.providers().then(p => { if (!p.codex.loggedIn) showLogin(); }).catch(() => {});
  setTimeout(async () => {
    const u = await api.update().catch(() => null);
    if (!u?.latest || !/^https:\/\/github\.com\//.test(u.url || '')) return;
    const pill = $('update-pill');
    pill.textContent = t('Nuova versione {v}: scarica', { v: u.latest }); pill.href = u.url; pill.hidden = false;
  }, 4000);
}

// ---------- Mappe portatili: tutta la mappa (o la selezione) in un JSON che si copia e si incolla ----------
let lastPointer = null, lastCopy = 0;
const looksPortable = (text) => typeof text === 'string' && /^\s*\{/.test(text) && text.includes('"chatstorm"');
/** Chiede al motore il documento completo (elementi, frecce e chat con i messaggi). */
async function buildPortable(onlySelection) {
  const { items, edges } = board.portable(onlySelection);
  if (!items.length) { toast(t('La mappa è vuota: non c\'è niente da copiare'), { error: true }); return null; }
  return api.exportMap({ name: currentBoard()?.name, items, edges });
}
async function writeClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.cssText = 'position:fixed;left:-9999px;opacity:0';
  document.body.appendChild(ta); ta.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch {}
  ta.remove();
  return ok;
}
async function copyMap(onlySelection) {
  if (Date.now() - lastCopy < 400) return;
  lastCopy = Date.now();
  try {
    const doc = await buildPortable(onlySelection);
    if (!doc) return;
    if (!(await writeClipboard(JSON.stringify(doc, null, 2)))) throw new Error(t('Non riesco a scrivere negli appunti: usa "Scarica la mappa"'));
    toast(onlySelection
      ? tn(doc.items.length, '1 elemento copiato. Incollalo in una mappa con Ctrl+V.', '{n} elementi copiati. Incollali in una mappa con Ctrl+V.')
      : t('Mappa copiata. Incollala in un\'altra mappa con Ctrl+V, o in una chat con Claude.'), { ms: 5000 });
  } catch (e) { toast(e.message, { error: true }); }
}
/** Importa un documento JSON: crea le chat e mette gli elementi sulla lavagna, in `at` oppure accanto a quello che c'è già. */
async function pasteMap(text, { at = null } = {}) {
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!data?.chatstorm) { toast(t('Qui non c\'è una mappa di chatStorm da incollare'), { error: true }); return; }
  if (turning) return;
  const r = await withSpinner(t('Importo la mappa…'), () => api.importMap(data));
  if (!r) return;
  for (const c of r.chats) chats.set(c.id, c);
  const wasEmpty = !board.state.items.length;
  board.insertPortable(r.items, r.edges, at);
  if (wasEmpty) board.fit(); else if (!at) board.fit(true, r.items);
  renderChatList(); updateEmptyHint(); renderBoardList();
  toast(tn(r.items.length, '1 elemento incollato', '{n} elementi incollati'));
}

function closeMenus() { document.querySelectorAll('.dropdown.open').forEach(d => d.classList.remove('open')); }
function setWheelMode(m) {
  board.wheelMode = m; localStorage.setItem('cc:wheel', m);
  $('wheel-mode').textContent = t(m === 'zoom' ? 'Rotella: zoom' : 'Rotella: scorri');
  $('wheel-mode').title = t(m === 'zoom' ? 'La rotella fa zoom. Clic per farle scorrere la vista (zoom con Ctrl+rotella)' : 'La rotella scorre la vista, Ctrl+rotella o pizzico per lo zoom. Clic per cambiare');
}
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------- Avvio ----------
async function init() {
  if (/Electron/.test(navigator.userAgent)) document.body.classList.add('in-app');
  const status = await api.status();
  setLang(status.settings?.uiLang);
  panel.home = status.home || '';
  translateDOM(document.body);
  wire();
  setWheelMode(localStorage.getItem('cc:wheel') || 'zoom');
  board.snapOn = !!localStorage.getItem('cc:snap'); $('snap-toggle').checked = board.snapOn;
  if (status.mock) { $('mock-banner').hidden = false; document.body.classList.add('has-banner'); }
  for (const c of await api.chats()) chats.set(c.id, c);
  await loadBoards();
  const last = localStorage.getItem('cc:board');
  await switchBoard(boardsCache.some(b => b.id === last) ? last : boardsCache[0].id, 0);
  for (const id of await api.busy().catch(() => [])) busyChats.add(id);
  for (const id of await api.waiting().catch(() => [])) waitingChats.add(id);
  board.render(); renderChatList();
  if (!status.mock) startupChecks(status);
  if ('Notification' in window && Notification.permission === 'default' && document.body.classList.contains('in-app')) Notification.requestPermission().catch(() => {});
  let motorUp = true;
  api.events((ev) => {
    if (ev.type === 'chat-delta') panel.onDelta(ev.data);
    if (ev.type === 'chat-step') { panel.onStep(ev.data); viewer.onActivity(ev.data.chatId); }
    if (ev.type === 'chat-busy') {
      ev.data.busy ? busyChats.add(ev.data.chatId) : (busyChats.delete(ev.data.chatId), waitingChats.delete(ev.data.chatId));
      if (!ev.data.busy) viewer.onActivity(ev.data.chatId);
      board.render(); renderChatList();
      panel.onBusy(ev.data);
    }
    if (ev.type === 'chat') chatUpdated(ev.data);
    if (ev.type === 'chat-approval') { panel.onApproval(ev.data); notifyApproval(ev.data); }
    if (ev.type === 'chat-approval-done') panel.onApprovalDone(ev.data);
    if (ev.type === 'chat-split') onSplitEvent(ev.data);
    if (ev.type === 'chat-waiting') {
      ev.data.waiting ? waitingChats.add(ev.data.chatId) : waitingChats.delete(ev.data.chatId);
      board.render(); renderChatList();
    }
    if (ev.type === 'settings' && $('settings-dialog').open) api.settings().then(s => { allowedRules = parseList(s.allowedCommands); renderAllowed(); }).catch(() => {});
    if (ev.type === 'chat-deleted') {
      chats.delete(ev.data.id);
      board.removeChatEverywhere(ev.data.id);
      if (panel.chatId === ev.data.id) panel.close();
      renderChatList();
    }
  }, (up) => {
    // il motore non risponde: niente pannelli bloccati su "Stop"; quando torna, ricarico lo stato
    if (!up && motorUp) { motorUp = false; busyChats.clear(); waitingChats.clear(); board.render(); renderChatList(); panel.onMotorDown(); }
    else if (up && !motorUp) { motorUp = true; if (panel.chatId) panel.reload().catch(() => {}); }
  });
  window.addEventListener('beforeunload', () => {
    if (!saveTimer) return;
    fetch(`/api/boards/${boardId}`, { method: 'PATCH', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: board.state }) });
  });
}
init().catch(e => toast(t('Avvio non riuscito: {msg}', { msg: e.message }), { error: true, ms: 10000 }));
