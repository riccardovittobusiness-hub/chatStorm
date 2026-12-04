// Pannello anteprime, come gli artifact di Claude e il canvas di ChatGPT: accanto alla chat mostra i file prodotti
// dai task (pagine HTML, immagini, documenti, tabelle, codice) e il codice scritto nelle risposte.
// Le pagine HTML girano in un iframe isolato: possono usare i loro script ma non vedono l'app né i suoi dati.
import { api } from './api.js';
import { md } from './md.js';
import { t } from './i18n.js';

const $ = (id) => document.getElementById(id);
const esc = (s = '') => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const extOf = (p = '') => (p.match(/\.([^./]+)$/) || [, ''])[1].toLowerCase();
const fmtSize = (n = 0) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const TEXT_LIMIT = 3 * 1048576;
const FRAME_SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals';

const KIND = {};
const set = (kind, list) => list.split(' ').forEach(e => { KIND[e] = kind; });
set('html', 'html htm');
set('image', 'png jpg jpeg gif webp bmp ico avif svg');
set('md', 'md markdown');
set('table', 'csv tsv');
set('json', 'json');
set('video', 'mp4 m4v webm mov');
set('audio', 'mp3 wav m4a ogg');
set('doc', 'docx doc rtf rtfd odt');
set('thumb', 'pdf xlsx xls pptx ppt key numbers pages');
set('code', 'txt log js mjs cjs ts tsx jsx css scss py sh zsh bash rb go rs java kt swift c h cpp hpp cs php sql yaml yml toml ini xml r lua pl tex env gitignore');
export const kindOf = (path) => KIND[extOf(path)] || 'other';
/** Linguaggi dei blocchi di codice in chat che si possono vedere in anteprima. */
export const PREVIEW_LANGS = { html: 'html', htm: 'html', svg: 'svg', xml: null, md: 'md', markdown: 'md', csv: 'csv', tsv: 'tsv', json: 'json' };

/** CSV/TSV → righe (gestisce virgolette e a capo dentro le celle). */
function parseCSV(text, sep) {
  if (!sep) {
    const first = text.split('\n', 1)[0];
    sep = [';', '\t', ','].reduce((best, c) => (first.split(c).length > first.split(best).length ? c : best), ',');
  }
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"' && cell === '') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
      if (rows.length > 5000) break;
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function codeView(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const cut = lines.length > 20000;
  return `<pre class="vw-code"><code>${(cut ? lines.slice(0, 20000) : lines).map(l => `<span>${esc(l)}</span>`).join('\n')}</code></pre>`
    + (cut ? `<p class="vw-note">${t('Mostro le prime 20.000 righe.')}</p>` : '');
}

export class Viewer {
  constructor(o) {
    this.o = o;
    this.el = $('viewer');
    this.body = $('vw-body');
    this.src = null; this.tab = 'preview'; this.files = []; this.token = 0;
    $('vw-close').onclick = () => this.close();
    $('vw-refresh').onclick = () => { this.loadList().then(() => this.render()); };
    $('vw-open').onclick = () => this.openOutside(false);
    $('vw-reveal').onclick = () => this.openOutside(true);
    $('vw-copy').onclick = () => this.copy();
    $('vw-wide').onclick = () => document.body.classList.toggle('viewer-wide');
    $('vw-tabs').onclick = (e) => {
      const tab = e.target.closest('[data-tab]')?.dataset.tab;
      if (tab && tab !== this.tab) { this.tab = tab; this.render(); }
    };
    $('vw-files').onclick = (e) => {
      const b = e.target.closest('[data-path]'); if (!b) return;
      $('vw-dd').classList.remove('open');
      this.openFile(this.src.chatId, b.dataset.path);
    };
    this.body.addEventListener('click', (e) => { if (e.target.closest('[data-act=open]')) this.openOutside(false); });
  }

  get isOpen() { return !this.el.hidden; }
  show() {
    this.el.hidden = false;
    this.o.onOpen?.();
  }
  close() {
    this.el.hidden = true;
    this.body.innerHTML = '';
    this.src = null;
    document.body.classList.remove('viewer-wide');
  }

  /** Apre un file della cartella di lavoro di una chat. */
  async openFile(chatId, path) {
    this.src = { type: 'file', chatId, path, kind: kindOf(path), ext: extOf(path) };
    this.tab = this.src.kind === 'code' ? 'code' : 'preview';
    this.show();
    this.renderHeader();
    await this.loadList();
    this.render();
  }
  /** Apre del codice scritto in una risposta (non salvato in un file). */
  openContent({ title, lang, content }) {
    const kind = { html: 'html', svg: 'image', md: 'md', csv: 'table', tsv: 'table', json: 'json' }[lang] || 'code';
    this.src = { type: 'content', title, lang, ext: lang, kind, content };
    this.tab = kind === 'code' ? 'code' : 'preview';
    this.files = [];
    this.show();
    this.render();
  }

  rawUrl(path = this.src.path, kind = 'raw') {
    return `/api/chats/${this.src.chatId}/${kind}/${path.split('/').map(encodeURIComponent).join('/')}`;
  }
  async loadList() {
    if (this.src?.type !== 'file') return;
    try { this.files = (await api.files(this.src.chatId)).files || []; } catch { this.files = []; }
    const items = this.files.slice(0, 200).map(f => `<button type="button" data-path="${esc(f.path)}" class="${f.path === this.src.path ? 'on' : ''}">`
      + `<span class="ext">${esc(extOf(f.path).slice(0, 4).toUpperCase() || '•')}</span><span class="nm">${esc(f.path)}</span><small>${fmtSize(f.size)}</small></button>`);
    $('vw-files').innerHTML = items.length ? items.join('') : `<p class="vw-note">${t('La cartella è vuota.')}</p>`;
  }

  hasCode() {
    const s = this.src;
    return ['html', 'md', 'table', 'json'].includes(s.kind) || s.ext === 'svg';
  }
  renderHeader() {
    const s = this.src; const file = s.type === 'file';
    const name = file ? s.path.split('/').pop() : s.title;
    $('vw-name-text').textContent = name;
    $('vw-name').title = file ? s.path : name;
    $('vw-ext').textContent = (s.ext || 'txt').slice(0, 5).toUpperCase();
    $('vw-dd').classList.toggle('single', !file);
    $('vw-tabs').hidden = !this.hasCode();
    $('vw-tabs').querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === this.tab));
    $('vw-open').hidden = $('vw-reveal').hidden = !file;
    $('vw-refresh').hidden = !file;
    $('vw-copy').hidden = !(this.hasCode() || s.kind === 'code');
  }

  async text() {
    const s = this.src;
    if (s.type === 'content') return s.content;
    const f = this.files.find(x => x.path === s.path);
    if (f && f.size > TEXT_LIMIT) throw new Error(t('Il file è troppo grande per l\'anteprima ({size}).', { size: fmtSize(f.size) }));
    const r = await fetch(this.rawUrl(), { cache: 'no-store' });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || t('File non trovato'));
    return r.text();
  }

  async render() {
    const s = this.src; if (!s) return;
    this.renderHeader();
    const token = ++this.token;
    this.body.className = `vw-body k-${s.kind} tab-${this.tab}`;
    this.body.innerHTML = '<div class="vw-loading"><i></i></div>';
    let out;
    try { out = await this.build(); } catch (e) {
      out = `<div class="vw-empty"><b>${t('Anteprima non disponibile')}</b><span>${esc(e.message)}</span>`
        + (s.type === 'file' ? `<button type="button" data-act="open">${t('Apri con l\'app del Mac')}</button>` : '') + '</div>';
    }
    if (token !== this.token) return;
    this.body.innerHTML = '';
    if (typeof out === 'string') this.body.innerHTML = out; else this.body.append(out);
  }

  async build() {
    const s = this.src, file = s.type === 'file';
    const bust = `?v=${Date.now()}`;
    if (this.tab === 'code') {
      const txt = await this.text();
      if (s.kind === 'json') { try { return codeView(JSON.stringify(JSON.parse(txt), null, 2)); } catch {} }
      return codeView(txt);
    }
    switch (s.kind) {
      case 'html': {
        const f = document.createElement('iframe');
        f.setAttribute('sandbox', FRAME_SANDBOX);
        f.className = 'vw-frame';
        if (file) f.src = this.rawUrl() + bust; else f.srcdoc = s.content;
        return f;
      }
      case 'image': {
        const src = file ? this.rawUrl() + bust : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(s.content)}`;
        return `<div class="vw-img"><img src="${esc(src)}" alt=""></div>`;
      }
      case 'md': {
        const txt = await this.text();
        const base = file ? this.rawUrl(s.path.includes('/') ? s.path.slice(0, s.path.lastIndexOf('/') + 1) : '').replace(/\/?$/, '/') : null;
        return `<article class="vw-doc">${md(txt, { doc: true, base })}</article>`;
      }
      case 'table': {
        const rows = parseCSV(await this.text(), s.ext === 'tsv' ? '\t' : null).filter(r => r.length > 1 || r[0] !== '');
        if (!rows.length) return `<div class="vw-empty"><b>${t('La tabella è vuota.')}</b></div>`;
        const [head, ...rest] = rows; const shown = rest.slice(0, 2000);
        return `<div class="vw-table"><table><thead><tr><th>#</th>${head.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>`
          + shown.map((r, i) => `<tr><td>${i + 1}</td>${head.map((_, k) => `<td>${esc(r[k] ?? '')}</td>`).join('')}</tr>`).join('')
          + `</tbody></table></div><p class="vw-note">${t('{n} righe', { n: rest.length })}${rest.length > shown.length ? ' · ' + t('mostro le prime 2.000') : ''}</p>`;
      }
      case 'json': {
        const txt = await this.text();
        try { return codeView(JSON.stringify(JSON.parse(txt), null, 2)); } catch { return codeView(txt); }
      }
      case 'code': return codeView(await this.text());
      case 'video': return `<div class="vw-media"><video controls src="${esc(this.rawUrl() + bust)}"></video></div>`;
      case 'audio': return `<div class="vw-media"><audio controls src="${esc(this.rawUrl() + bust)}"></audio></div>`;
      case 'doc': {
        const r = await fetch(this.rawUrl(s.path, 'preview') + bust);
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || t('Anteprima non disponibile'));
        const f = document.createElement('iframe');
        f.setAttribute('sandbox', '');                                   // documento convertito: nessuno script
        f.className = 'vw-frame paper';
        f.srcdoc = await r.text();
        return f;
      }
      case 'thumb': {
        const r = await fetch(this.rawUrl(s.path, 'preview') + bust);
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || t('Anteprima non disponibile'));
        const url = URL.createObjectURL(await r.blob());
        return `<div class="vw-img paper"><img src="${url}" alt=""></div><p class="vw-note">${t('Anteprima della prima pagina. Per vedere tutto il file premi Apri.')}</p>`;
      }
      default: {
        const f = this.files.find(x => x.path === s.path);
        return `<div class="vw-empty"><span class="big-ext">${esc((s.ext || '?').toUpperCase())}</span><b>${esc(s.path.split('/').pop())}</b>`
          + `<span>${f ? fmtSize(f.size) + ' · ' : ''}${t('Questo tipo di file non ha un\'anteprima.')}</span>`
          + `<button type="button" data-act="open">${t('Apri con l\'app del Mac')}</button></div>`;
      }
    }
  }

  async copy() {
    try {
      const txt = await this.text();
      try { await navigator.clipboard.writeText(txt); } catch {
        const ta = document.createElement('textarea'); ta.value = txt; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
      }
      this.o.toast(t('Copiato'));
    } catch (e) { this.o.toast(e.message, { error: true }); }
  }
  openOutside(reveal) {
    if (this.src?.type !== 'file') return;
    api.openFile(this.src.chatId, this.src.path, reveal).catch(e => this.o.toast(e.message, { error: true }));
  }

  /** Attività di una chat (passi, fine del lavoro): se il file aperto è cambiato, aggiorno l'anteprima. */
  onActivity(chatId) {
    if (!this.isOpen || this.src?.type !== 'file' || this.src.chatId !== chatId) return;
    clearTimeout(this.actTimer);
    this.actTimer = setTimeout(async () => {
      const before = this.files.find(f => f.path === this.src?.path)?.mtime;
      await this.loadList();
      const now = this.files.find(f => f.path === this.src?.path)?.mtime;
      if (now !== before) this.render();
    }, 600);
  }
}
