// Permessi delle chat in modalità Esegui (impostazioni e finestra della chat) e richieste di permesso in arrivo.
import { t, LANG } from './i18n.js';

const esc = (s = '') => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------- Campi dei permessi ----------
const COMMANDS = [
  ['ask', 'Chiedi prima dei comandi', 'Ti chiede prima di ogni comando che può cambiare qualcosa; quelli che leggono soltanto (come ls o cat) partono da soli. Quelli che usi spesso puoi consentirli sempre.'],
  ['auto', 'Chiedi solo quando serve di più', 'I comandi partono da soli entro i limiti qui sotto; ChatGPT chiede quando gli serve internet, un\'altra cartella o un comando fuori dai limiti.'],
  ['never', 'Non chiedere mai', 'Lavora da solo entro i limiti; quello che li supera non viene fatto.'],
];
const FILES = [
  ['work', 'Solo la cartella di lavoro', 'Più le cartelle che aggiungi qui sotto. Il resto del Mac si può leggere ma non modificare.'],
  ['read', 'Solo lettura', 'Può leggere i file ma non crearne né modificarne.'],
  ['full', 'Tutto il Mac', 'Nessun limite sui file e su internet.'],
];

/** Markup dei permessi. `web`: mostra anche la ricerca sul web (nella finestra della chat; nelle impostazioni sta in Generale). */
export function permsFieldsHTML(id, { web = false } = {}) {
  const radios = (key, list) => list.map(([v, label, hint]) =>
    `<label class="radio pm-opt"><input type="radio" name="${id}-${key}" value="${v}"><span><b>${t(label)}</b><small>${t(hint)}</small></span></label>`).join('');
  return `<div class="pm" data-perms="${id}">
    <div class="pm-sec"><div class="pm-h">${t('Comandi nel terminale')}</div>${radios('commands', COMMANDS)}</div>
    <div class="pm-sec"><div class="pm-h">${t('File e cartelle')}</div>${radios('files', FILES)}
      <p class="pm-warn" data-warn="full" hidden>${t('ChatGPT potrà modificare o cancellare qualsiasi file del tuo utente e usare internet senza limiti. Sceglilo solo per compiti di cui ti fidi, meglio con «Chiedi prima dei comandi».')}</p>
      <div class="pm-dirs-box" data-for="work">
        <div class="pm-sub">${t('Cartelle in più in cui può scrivere')}</div>
        <ul class="pm-dirs"></ul>
        <button type="button" class="ghost pm-add">＋ ${t('Aggiungi una cartella…')}</button>
      </div>
    </div>
    <div class="pm-sec"><div class="pm-h">${t('Internet e browser')}</div>
      <label class="check"><input type="checkbox" data-k="network"> ${t('I comandi possono usare internet')} <small>${t('per scaricare librerie o dati')}</small></label>
      ${web ? `<label class="check"><input type="checkbox" data-k="web"> ${t('Ricerca sul web')}</label>` : ''}
      <label class="check"><input type="checkbox" data-k="browser"> ${t('Browser')} <small>${t('apre pagine, clicca e compila moduli in una finestra a parte')}</small></label>
      <p class="pm-note" data-note="browser" hidden>${t('Con «Chiedi prima dei comandi» ti chiede conferma prima di aprire pagine, cliccare o scrivere. Al primo uso scarica lo strumento del browser (serve internet).')}</p>
    </div>
  </div>`;
}

/** Collega i controlli di un blocco di permessi: cartelle in più, avvisi. `pickDir(from)` restituisce una cartella o null. */
export function wirePerms(root, { pickDir, pretty = (p) => p, onError = () => {} }) {
  const box = root.querySelector('.pm');
  box._dirs = [];
  const paint = () => {
    const files = box.querySelector(`[name$="-files"]:checked`)?.value;
    box.querySelector('[data-warn="full"]').hidden = files !== 'full';
    box.querySelector('.pm-dirs-box').hidden = files !== 'work';
    const net = box.querySelector('[data-k="network"]');
    net.disabled = files === 'full'; if (files === 'full') net.checked = true;
    box.querySelector('[data-note="browser"]').hidden = !box.querySelector('[data-k="browser"]').checked;
    box.querySelector('.pm-dirs').innerHTML = box._dirs.length
      ? box._dirs.map((d, i) => `<li title="${esc(d)}"><span class="fi" aria-hidden="true"></span><span class="p">${esc(pretty(d))}</span><button type="button" class="ghost" data-del="${i}" title="${t('Togli')}" aria-label="${t('Togli')}">✕</button></li>`).join('')
      : `<li class="none">${t('Nessuna: solo la cartella della chat.')}</li>`;
  };
  box._paint = paint;
  box.addEventListener('change', paint);
  box.addEventListener('click', async (e) => {
    const del = e.target.closest('[data-del]');
    if (del) { box._dirs.splice(+del.dataset.del, 1); return paint(); }
    if (!e.target.closest('.pm-add')) return;
    try {
      const p = await pickDir(box._dirs.at(-1) || '');
      if (p && !box._dirs.includes(p)) { box._dirs.push(p); paint(); }
    } catch (err) { onError(err); }
  });
}
export function fillPerms(root, p = {}) {
  const box = root.querySelector('.pm');
  for (const key of ['commands', 'files']) box.querySelectorAll(`[name$="-${key}"]`).forEach(r => { r.checked = r.value === p[key]; });
  for (const el of box.querySelectorAll('[data-k]')) el.checked = !!p[el.dataset.k];
  box._dirs = [...(p.dirs || [])];
  box._paint();
}
export function readPerms(root) {
  const box = root.querySelector('.pm');
  const out = { dirs: [...box._dirs] };
  for (const key of ['commands', 'files']) out[key] = box.querySelector(`[name$="-${key}"]:checked`)?.value;
  for (const el of box.querySelectorAll('[data-k]')) out[el.dataset.k] = el.checked;
  return out;
}

/** Testo breve per il pulsante dei permessi nella chat. */
export function permsChip(p) {
  if (!p) return { text: t('Permessi'), level: '' };
  const text = t({ ask: 'Chiede prima', auto: 'Chiede se serve', never: 'Non chiede' }[p.commands] || 'Permessi');
  return { text, level: p.files === 'full' ? 'risky' : p.commands === 'never' ? 'free' : '' };
}
export function permsTitle(p, pretty = (x) => x) {
  if (!p) return '';
  const files = { work: 'File: solo la cartella di lavoro', read: 'File: solo lettura', full: 'File: tutto il Mac' }[p.files];
  return [t({ ask: 'Comandi: chiede prima dei comandi', auto: 'Comandi: chiede solo quando serve di più', never: 'Comandi: non chiede mai' }[p.commands] || ''),
    t(files || '') + (p.files === 'work' && p.dirs?.length ? ` + ${p.dirs.map(pretty).join(', ')}` : ''),
    t(p.network || p.files === 'full' ? 'Internet per i comandi: sì' : 'Internet per i comandi: no'),
    t(p.web ? 'Ricerca sul web: sì' : 'Ricerca sul web: no'), t(p.browser ? 'Browser: sì' : 'Browser: no'),
    p.custom ? t('Permessi propri di questa chat') : t('Permessi predefiniti (Impostazioni)')].join('\n');
}

// ---------- Richieste di permesso ----------
const shellOf = (c = '') => String(c).replace(/^(?:\/bin\/)?(?:ba|z)?sh -l?c (['"])([\s\S]*)\1$/, '$2');
const BROWSER = {
  browser_navigate: 'aprire una pagina', browser_navigate_back: 'tornare alla pagina precedente', browser_click: 'cliccare', browser_type: 'scrivere in un campo',
  browser_fill_form: 'compilare un modulo', browser_select_option: 'scegliere un\'opzione', browser_press_key: 'premere un tasto', browser_file_upload: 'caricare dei file',
  browser_evaluate: 'eseguire uno script nella pagina', browser_run_code: 'eseguire del codice nel browser', browser_tabs: 'gestire le schede', browser_close: 'chiudere il browser',
  browser_handle_dialog: 'rispondere a una finestra della pagina', browser_drag: 'trascinare un elemento', browser_hover: 'passare sopra un elemento',
  browser_install: 'installare il browser', browser_resize: 'ridimensionare la finestra',
};
const OPT_IT = { 'Allow': 'Consenti', 'Allow for this session': 'Consenti per questa risposta', 'Allow and don\'t ask me again': 'Consenti e non chiedere più', 'Cancel': 'Annulla', 'Deny': 'Rifiuta', 'Decline': 'Rifiuta' };
const optLabel = (o) => (LANG === 'it' && OPT_IT[o]) || o;
const btn = (d, label, cls = '', title = '') => `<button type="button" data-d="${d}" class="${cls}"${title ? ` title="${esc(title)}"` : ''}>${label}</button>`;

export function approvalHTML(a, { pretty = (p) => p } = {}) {
  let ico = '?', head = '', body = '', btns = '';
  const why = a.reason ? `<p class="ap-why">${esc(a.reason)}</p>` : '';
  const deny = btn('decline', t('Rifiuta'), 'ghost no');
  if (a.type === 'command') {
    ico = '›_'; head = t('Vuole eseguire un comando');
    const net = a.network?.host ? `<div class="ap-meta">${t('Vuole collegarsi a {host}', { host: esc(a.network.host) })}</div>` : '';
    body = `${why}<pre class="ap-cmd">${esc(shellOf(a.command))}</pre><div class="ap-meta">${t('in {dir}', { dir: esc(pretty(a.cwd || '')) })}</div>${net}`;
    btns = btn('accept', t('Consenti'), 'primary')
      + (a.rule ? btn('always', t('Sempre «{rule}»', { rule: esc(a.rule.join(' ')) }), '', t('Da ora i comandi che iniziano con «{rule}» partono senza chiedere, in tutte le chat. Puoi toglierlo nelle Impostazioni.', { rule: a.rule.join(' ') })) : '')
      + btn('session', t('In questa chat'), '', t('Non chiede più questo comando in questa chat finché chatStorm resta aperto'))
      + deny;
  } else if (a.type === 'files') {
    ico = '✎'; head = t('Vuole modificare dei file fuori dai limiti');
    const list = (a.changes || []).slice(0, 8).map(c => `<li>${esc(pretty(c.path))}</li>`).join('');
    body = `${why}${list ? `<ul class="ap-list">${list}</ul>` : ''}${a.grantRoot ? `<div class="ap-meta">${t('Chiede di poter scrivere in {dir}', { dir: esc(pretty(a.grantRoot)) })}</div>` : ''}`;
    btns = btn('accept', t('Consenti'), 'primary') + btn('session', t('Per tutta la risposta'), '', t('Consente anche le prossime modifiche di questa risposta')) + deny;
  } else if (a.type === 'permissions') {
    ico = '⤢'; head = t('Chiede un accesso in più');
    const p = a.permissions || {}, items = [];
    if (p.network?.enabled) items.push(t('Internet per i comandi'));
    for (const d of p.fileSystem?.write || []) items.push(t('Scrivere in {dir}', { dir: esc(pretty(d)) }));
    for (const d of p.fileSystem?.read || []) items.push(t('Leggere {dir}', { dir: esc(pretty(d)) }));
    body = `${why}${items.length ? `<ul class="ap-list">${items.map(i => `<li>${i}</li>`).join('')}</ul>` : ''}`;
    btns = btn('accept', t('Solo per questa risposta'), 'primary') + btn('session', t('Per questa chat'), '', t('Lo aggiunge ai permessi di questa chat')) + deny;
  } else if (a.type === 'elicitation') {
    ico = '◎';
    const what = a.tool && BROWSER[a.tool] ? t(BROWSER[a.tool]) : null;
    head = a.server === 'browser' ? (what ? t('Il browser vuole {what}', { what }) : t('Il browser chiede una conferma')) : t('{server} chiede una conferma', { server: esc(a.server || 'Uno strumento') });
    const par = a.params && typeof a.params === 'object' ? a.params : null;
    const rows = par ? ['url', 'element', 'text', 'key', 'values', 'paths', 'function', 'code'].filter(k => par[k] != null)
      .map(k => `<div><span>${esc(k)}</span><code>${esc((typeof par[k] === 'string' ? par[k] : JSON.stringify(par[k])).slice(0, 300))}</code></div>`).join('') : '';
    body = rows ? `<div class="ap-kv">${rows}</div>` : (!what || !a.tool ? `<p class="ap-why">${esc(a.message)}</p>` : '');
    if (a.tool && !BROWSER[a.tool] && !rows) body += `<div class="ap-meta">${esc(a.tool)}</div>`;
    btns = btn('accept', t('Consenti'), 'primary') + (a.tool ? btn('session', t('In questa chat'), '', t('Non chiede più questa azione in questa chat finché chatStorm resta aperto')) : '') + deny;
  } else if (a.type === 'question') {
    ico = '?'; head = t('Ha una domanda per te');
    const qs = a.questions || [];
    const one = qs.length === 1 && qs[0].options?.length && !qs[0].secret;
    body = qs.map(q => `<div class="ap-q" data-q="${esc(q.id)}">${q.header ? `<div class="ap-qh">${esc(q.header)}</div>` : ''}<p>${esc(q.question)}</p>`
      + (q.options?.length
        ? `<div class="ap-opts">${q.options.map(o => `<button type="button" data-opt="${esc(o)}"${one ? ' data-send' : ''}>${esc(optLabel(o))}</button>`).join('')}</div>`
        : `<input type="${q.secret ? 'password' : 'text'}" autocomplete="off" spellcheck="false" placeholder="${t('La tua risposta')}">`) + '</div>').join('');
    btns = (one ? '' : btn('answer', t('Rispondi'), 'primary')) + btn('decline', t('Salta'), 'ghost no');
  }
  return `<div class="ap ap-${esc(a.type)}" data-aid="${esc(a.id)}"><div class="ap-h"><span class="ap-ico">${ico}</span><b>${head}</b></div>`
    + `<div class="ap-b">${body}</div><div class="ap-btns">${btns}</div></div>`;
}

/** Legge la decisione da un clic dentro una scheda. Restituisce null se il clic non decide niente. */
export function approvalDecision(card, target) {
  const opt = target.closest('[data-opt]');
  if (opt) {
    opt.parentElement.querySelectorAll('[data-opt]').forEach(b => b.classList.toggle('on', b === opt));
    if (opt.hasAttribute('data-send')) return { answers: { [opt.closest('[data-q]').dataset.q]: opt.dataset.opt } };
    return null;
  }
  const d = target.closest('[data-d]')?.dataset.d;
  if (!d) return null;
  if (d === 'answer') {
    const answers = {};
    for (const q of card.querySelectorAll('[data-q]')) {
      const v = q.querySelector('[data-opt].on')?.dataset.opt ?? q.querySelector('input')?.value.trim();
      if (v) answers[q.dataset.q] = v;
    }
    return Object.keys(answers).length ? { answers } : null;
  }
  if (card.classList.contains('ap-question') && d === 'decline') return { answers: {} };
  return { decision: d };
}
