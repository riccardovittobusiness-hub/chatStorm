// Ponte verso il modello: ChatGPT tramite il Codex SDK di OpenAI (usa il login ChatGPT di Codex sul tuo computer).
// Con --mock risponde con testo simulato: utile per provare l'interfaccia.
import { codexStream, codexOneShot, codexAppStream, StartError } from './codex.js';
import { SPLIT_TURN } from './split.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MOCK = process.argv.includes('--mock') || process.env.CANVAS_MOCK === '1';

const BASE_SYSTEM = (lang) => `Sei un partner di brainstorming dentro una lavagna visuale.
Ogni conversazione è un nodo di una mappa di idee: sii concreto, fai emergere opzioni, ipotesi, rischi e domande aperte.
Preferisci risposte strutturate e brevi; usa elenchi quando aiutano. Rispondi in ${lang} salvo diversa richiesta.`;

// Modalità Esegui: le regole arrivano a ogni messaggio, perché una chat può passare da brainstorming a Esegui e ritorno.
const TASK_TURN = (lang, dir) => `<modalità_esegui>
Ora sei in modalità Esegui: porta a termine il compito, non limitarti a dare consigli.
- Lavori nella cartella ${JSON.stringify(dir)}: è la directory corrente. Crea lì i risultati e non modificare file fuori da lì.
- Procedi da solo: fai un piano breve (la lista dei passi), eseguilo e controlla il risultato. Fai domande solo se manca un'informazione senza cui il lavoro verrebbe sbagliato.
- Consegna file finiti e usabili, con nomi chiari: documenti in Markdown o HTML, tabelle in CSV, codice nei suoi file. Per script e conversioni puoi usare il comando node.
- Non cancellare e non sovrascrivere file che non hai creato tu, salvo richiesta esplicita.
- Alla fine scrivi un resoconto breve: cosa hai fatto, i nomi dei file prodotti, cosa resta da fare o da verificare.
Rispondi in ${lang}.
</modalità_esegui>`;
const CHAT_TURN_AFTER_TASK = `<modalità_brainstorming>
Ora sei di nuovo in modalità brainstorming: ragiona con l'utente senza eseguire comandi e senza modificare file.
</modalità_brainstorming>`;

/**
 * Chat in streaming.
 * @returns {Promise<{text: string, sessionId: string|null}>}
 */
export async function streamChat({ prompt, sessionId, extraSystem, settings, onDelta, onStep, onApproval, signal, task = null, wasTask = false, perms = null, canSplit = false }) {
  if (MOCK) {
    if (canSplit && mockWantsSplit(prompt)) return mockSplit(prompt, onDelta, signal);
    return task ? mockTask(prompt, task.dir, onDelta, onStep, signal, perms, onApproval) : mockStream(prompt, extraSystem, onDelta, signal);
  }
  const turnSystem = [task ? TASK_TURN(settings.language, task.dir) : (wasTask && sessionId ? CHAT_TURN_AFTER_TASK : ''), canSplit ? SPLIT_TURN : '']
    .filter(Boolean).join('\n\n');
  const args = { prompt, threadId: sessionId, system: BASE_SYSTEM(settings.language), turnSystem, extraSystem, onDelta, onStep, signal, settings, task, perms };
  // Con le richieste di permesso serve Codex in modalità server; se non parte, lavoro senza chiedere ma entro gli stessi limiti
  // (mai con l'accesso a tutto il Mac: lì senza conferme non si parte).
  if (task && perms && perms.commands !== 'never') {
    try { return await codexAppStream({ ...args, onApproval }); }
    catch (e) {
      if (!(e instanceof StartError) || signal?.aborted) throw e;
      if (perms.files === 'full') throw new Error(`Le richieste di permesso non sono partite (${e.message}). Con l'accesso a tutto il Mac non lavoro senza chiedere: cambia i permessi della chat e riprova.`);
      onStep?.({ id: 'no-approvals', kind: 'error', message: `Le richieste di permesso non sono partite (${e.message}). Ho lavorato senza chiedere, entro i limiti scelti.` });
      return codexStream({ ...args, perms: { ...perms, commands: 'never' } });
    }
  }
  return codexStream(args);
}

/** Chiamata singola senza strumenti né sessione, per riassunti e strumenti della mappa. */
export async function oneShot(prompt, settings, system = 'Rispondi solo con JSON valido, senza testo prima o dopo.') {
  if (MOCK) return mockOneShot(prompt);
  return codexOneShot(prompt, settings, system);
}

export async function oneShotJSON(prompt, settings) {
  const raw = await oneShot(prompt, settings);
  return parseJSON(raw);
}

export function parseJSON(raw) {
  const s = raw.replace(/```(?:json)?/g, '');
  const start = s.search(/[[{]/);
  const end = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
  if (start < 0 || end < start) throw new Error('Risposta non in formato JSON');
  return JSON.parse(s.slice(start, end + 1));
}

// ---------------- Modalità simulata ----------------
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function mockStream(prompt, extraSystem, onDelta, signal) {
  const ctx = extraSystem ? `\n\n_(Contesto ricevuto dalla mappa: ${extraSystem.split('\n').length} righe)_` : '';
  const html = /html|pagina|codice/i.test(prompt)
    ? '\n\nUna bozza di pagina:\n\n```html\n<!doctype html>\n<html><body style="font-family:system-ui;padding:32px">\n  <h1 style="color:#3965FA">Bozza dalla chat</h1>\n  <p>Generata nella risposta, non salvata in un file.</p>\n</body></html>\n```\n\nE un grafico:\n\n```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60"><rect width="100" height="60" fill="#E9EBFF"/><circle cx="50" cy="30" r="20" fill="#3965FA"/></svg>\n```' : '';
  const reply = `**[Risposta simulata]** Hai scritto: "${prompt.slice(0, 120)}".\n\nAlcune direzioni da esplorare:\n- Definire il problema in una frase\n- Elencare tre alternative\n- Individuare il rischio principale${ctx}${html}`;
  let text = '';
  for (const word of reply.split(/(\s+)/)) {
    if (signal?.aborted) break;
    text += word; onDelta?.(word);
    await sleep(Number(process.env.CANVAS_MOCK_DELAY || 12));
  }
  return { text, sessionId: 'mock-' + Math.random().toString(36).slice(2) };
}

/** Divisione simulata: con #dividi o con un elenco di due o più richieste, propone le sotto-chat (a pezzi, come lo streaming vero). */
const listLines = (p) => p.split('\n').map(l => l.trim()).filter(l => /^(?:[-*•]|\d+[.)])\s+\S/.test(l)).map(l => l.replace(/^(?:[-*•]|\d+[.)])\s+/, ''));
const mockWantsSplit = (p) => /#dividi/.test(p) || listLines(p).length >= 2;
async function mockSplit(prompt, onDelta, signal) {
  let items = listLines(prompt);
  if (items.length < 2) items = ['Analisi del mercato', 'Piano di comunicazione', 'Preventivo dei costi'];
  const parts = items.slice(0, 6).map(t => ({ titolo: t.replace(/#\w+/g, '').split(/\s+/).slice(0, 5).join(' '), richiesta: `${t.replace(/#\w+/g, '').trim()} (parte della richiesta: "${prompt.replace(/\s+/g, ' ').slice(0, 80)}")` }));
  const block = `<dividi>${JSON.stringify({ motivo: 'Sono richieste indipendenti: in chat separate lavorano in parallelo, ognuna con il suo contesto.', parti: parts })}</dividi>`;
  for (let i = 0; i < block.length; i += 7) {             // a pezzi piccoli, per provare il filtro
    if (signal?.aborted) break;
    onDelta?.(block.slice(i, i + 7));
    await sleep(Number(process.env.CANVAS_MOCK_DELAY || 12) / 3);
  }
  return { text: block, sessionId: 'mock-' + Math.random().toString(36).slice(2) };
}

/** Task simulato: piano, ricerca, comandi e un file vero nella cartella di lavoro, per provare l'interfaccia. */
async function mockTask(prompt, dir, onDelta, onStep, signal, perms = null, onApproval = null) {
  const wait = (ms) => sleep(Number(process.env.CANVAS_MOCK_DELAY || 12) * ms / 12);
  const stop = () => { if (signal?.aborted) throw new Error('Interrotto'); };
  const plan = ['Capire cosa serve', 'Cercare le informazioni', 'Scrivere il documento', 'Controllare il risultato'];
  const planStep = (n) => onStep?.({ id: 'plan', kind: 'plan', items: plan.map((text, i) => ({ text, done: i < n })) });
  planStep(0); await wait(250); stop();
  onStep?.({ id: 'think-1', kind: 'think', text: 'Analizzo la richiesta' }); await wait(250); stop();
  planStep(1);
  onStep?.({ id: 'search-1', kind: 'search', query: prompt.slice(0, 60), status: 'in_progress' }); await wait(400); stop();
  onStep?.({ id: 'search-1', kind: 'search', query: prompt.slice(0, 60), status: 'completed' });
  planStep(2);
  onStep?.({ id: 'cmd-1', kind: 'cmd', command: 'ls -la', status: 'in_progress', exit: null, output: '' }); await wait(300); stop();
  onStep?.({ id: 'cmd-1', kind: 'cmd', command: 'ls -la', status: 'completed', exit: 0, output: 'total 0\ndrwxr-xr-x  2 utente  staff  64 .\n' });
  // richieste di permesso simulate (come quelle di Codex server)
  if (perms && perms.commands !== 'never' && onApproval) {
    const ask = async (step, req) => {
      onStep?.({ ...step, status: 'in_progress' });
      const d = await onApproval(req); stop();
      if (d === 'cancel') throw new Error('Interrotto');
      const ok = d === 'accept' || d === 'acceptForSession';
      onStep?.({ ...step, status: ok ? 'completed' : 'failed', declined: !ok, exit: ok ? 0 : null, output: ok ? (step.output || '') : '' });
      return ok;
    };
    await ask({ id: 'cmd-npm', kind: 'cmd', command: 'npm install marked', output: 'added 1 package in 1s\n' },
      { type: 'command', command: '/bin/zsh -lc \'npm install marked\'', cwd: dir, reason: 'Serve una libreria per convertire il Markdown', amendment: ['npm', 'install'] });
    if (/#internet/.test(prompt)) await onApproval({ type: 'permissions', cwd: dir, reason: 'Devo scaricare i dati aggiornati', permissions: { network: { enabled: true }, fileSystem: null } });
    if (/#browser/.test(prompt)) await onApproval({ type: 'elicitation', server: 'browser', message: 'Allow the browser MCP server to run tool "browser_navigate"?', tool: 'browser_navigate', params: { url: 'https://example.com' }, canSession: true });
    if (/#domanda/.test(prompt)) await onApproval({ type: 'question', questions: [{ id: 'q1', header: 'Formato', question: 'In che formato vuoi il report?', options: ['Markdown', 'HTML'] }] });
    if (/#fuori/.test(prompt)) await onApproval({ type: 'files', reason: 'Devo aggiornare un file fuori dalla cartella', grantRoot: '/Users/utente/Progetti', changes: [{ path: '/Users/utente/Progetti/README.md', kind: 'update' }] });
    stop();
  }
  const name = 'risultato.md';
  writeFileSync(join(dir, name), `# Risultato simulato\n\nRichiesta: ${prompt}\n\n- Punto uno\n- Punto due\n`);
  writeFileSync(join(dir, 'dati.csv'), 'voce,valore,nota\nA,1,"prima, con virgola"\nB,2,seconda\nC,5,terza\n');
  writeFileSync(join(dir, 'stile.css'), 'body{font-family:system-ui;margin:0;padding:40px;background:#F6F7FF;color:#1B1B39}h1{color:#3965FA}button{padding:10px 18px;border-radius:10px;border:0;background:#1B1B39;color:#fff}');
  writeFileSync(join(dir, 'pagina.html'), `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="stile.css"><title>Pagina</title></head><body><h1>Pagina simulata</h1><p>${prompt.replace(/[<>&]/g, '')}</p><img src="grafico.svg" width="240"><p><button onclick="this.textContent='Cliccato ' + (window.n = (window.n || 0) + 1)">Prova lo script</button></p><p id="esito"></p><script>let esito; try { esito = parent.document.title ? 'ERRORE: la pagina vede l\\'app' : 'ok'; } catch (e) { esito = 'Isolata dall\\'app: ok'; } document.getElementById('esito').textContent = esito;</script></body></html>`);
  writeFileSync(join(dir, 'grafico.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 140"><rect width="240" height="140" rx="14" fill="#E9EBFF"/><rect x="30" y="60" width="40" height="60" rx="6" fill="#3965FA"/><rect x="100" y="30" width="40" height="90" rx="6" fill="#1B1B39"/><rect x="170" y="80" width="40" height="40" rx="6" fill="#F6C343"/></svg>');
  onStep?.({ id: 'edit-1', kind: 'edit', status: 'completed', changes: [{ path: name, kind: 'add' }] });
  onStep?.({ id: 'cmd-2', kind: 'cmd', command: 'node -e "require(\'fs\').writeFileSync(\'dati.csv\', …)"', status: 'completed', exit: 0, output: '' });
  planStep(3); await wait(250); stop();
  onStep?.({ id: 'cmd-3', kind: 'cmd', command: `wc -l ${name}`, status: 'failed', exit: 1, output: 'wc: esempio di comando fallito\n' });
  planStep(4);
  const reply = `**[Task simulato]** Ho preparato i file nella cartella di lavoro.\n\n- \`${name}\`: il documento con i punti principali\n- \`dati.csv\`: una tabella di esempio\n- \`pagina.html\`: una pagina con stile e grafico\n\nDa verificare: i contenuti sono finti, servono solo a provare l'interfaccia.`;
  let text = '';
  for (const word of reply.split(/(\s+)/)) { stop(); text += word; onDelta?.(word); await wait(12); }
  return { text, sessionId: 'mock-' + Math.random().toString(36).slice(2) };
}

async function mockOneShot(prompt) {
  await sleep(300);
  const ids = [...new Set([...prompt.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]))];
  if (prompt.includes('TASK:SUMMARY')) {
    const firstUser = ((prompt.split('<transcript>')[1] || '').match(/UTENTE: ([^\n]*)/) || [])[1] || '';
    const words = firstUser.replace(/[^\p{L}\s]/gu, ' ').split(/\s+/).filter(w => w.length > 3);
    const t = words.slice(0, 3).join(' ') || 'Idea';
    return JSON.stringify({ title: t.charAt(0).toUpperCase() + t.slice(1), summary: 'Riassunto simulato della conversazione.', keywords: words.slice(0, 4), image_prompt: `a lightbulb with gears representing ${t}` });
  }
  if (prompt.includes('TASK:SVG')) {
    let h = 0; for (const c of prompt) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    // Icone finte nello stile del marchio: tratti spessi su fondo piatto.
    const bg = ['#3965FA', '#1B1B39', '#E9EBFF', '#2347D6'][h % 4];
    const ink = bg === '#E9EBFF' ? '#3965FA' : '#FFFFFF', acc = bg === '#E9EBFF' ? '#1B1B39' : '#99B7FC';
    const st = `fill="none" stroke="${ink}" stroke-width="7"`;
    const shapes = [
      `<path d="M50 24a20 20 0 0 0-11 36.5V68h22v-7.5A20 20 0 0 0 50 24" ${st}/><path d="M41 78h18" ${st}/><path d="M74 22c4 1 7 3 9 6M76 14c5 1 9 3 12 7" fill="none" stroke="${acc}" stroke-width="4" stroke-linecap="round"/>`,
      `<path d="M20 70 42 34l14 22 8-12 16 26" ${st}/><circle cx="70" cy="28" r="6" fill="#FFD23F"/>`,
      `<path d="M24 32h52v30H46l-14 12v-12h-8z" ${st}/><path d="M36 44h28" ${st}/>`,
      `<path d="M50 20c14 12 18 28 12 44H38c-6-16-2-32 12-44" ${st}/><circle cx="50" cy="44" r="5" fill="${acc}"/><path d="M42 74l-4 8M58 74l4 8" ${st}/>`,
    ];
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="${bg}"/>${shapes[h % shapes.length]}</svg>`;
  }
  if (prompt.includes('TASK:LINKS')) {
    const links = [];
    for (let i = 0; i + 1 < ids.length && links.length < 4; i += 1) links.push({ from: ids[i], to: ids[i + 1], label: 'approfondisce', reason: 'Collegamento simulato' });
    return JSON.stringify({ links });
  }
  if (prompt.includes('TASK:CLUSTERS')) {
    const half = Math.ceil(ids.length / 2);
    return JSON.stringify({ groups: [{ title: 'Tema A', items: ids.slice(0, half) }, { title: 'Tema B', items: ids.slice(half) }].filter(g => g.items.length) });
  }
  if (prompt.includes('TASK:SYNTHESIS')) {
    return JSON.stringify({ markdown: '## Sintesi (simulata)\n**Idee principali**\n- Prima idea\n- Seconda idea\n\n**Tensioni**\n- A contro B\n\n**Domande aperte**\n- Cosa manca?' });
  }
  return '{}';
}
