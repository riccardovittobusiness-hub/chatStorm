// Pannello laterale della chat: messaggi in streaming, riassunto, icona, diramazione.
// In modalità Esegui mostra anche il lavoro dell'agente: piano, comandi, ricerche, file modificati e file prodotti.
import { api } from './api.js';
import { md } from './md.js';
import { iconHTML } from './board.js';
import { badgeOf, BADGE_COLORS, SHAPES, KINDS, initials } from './badge.js';
import { t, tn, LANG } from './i18n.js';
import { PREVIEW_LANGS } from './viewer.js';
import { approvalHTML, approvalDecision, permsChip, permsTitle } from './perms.js';

const $ = (id) => document.getElementById(id);
const esc = (s = '') => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const MOTOR_DOWN = 'Il motore di chatStorm non risponde. Chiudi chatStorm (Cmd+Q) e riaprilo: le chat salvate restano.';
const fmtSize = (n = 0) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

// ---------- Passi del lavoro (modalità Esegui) ----------
const STATUS = { completed: '<span class="st ok">✓</span>', failed: '<span class="st ko">✕</span>', in_progress: '<span class="st run"><i></i></span>', stopped: '<span class="st">–</span>' };
const CHANGE = { add: 'Creato', update: 'Modificato', delete: 'Eliminato' };
const ICON = {
  search: '<svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.3" fill="none" stroke="currentColor" stroke-width="2"/><path d="m10.4 10.4 3.4 3.4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  edit: '<svg viewBox="0 0 16 16"><path d="M3 13l.9-3.4 7-7 2.5 2.5-7 7z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
  tool: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.4" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 1.8v2.4M8 11.8v2.4M1.8 8h2.4M11.8 8h2.4M3.6 3.6l1.7 1.7M10.7 10.7l1.7 1.7M3.6 12.4l1.7-1.7M10.7 5.3l1.7-1.7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
};
function stepRow(s) {
  const st = STATUS[s.status] || '';
  if (s.kind === 'cmd') {
    const cmd = String(s.command || ''), multi = cmd.includes('\n');
    const out = s.output ? esc(s.output) : `<i>${t('Nessun output')}</i>`;
    const exit = s.status === 'failed' && s.exit != null ? `<div class="exit">${t('Codice di uscita {n}', { n: s.exit })}</div>` : '';
    return `<details class="act cmd ${esc(s.status)}" data-id="${esc(s.id)}"><summary><span class="ico">›_</span><code>${esc(cmd.split('\n')[0].slice(0, 160))}${multi ? ' …' : ''}</code>${st}</summary>`
      + `<pre>${multi ? esc(cmd) + '\n\n' : ''}${out}</pre>${exit}</details>`;
  }
  if (s.kind === 'search') return `<div class="act search"><span class="ico">${ICON.search}</span><span class="tx">${t('Cerca sul web')}: ${esc(s.query)}</span>${st}</div>`;
  if (s.kind === 'edit') {
    const parts = (s.changes || []).map(c => c.kind === 'delete' ? `${t('Eliminato')} ${esc(c.path)}` : `${t(CHANGE[c.kind] || 'Modificato')} <a href="#" data-file="${esc(c.path)}">${esc(c.path)}</a>`);
    return `<div class="act edit"><span class="ico">${ICON.edit}</span><span class="tx">${parts.join(', ')}</span>${st}</div>`;
  }
  if (s.kind === 'tool') return `<div class="act tool"><span class="ico">${ICON.tool}</span><span class="tx">${esc(s.name)}${s.error ? ' · ' + esc(s.error) : ''}</span>${st}</div>`;
  if (s.kind === 'error') return `<div class="act error"><span class="ico">!</span><span class="tx">${esc(s.message)}</span></div>`;
  if (s.kind === 'approval') {
    const detail = s.detail ? ` <code>${esc(s.detail)}</code>` : '';
    return `<div class="act approval ${s.ok ? 'yes' : 'no'}" title="${esc(s.detail || '')}"><span class="ico">${s.ok ? '✓' : '✕'}</span><span class="tx">${esc(verdictText(s))}${detail}</span></div>`;
  }
  return '';
}
const WHAT = { command: 'il comando', files: 'le modifiche ai file', permissions: 'l\'accesso richiesto', elicitation: 'l\'azione nel browser', question: 'la domanda' };
/** Testo di una decisione presa (o applicata da una regola) durante il lavoro. */
function verdictText(s) {
  const what = t(WHAT[s.what] || 'la richiesta'), rule = (s.rule || []).join(' ');
  if (s.what === 'question') return t(s.ok ? 'Hai risposto' : 'Domanda saltata');
  switch (s.verdict) {
    case 'rule': return t('Consentito in automatico (regola «{rule}»)', { rule });
    case 'chat': return rule ? t('Consentito in questa chat (regola «{rule}»)', { rule }) : t('Consentito in questa chat: {what}', { what });
    case 'always': return t('Consentito sempre: «{rule}»', { rule });
    case 'session': return s.what === 'files' ? t('Consentito per tutta la risposta: {what}', { what }) : t('Consentito in questa chat: {what}', { what });
    case 'accept': return t('Consentito: {what}', { what });
    case 'decline': return t('Rifiutato: {what}', { what });
    default: return s.text || '';
  }
}
function stepsHTML(steps, { live = false, thinking = null } = {}) {
  const plan = steps.filter(s => s.kind === 'plan').pop();
  const acts = steps.filter(s => s.kind !== 'plan' && s.kind !== 'think');
  let h = '';
  if (plan?.items?.length) {
    const done = plan.items.filter(i => i.done).length;
    const now = live ? plan.items.findIndex(i => !i.done) : -1;
    h += `<div class="plan"><div class="plan-h">${t('Piano')}<small>${done}/${plan.items.length}</small></div><ol>`
      + plan.items.map((i, k) => `<li class="${i.done ? 'done' : k === now ? 'now' : ''}">${esc(i.text)}</li>`).join('') + '</ol></div>';
  }
  if (acts.length) {
    const failed = acts.filter(a => a.status === 'failed').length;
    h += `<details class="acts"${live ? ' open' : ''}><summary>${tn(acts.length, '1 passo', '{n} passi')}`
      + `${failed ? ` <span class="ko">· ${tn(failed, '1 non riuscito', '{n} non riusciti')}</span>` : ''}</summary>`
      + `<div class="acts-list">${acts.map(stepRow).join('')}</div></details>`;
  }
  if (live && thinking) h += `<div class="thinking">${esc(thinking)}</div>`;
  return h;
}
/** Proposta di dividere il lavoro in sotto-chat, dentro la risposta: da rivedere, accettata, rifiutata o superata. */
function splitHTML(sp, mid, inherited, chats) {
  const n = sp.parts?.length || 0;
  const ico = '<span class="sc-ico" aria-hidden="true"><i></i><i></i><i></i></span>';
  if (sp.state === 'accepted') {
    const chips = (sp.chats || []).map((id, i) => `<button type="button" class="sc-chip" data-open-chat="${esc(id)}">${esc(chats.get(id)?.title || sp.parts?.[i]?.title || '')}</button>`).join('');
    return `<div class="split-card done">${'<div class="sc-h">' + ico}<b>${tn(n, 'Diviso in 1 sotto-chat', 'Diviso in {n} sotto-chat')}</b></div><div class="sc-chips">${chips}</div></div>`;
  }
  const list = `<ol class="sc-list">${(sp.parts || []).map(p => `<li>${esc(p.title)}</li>`).join('')}</ol>`;
  if (sp.state === 'proposed' && !inherited) {
    return `<div class="split-card" data-mid="${esc(mid)}"><div class="sc-h">${ico}<b>${tn(n, 'Propone 1 sotto-chat', 'Propone di dividere il lavoro in {n} sotto-chat')}</b></div>${list}`
      + `<div class="sc-btns"><button type="button" class="primary" data-split-review>${t('Rivedi la proposta')}</button></div></div>`;
  }
  const note = sp.state === 'declined' ? t('Divisione rifiutata: il lavoro continua in questa chat.') : t('Proposta superata dal messaggio successivo.');
  return `<div class="split-card off"><div class="sc-h">${ico}<b>${note}</b></div>${list}</div>`;
}
function filesHTML(files) {
  if (!files?.length) return '';
  return `<div class="files"><div class="files-h">${tn(files.length, '1 file prodotto', '{n} file prodotti')}</div>` + files.map(f => {
    const name = f.path.split('/').pop();
    const ext = name.includes('.') ? name.split('.').pop().slice(0, 4).toUpperCase() : '';
    const where = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) + ' · ' : '';
    return `<div class="file" data-file="${esc(f.path)}" title="${esc(f.path)}"><span class="ext">${esc(ext || '•')}</span>`
      + `<span class="nm"><b>${esc(name)}</b><small>${esc(where)}${t(f.kind === 'update' ? 'modificato' : 'nuovo')} · ${fmtSize(f.size)}</small></span>`
      + `<button type="button" data-preview>${t('Anteprima')}</button><button type="button" class="ghost" data-open title="${t('Apri con l\'app del Mac')}">${t('Apri')}</button>`
      + `<button type="button" class="ghost" data-reveal title="${t('Mostra nel Finder')}">Finder</button></div>`;
  }).join('') + '</div>';
}

export class ChatPanel {
  constructor(o) {
    this.o = o; // { getBoardId, onOpenChange(chatId|null), onFork(chatId), onDelete(chatId), toast, chats }
    this.chatId = null; this.streaming = false; this.live = null;
    this.approvals = new Map();                            // richieste di permesso in attesa per la chat aperta
    this.splits = new Map();                               // proposte di sotto-chat nei messaggi mostrati (id messaggio → proposta)
    this.el = $('chat-panel'); this.list = $('cp-messages'); this.input = $('cp-input');
    $('cp-close').onclick = () => this.close();
    $('cp-expand').onclick = () => this.toggleFull();
    $('cp-form').onsubmit = (e) => { e.preventDefault(); this.streaming ? this.stop() : this.send(); };
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!this.streaming) this.send(); }
      if (e.key === 'Escape') this.input.blur();
    });
    $('cp-title').addEventListener('change', async (e) => {
      const chat = await api.updateChat(this.chatId, { title: e.target.value.trim() || t('Senza titolo') });
      this.o.chats.set(chat.id, chat); this.o.onChatUpdated(chat);
    });
    $('cp-title').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
    $('cp-neighbors').onchange = (e) => api.updateChat(this.chatId, { use_neighbor_context: e.target.checked });
    // Modalità: Brainstorm (ragiona) o Esegui (lavora in una cartella del Mac)
    $('cp-mode').onclick = (e) => { const m = e.target.closest('[data-mode]')?.dataset.mode; if (m) this.setMode(m); };
    $('cp-folder-open').onclick = () => this.openFolder();
    $('cp-folder-change').onclick = () => this.changeFolder();
    // file citati nei passi o prodotti dal task: clic per l'anteprima; "Apri" con l'app del Mac; "Finder" per mostrarli nella cartella
    this.list.addEventListener('click', (e) => {
      const card = e.target.closest('.ap');
      if (card) return this.answer(card, e.target);
      const review = e.target.closest('[data-split-review]');
      if (review) { const mid = review.closest('[data-mid]').dataset.mid; return this.o.onSplit?.(this.chatId, mid, this.splits.get(mid)); }
      const other = e.target.closest('[data-open-chat]');
      if (other) { e.preventDefault(); return this.o.onOpenChat?.(other.dataset.openChat); }
      const tool = e.target.closest('.pre-tools button');
      if (tool) return this.codeTool(tool);
      const f = e.target.closest('[data-file]');
      if (!f || !this.chatId) return;
      e.preventDefault();
      const outside = e.target.closest('[data-open], [data-reveal]');
      if (!outside) return this.o.onPreview?.(this.chatId, f.dataset.file);
      api.openFile(this.chatId, f.dataset.file, !!e.target.closest('[data-reveal]'))
        .catch(err => this.o.toast(t('Non riesco ad aprire il file: {msg}', { msg: err.message }), { error: true, ms: 6000 }));
    });
    $('cp-files').onclick = () => this.showFiles();
    $('cp-perms').onclick = () => this.o.onPerms?.(this.chatId);
    $('cp-wait-go').onclick = () => this.list.querySelector('.ap')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    this.list.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.matches('.ap input')) { e.preventDefault(); this.answer(e.target.closest('.ap'), e.target.closest('.ap').querySelector('[data-d="answer"]')); }
    });
    $('cp-info-toggle').onclick = () => { const hide = !$('cp-info').hidden; $('cp-info').hidden = hide; if (!hide) this.renderIconEditor(); };
    $('cp-fork').onclick = () => this.o.onFork(this.chatId);
    $('cp-delete').onclick = () => this.o.onDelete(this.chatId);
    $('cp-icon').onclick = () => this.showIconEditor();
    $('cp-reicon').onclick = () => this.regenIcon(false, 'image');
    $('cp-reicon-full').onclick = () => this.regenIcon(true, 'image');
    $('ie-draw').onclick = () => this.regenIcon(false, 'svg');
    $('ie-draw-full').onclick = () => this.regenIcon(true, 'svg');
    this.buildBadgeEditor();
    $('cp-resummarize').onclick = async () => {
      const done = this.o.toast(t('Riassumo la chat…'), { spin: true });
      try { const c = await api.summarize(this.chatId); this.o.chats.set(c.id, c); this.o.onChatUpdated(c); done(); }
      catch (e) { done(); this.o.toast(e.message, { error: true }); }
    };
  }

  // ---------- Blocchi di codice nelle risposte: Copia e Anteprima (come gli artifact) ----------
  decorateCode(root) {
    root.querySelectorAll('pre').forEach(pre => {
      if (pre.parentElement?.classList.contains('pre-wrap')) return;
      const code = pre.textContent;
      let lang = PREVIEW_LANGS[pre.dataset.lang] || null;
      if (!lang && /^\s*(<!doctype html|<html[\s>])/i.test(code)) lang = 'html';
      if (!lang && /^\s*<svg[\s>]/i.test(code)) lang = 'svg';
      const wrap = document.createElement('div');
      wrap.className = 'pre-wrap';
      pre.replaceWith(wrap); wrap.append(pre);
      wrap.insertAdjacentHTML('beforeend', `<div class="pre-tools"><button type="button" data-act="copy">${t('Copia')}</button>`
        + (lang ? `<button type="button" class="prev" data-act="preview" data-lang="${lang}">${t('Anteprima')}</button>` : '') + '</div>');
    });
  }
  async codeTool(btn) {
    const code = btn.closest('.pre-wrap')?.querySelector('pre')?.textContent || '';
    if (btn.dataset.act === 'copy') {
      try { await navigator.clipboard.writeText(code); } catch {
        const ta = document.createElement('textarea'); ta.value = code; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
      }
      return this.o.toast(t('Copiato'));
    }
    const lang = btn.dataset.lang;
    const c = this.o.chats.get(this.chatId);
    this.o.onPreviewContent?.({ title: t('{lang} da "{chat}"', { lang: lang.toUpperCase(), chat: c?.title || t('chat') }), lang, content: code });
  }
  /** Pulsante "File": apre in anteprima il file più recente della cartella di lavoro. */
  async showFiles() {
    const id = this.chatId; if (!id) return;
    try {
      const { files } = await api.files(id);
      if (!files.length) return this.o.toast(t('La cartella è ancora vuota.'));
      this.o.onPreview?.(id, files[0].path);
    } catch (e) { this.o.toast(e.message, { error: true }); }
  }

  // ---------- Modalità Esegui ----------
  isTask(c = this.o.chats.get(this.chatId)) { return c?.mode === 'task'; }
  pretty(p = '') { return this.home && p.startsWith(this.home) ? '~' + p.slice(this.home.length) : p; }
  async setMode(mode) {
    const c = this.o.chats.get(this.chatId);
    if (!c || (c.mode || 'chat') === mode) return;
    try {
      await this.patch({ mode });
      if (this.list.querySelector('.empty-chat')) this.renderMessages([]);
      if (mode === 'task') this.o.toast(c.work_dir ? t('Modalità Esegui: lavoro in {dir}', { dir: this.pretty(c.work_dir) })
        : t('Modalità Esegui: al primo messaggio creo una cartella in {dir}', { dir: this.pretty(this.taskRoot) }), { ms: 5000 });
    } catch (e) { this.o.toast(e.message, { error: true, ms: 6000 }); }
  }
  async openFolder() {
    const c = this.o.chats.get(this.chatId);
    if (!c?.work_dir) return this.o.toast(t('La cartella nasce con il primo messaggio. Per usarne una tua premi Cambia.'), { ms: 5000 });
    api.openFile(c.id, '', false).catch(e => this.o.toast(e.message, { error: true }));
  }
  async changeFolder() {
    const c = this.o.chats.get(this.chatId); if (!c) return;
    let p = await api.chooseFolder(c.work_dir || this.taskRoot, LANG);
    if (p === undefined) p = window.prompt(t('Percorso della cartella in cui lavora questa chat'), c.work_dir || '');   // fuori dall'app
    if (!p) return;
    try {
      await this.patch({ work_dir: p });
      this.o.toast(t('Da ora questa chat lavora in {dir}', { dir: this.pretty(p) }), { ms: 4500 });
    } catch (e) { this.o.toast(e.message, { error: true, ms: 7000 }); }
  }
  renderMode(c) {
    const task = this.isTask(c);
    document.querySelectorAll('#cp-mode [data-mode]').forEach(b => { const on = b.dataset.mode === (task ? 'task' : 'chat'); b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
    this.el.classList.toggle('task', task);
    $('cp-folder').hidden = !task;
    if (task) {
      const dir = c.work_dir;
      $('cp-folder-name').textContent = dir ? dir.split('/').filter(Boolean).pop() : t('Nuova cartella in {dir}', { dir: this.pretty(this.taskRoot || '') });
      $('cp-folder-open').title = dir ? `${this.pretty(dir)}\n${t('Apri la cartella nel Finder')}` : t('La cartella nasce con il primo messaggio');
      $('cp-folder-open').classList.toggle('pending', !dir);
      $('cp-files').hidden = !dir;
      this.renderPerms(c);
    }
    this.input.placeholder = task ? t('Descrivi il compito. ChatGPT fa un piano, esegue i passi e crea i file nella cartella.')
      : t('Scrivi a ChatGPT. Invio per inviare, Shift+Invio per andare a capo.');
    if (!this.streaming) $('cp-send').textContent = t(task ? 'Esegui' : 'Invia');
  }

  renderPerms(c = this.o.chats.get(this.chatId)) {
    const p = c?.perms_effective, chip = permsChip(p), b = $('cp-perms');
    b.querySelector('span:last-child').textContent = chip.text;
    b.dataset.level = chip.level;
    b.classList.toggle('custom', !!p?.custom);
    b.title = `${permsTitle(p, (x) => this.pretty(x))}\n\n${t('Clic per cambiarli')}`;
  }

  // ---------- Richieste di permesso ----------
  /** Una richiesta nuova (evento del motore) per la chat aperta. */
  onApproval({ chatId, approval }) {
    if (chatId !== this.chatId || !approval) return;
    if (!this.live) { if (!this.streaming) { this.reload(chatId).catch(() => {}); return; } this.startLive(chatId, ''); }
    this.approvals.set(approval.id, approval);
    this.paintApprovals(true);
  }
  onApprovalDone({ chatId, id }) {
    if (chatId !== this.chatId || !this.approvals.delete(id)) return;
    this.paintApprovals();
  }
  paintApprovals(scroll = false) {
    const box = this.live?.el.querySelector('.approvals');
    if (box) {
      for (const el of box.querySelectorAll('.ap')) if (!this.approvals.has(el.dataset.aid)) el.remove();
      for (const a of this.approvals.values()) {
        if (box.querySelector(`[data-aid="${CSS.escape(a.id)}"]`)) continue;
        box.insertAdjacentHTML('beforeend', approvalHTML(a, { pretty: (p) => this.pretty(p) }));
        const card = box.lastElementChild;
        if (scroll) setTimeout(() => { card.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); card.querySelector('input')?.focus(); }, 60);
      }
    }
    $('cp-wait').hidden = !this.approvals.size;
    $('cp-wait-text').textContent = this.approvals.size > 1 ? t('ChatGPT aspetta {n} tue risposte', { n: this.approvals.size }) : t('ChatGPT aspetta la tua risposta');
  }
  async answer(card, target) {
    if (card.classList.contains('sending')) return;
    const body = target && approvalDecision(card, target);
    if (!body) return;
    const id = this.chatId, aid = card.dataset.aid;
    card.classList.add('sending');
    card.querySelectorAll('button, input').forEach(b => { b.disabled = true; });
    try {
      await api.approve(id, aid, body);
      if (body.decision === 'always') this.o.toast(t('Fatto: i comandi che iniziano così ora partono senza chiedere. Li trovi in Impostazioni, Permessi.'), { ms: 5500 });
    } catch (e) {
      if (!/non .*attesa|404/i.test(e.message)) this.o.toast(t('Risposta non inviata: {msg}', { msg: e.message }), { error: true, ms: 6000 });
      if (this.chatId === id) { this.approvals.delete(aid); this.paintApprovals(); }
    }
  }

  async regenIcon(refreshPrompt, mode = 'svg') {
    const id = this.chatId;
    const chat = this.o.chats.get(id);
    if (!chat?.msg_count) return this.o.toast(t('Scrivi almeno un messaggio prima di creare l\'icona'));
    const what = mode === 'svg' ? t('Disegno l\'icona…') : t('Genero l\'immagine…');
    const done = this.o.toast(refreshPrompt ? t('Riassumo la chat. ') + what : what, { spin: true });
    try { const c = await api.icon(id, refreshPrompt, mode); this.o.chats.set(c.id, c); this.o.onChatUpdated(c); done(); }
    catch (e) { done(); this.o.toast(t('Icona non creata: {msg}', { msg: e.message }), { error: true, ms: 7000 }); }
  }

  // ---------- Editor dell'icona ----------
  showIconEditor() {
    $('cp-info').hidden = false;
    this.pane = null;
    this.renderIconEditor();
    $('cp-info').scrollTop = 0;
  }
  currentMode(c) {
    if (c.icon_mode === 'badge' || !c.icon_path) return 'badge';
    return c.icon_path.endsWith('.svg') ? 'svg' : 'image';
  }
  buildBadgeEditor() {
    $('ie-kind').innerHTML = Object.entries(KINDS).map(([k, v]) => `<button data-v="${k}">${t(v)}</button>`).join('');
    $('ie-shape').innerHTML = Object.entries(SHAPES).map(([k, v]) => `<button data-v="${k}" title="${t(v)}"><i class="bdg-${k}"></i></button>`).join('');
    $('ie-colors').innerHTML = BADGE_COLORS.map(c => `<button data-v="${c}" style="background:${c}" title="${c}"></button>`).join('');
    $('ie-modes').onclick = (e) => {
      const m = e.target.closest('[data-mode]')?.dataset.mode; if (!m) return;
      const c = this.o.chats.get(this.chatId);
      this.pane = m;
      if (m === 'badge') this.saveBadge({});
      else if (this.currentMode({ ...c, icon_mode: null }) === m && c.icon_mode === 'badge') this.patch({ icon_mode: m });   // torna all'icona già creata
      this.renderIconEditor();
    };
    const pick = (id, key, transform = (v) => v) => {
      $(id).onclick = (e) => { const v = e.target.closest('[data-v]')?.dataset.v; if (v) this.saveBadge({ [key]: transform(v) }); };
    };
    pick('ie-shape', 'shape'); pick('ie-colors', 'color'); pick('ie-style', 'style');
    $('ie-kind').onclick = (e) => {
      const k = e.target.closest('[data-v]')?.dataset.v; if (!k) return;
      const c = this.o.chats.get(this.chatId);
      const text = k === 'number' ? '1' : k === 'symbol' ? '★' : initials(c.title);
      this.saveBadge({ kind: k, text });
    };
    $('ie-color').oninput = (e) => this.saveBadge({ color: e.target.value });
    $('ie-text').oninput = (e) => {
      const b = badgeOf(this.o.chats.get(this.chatId));
      let v = e.target.value;
      if (b.kind === 'number') v = v.replace(/\D/g, '').slice(0, 3);
      else if (b.kind === 'letters') v = v.toUpperCase().slice(0, 3);
      e.target.value = v;
      this.saveBadge({ text: v });
    };
  }
  /** Aggiorna subito l'anteprima e salva (con un breve ritardo) il badge. */
  saveBadge(change) {
    const c = this.o.chats.get(this.chatId); if (!c) return;
    const badge = { ...badgeOf(c), ...change };
    const local = { ...c, icon_mode: 'badge', badge: JSON.stringify(badge) };
    this.o.chats.set(c.id, local); this.o.onChatUpdated(local);
    this.pane = 'badge';
    clearTimeout(this.badgeTimer);
    const id = c.id;
    this.badgeTimer = setTimeout(() => api.updateChat(id, { icon_mode: 'badge', badge }).catch(e => this.o.toast(e.message, { error: true })), 300);
  }
  async patch(p) {
    const c = await api.updateChat(this.chatId, p);
    this.o.chats.set(c.id, c); this.o.onChatUpdated(c);
  }
  renderIconEditor() {
    const c = this.o.chats.get(this.chatId); if (!c) return;
    const shown = this.currentMode(c);
    const pane = this.pane || shown;
    $('ie-preview').innerHTML = iconHTML(c);
    document.querySelectorAll('#ie-modes [data-mode]').forEach(b => { b.classList.toggle('on', b.dataset.mode === pane); b.classList.toggle('shown', b.dataset.mode === shown); });
    document.querySelectorAll('.ie-pane').forEach(p => { p.hidden = p.dataset.pane !== pane; });
    const b = badgeOf(c);
    const on = (id, v) => $(id).querySelectorAll('[data-v]').forEach(x => x.classList.toggle('on', x.dataset.v === v));
    on('ie-kind', b.kind); on('ie-shape', b.shape); on('ie-colors', b.color); on('ie-style', b.style);
    if (document.activeElement !== $('ie-text')) $('ie-text').value = b.text || '';
    $('ie-text').maxLength = b.kind === 'symbol' ? 4 : 3;
    $('ie-color').value = /^#[0-9a-f]{6}$/i.test(b.color) ? b.color : '#3965FA';
  }

  async open(chatId) {
    if (chatId !== this.chatId) { this.pane = null; this.approvals.clear(); $('cp-wait').hidden = true; }
    this.chatId = chatId;
    this.live = null;
    this.el.hidden = false;
    document.body.classList.add('chat-open');
    this.o.onOpenChange(chatId);
    await this.reload(chatId);
    setTimeout(() => this.input.focus(), 30);
  }
  /** Ricarica i messaggi dal server; se il modello sta ancora rispondendo mostra la parte già scritta. */
  async reload(chatId = this.chatId) {
    const data = await api.chat(chatId);
    if (this.chatId !== chatId) return;
    const { messages, busy, partial, steps, task_root, approvals, ...chat } = data;
    if (task_root) this.taskRoot = task_root;
    this.o.chats.set(chatId, { ...this.o.chats.get(chatId), ...chat });
    this.approvals = new Map((busy ? approvals || [] : []).map(a => [a.id, a]));
    this.renderHeader();
    this.renderMessages(messages);
    this.live = null;
    if (busy) this.startLive(chatId, partial || '', steps || []);
    this.paintApprovals();
    if (this.approvals.size) setTimeout(() => this.list.querySelector('.ap')?.scrollIntoView({ block: 'center' }), 80);   // la richiesta in attesa va vista subito
    this.setStreaming(!!busy);
  }
  /** La risposta continua in background: chiudere il pannello non la interrompe. */
  toggleFull(on = !document.body.classList.contains('chat-full')) {
    document.body.classList.toggle('chat-full', on);
    $('cp-expand').textContent = on ? '⤡' : '⤢';
    $('cp-expand').title = t(on ? 'Torna alla mappa (Esc)' : 'Espandi a tutto schermo');
    if (!on) setTimeout(() => this.o.onLayout?.(), 0);
  }
  close() {
    this.toggleFull(false);
    this.chatId = null;
    this.live = null;
    this.approvals.clear(); $('cp-wait').hidden = true;
    this.el.hidden = true;
    document.body.classList.remove('chat-open');
    this.o.onOpenChange(null);
  }

  renderHeader() {
    const c = this.o.chats.get(this.chatId); if (!c) return;
    const gen = c.icon_status === 'generating';
    $('cp-icon').innerHTML = iconHTML(c) + (gen ? '<div class="spinner" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.5)"><div class="spin"></div></div>' : '');
    if (document.activeElement !== $('cp-title')) $('cp-title').value = c.title;
    $('cp-neighbors').checked = !!c.use_neighbor_context;
    this.renderMode(c);
    $('cp-summary').textContent = c.summary || t('Non ancora disponibile: arriva dopo il primo scambio.');
    $('cp-keywords').textContent = c.keywords || '—';
    $('cp-prompt').textContent = c.image_prompt || '—';
    $('cp-icon-error').textContent = c.icon_status === 'error' ? t('Ultimo errore icona: {msg}', { msg: c.icon_error || '' }) : '';
    if (!$('cp-info').hidden) this.renderIconEditor();
  }

  renderMessages(msgs) {
    this.list.innerHTML = '';
    this.splits.clear();
    if (!msgs.length) {
      this.list.innerHTML = this.isTask()
        ? `<div class="empty-chat task"><b>${t('Cosa devo fare?')}</b>${t('Descrivi il risultato che ti serve. ChatGPT fa un piano, esegue comandi e ricerche e consegna i file nella cartella della chat. Può modificare solo quella cartella.')}</div>`
        : `<div class="empty-chat"><b>${t('Da dove partiamo?')}</b>${t('Scrivi la prima idea. Dopo la risposta la chat riceve un titolo e la sua icona.')}</div>`;
      return;
    }
    const c = this.o.chats.get(this.chatId), from = c?.split_from && this.o.chats.get(c.split_from);
    if (from) this.list.insertAdjacentHTML('beforeend', `<div class="msg-divider split-from"><a href="#" data-open-chat="${esc(from.id)}">↳ ${t('Sotto-chat di «{title}»', { title: esc(from.title) })}</a></div>`);
    let inheritedShown = false;
    msgs.forEach((m, i) => {
      if (m.inherited && !inheritedShown) { this.list.insertAdjacentHTML('beforeend', `<div class="msg-divider">${t('— dalla chat di partenza —')}</div>`); inheritedShown = true; }
      if (inheritedShown && !m.inherited && msgs[i - 1]?.inherited) this.list.insertAdjacentHTML('beforeend', `<div class="msg-divider">${t('— nuova diramazione —')}</div>`);
      this.addBubble(m.role, m.content, m.inherited, m.meta, m.id);
    });
    this.list.scrollTop = this.list.scrollHeight;
  }
  addBubble(role, content, inherited, meta, id = null) {
    const empty = this.list.querySelector('.empty-chat'); if (empty) empty.remove();
    const div = document.createElement('div');
    div.className = `msg ${role}${inherited ? ' inherited' : ''}${meta ? ' worked' : ''}`;
    if (role === 'user') div.textContent = content;
    else if (meta) {
      const steps = meta.steps?.length ? `<div class="steps">${stepsHTML(meta.steps)}</div>` : '';
      div.innerHTML = `${steps}<div class="txt">${md(content)}</div>${filesHTML(meta.files)}`;
      if (meta.split?.parts?.length) {
        if (id != null) this.splits.set(String(id), meta.split);
        div.insertAdjacentHTML('beforeend', splitHTML(meta.split, id, inherited, this.o.chats));
      }
    } else div.innerHTML = md(content);
    if (role !== 'user') this.decorateCode(div);
    this.list.appendChild(div);
    return div;
  }

  async send() {
    const text = this.input.value.trim();
    if (!text || !this.chatId || this.streaming) return;
    const chatId = this.chatId;
    this.input.value = '';
    this.addBubble('user', text);
    this.startLive(chatId, '');
    this.setStreaming(true);
    const ctrl = this.sendCtrl = new AbortController();
    try {
      await this.o.beforeSend?.();
      const chat = await api.sendMessage(chatId, text, this.o.getBoardId(), { onDelta: () => {}, signal: ctrl.signal });
      if (chat) { this.o.chats.set(chat.id, { ...this.o.chats.get(chat.id), ...chat }); this.o.onChatUpdated(chat); }
    } catch (e) {
      if (e.message !== 'Interrotto' && !ctrl.signal.aborted) this.o.toast(t('Risposta non riuscita: {msg}', { msg: e.message }), { error: true, ms: 8000 });
    } finally {
      if (this.sendCtrl === ctrl) this.sendCtrl = null;
      // se il motore non risponde più, il pannello non deve restare bloccato su "Stop"
      if (this.chatId === chatId) await this.reload(chatId).catch(() => this.forceIdle(t(MOTOR_DOWN)));
    }
  }

  // ---------- Risposta in corso (arriva dagli eventi del server, anche per chat riaperte) ----------
  startLive(chatId, text, steps = []) {
    const empty = this.list.querySelector('.empty-chat'); if (empty) empty.remove();
    const el = document.createElement('div');
    el.className = 'msg assistant live';
    el.innerHTML = '<div class="steps"></div><div class="approvals"></div><div class="txt"></div>';
    this.list.appendChild(el);
    const thinking = steps.filter(s => s.kind === 'think').pop()?.text || null;
    this.live = { chatId, text, el, steps: new Map(steps.filter(s => s.kind !== 'think').map(s => [s.id, s])), thinking };
    this.paintSteps();
    this.paintLive(true);
    this.paintApprovals();
  }
  /** Un passo del lavoro in corso (piano, comando, ricerca, file): arriva dagli eventi del motore. */
  onStep({ chatId, step }) {
    if (chatId !== this.chatId || !step) return;
    if (!this.live) { if (!this.streaming) return; this.startLive(chatId, ''); }   // eventi in ritardo a risposta finita: li ignoro
    const l = this.live;
    if (step.kind === 'think') l.thinking = step.text;
    else { l.steps.set(step.id, step); if (step.kind !== 'plan') l.thinking = null; }
    this.paintSteps();
  }
  paintSteps() {
    if (this.stepPaint || !this.live) return;
    this.stepPaint = requestAnimationFrame(() => {
      this.stepPaint = 0;
      const l = this.live, box = l?.el.querySelector('.steps');
      if (!box || !l.el.isConnected) return;
      const near = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 140;
      const open = new Set([...box.querySelectorAll('details[data-id][open]')].map(d => d.dataset.id));
      const closed = !!box.querySelector('details.acts:not([open])');
      const old = box.querySelector('.acts-list');
      const atEnd = !old || old.scrollHeight - old.scrollTop - old.clientHeight < 30;
      box.innerHTML = stepsHTML([...l.steps.values()], { live: true, thinking: l.thinking });
      box.querySelectorAll('details[data-id]').forEach(d => { if (open.has(d.dataset.id)) d.open = true; });
      if (closed) box.querySelector('details.acts')?.removeAttribute('open');
      const list = box.querySelector('.acts-list');
      if (list && atEnd) list.scrollTop = list.scrollHeight;
      if (near) this.list.scrollTop = this.list.scrollHeight;
    });
  }
  paintLive(force) {
    const l = this.live; if (!l) return;
    if (this.livePaint && !force) return;
    this.livePaint = requestAnimationFrame(() => {
      this.livePaint = 0;
      if (!this.live?.el.isConnected) return;
      const near = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 140;
      this.live.el.querySelector('.txt').innerHTML = this.live.text ? md(this.live.text) : '<div class="typing"><span></span><span></span><span></span></div>';
      if (near) this.list.scrollTop = this.list.scrollHeight;
    });
  }
  onDelta({ chatId, d, len }) {
    if (chatId !== this.chatId) return;
    if (!this.live) { if (!this.streaming) return; this.startLive(chatId, ''); }
    const l = this.live;
    if (l.thinking) { l.thinking = null; this.paintSteps(); }          // arriva la risposta: il "sta pensando" sparisce
    if (len - d.length === l.text.length) { l.text += d; this.paintLive(); }
    else if (len > l.text.length && !this.resyncing) {      // persi dei pezzi: riprendo il testo dal server
      this.resyncing = true;
      api.chat(chatId).then(c => { if (this.live && this.chatId === chatId && c.partial.length > this.live.text.length) { this.live.text = c.partial; this.paintLive(); } })
        .catch(() => {}).finally(() => { this.resyncing = false; });
    }
  }
  onBusy({ chatId, busy }) {
    if (chatId !== this.chatId) return;
    if (busy) { if (!this.live) this.startLive(chatId, ''); this.setStreaming(true); }
    else setTimeout(() => { if (this.chatId === chatId) this.reload(chatId).catch(() => {}); }, 150);
  }
  /** Stop: lo chiedo al motore; se entro pochi secondi la risposta non si chiude (motore bloccato o spento), libero comunque il pannello. */
  async stop() {
    const id = this.chatId; if (!id) return;
    let reached = true;
    try { await api.stopChat(id); } catch { reached = false; }
    setTimeout(() => {
      if (this.chatId !== id || !this.streaming) return;
      this.sendCtrl?.abort();
      if (reached) this.reload(id).then(() => { if (this.streaming) this.forceIdle(); }).catch(() => this.forceIdle(t(MOTOR_DOWN)));
      else this.forceIdle(t(MOTOR_DOWN));
    }, reached ? 3000 : 200);
  }
  /** Torna allo stato di riposo senza aspettare il motore (quando non risponde). */
  forceIdle(msg) {
    this.live?.el.remove(); this.live = null;
    this.approvals.clear(); this.paintApprovals();
    this.setStreaming(false);
    if (msg) this.o.toast(msg, { error: true, ms: 10000 });
  }
  /** Il motore si è spento o non risponde (lo segnala il canale degli eventi). */
  onMotorDown() { if (this.streaming) this.forceIdle(t(MOTOR_DOWN)); }
  setStreaming(on) {
    this.streaming = on;
    const b = $('cp-send');
    b.textContent = t(on ? 'Stop' : this.isTask() ? 'Esegui' : 'Invia');
    b.classList.toggle('stop', on);
  }
}
