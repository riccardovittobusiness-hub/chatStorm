// Codex in modalità server ("codex app-server", protocollo v2, JSON-RPC su stdin/stdout, una riga per messaggio).
// A differenza di "codex exec" permette a Codex di chiedere il permesso prima di un comando, di una modifica
// ai file o di un accesso in più: le richieste arrivano qui e vengono girate all'interfaccia (onApproval).
// Per ogni risposta si avvia un processo, che si chiude alla fine: niente stato condiviso tra le chat.
// Il registro del protocollo (solo nomi e dati brevi) sta in data/codex-app.log, per capire cosa non va.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appendFile, stat, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA_DIR } from './db.js';

const LOG = join(DATA_DIR, 'codex-app.log');
let logQueue = Promise.resolve();
function log(line) {
  const text = `${new Date().toISOString()} ${line}\n`;
  logQueue = logQueue.then(async () => {
    try { if ((await stat(LOG)).size > 1_500_000) await rename(LOG, LOG + '.1'); } catch {}
    await appendFile(LOG, text).catch(() => {});
  });
}
const short = (v, n = 400) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s && s.length > n ? s.slice(0, n) + '…' : s; };

const SHELL_WRAP = /^(?:\/bin\/|\/usr\/bin\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/;
const tail = (s = '', n = 3000) => (s.length > n ? '…' + s.slice(-n) : s);
const rel = (dir, p = '') => (dir && p.startsWith(dir + '/') ? p.slice(dir.length + 1) : p);
const STATUS = { inProgress: 'in_progress', completed: 'completed', failed: 'failed', declined: 'failed' };

/** Elemento del protocollo v2 → passo dell'interfaccia (stesse forme di codex exec). */
export function stepFromItem(item, dir, done) {
  const id = item.id;
  switch (item.type) {
    case 'commandExecution': {
      const raw = String(item.command || '');
      const m = raw.match(SHELL_WRAP);
      return { id, kind: 'cmd', command: (m ? m[2] : raw).slice(0, 2000), status: STATUS[item.status] || (done ? 'completed' : 'in_progress'),
        exit: item.exitCode ?? null, output: tail(item.aggregatedOutput || ''), declined: item.status === 'declined' };
    }
    case 'fileChange':
      return { id, kind: 'edit', status: STATUS[item.status] || 'completed', declined: item.status === 'declined',
        changes: (item.changes || []).map(c => ({ path: rel(dir, String(c.path || '')), kind: c.kind?.type || 'update' })) };
    case 'webSearch':
      return { id, kind: 'search', query: String(item.query || ''), status: done ? 'completed' : 'in_progress' };
    case 'mcpToolCall':
      return { id, kind: 'tool', name: `${item.server || ''}.${item.tool || ''}`, status: STATUS[item.status] || (done ? 'completed' : 'in_progress'),
        error: item.error?.message || null };
    case 'reasoning': {
      const txt = [...(item.summary || []), ...(item.content || [])].join('\n').trim();
      const title = (txt.match(/\*\*([^*]+)\*\*/) || [])[1] || txt.split('\n')[0];
      return title ? { id, kind: 'think', text: title.slice(0, 160) } : null;
    }
    default: return null;
  }
}

/** Politica di sandbox del protocollo, dai permessi. */
export function sandboxPolicy(perms, dir) {
  if (perms.files === 'full') return { type: 'dangerFullAccess' };
  if (perms.files === 'read') return { type: 'readOnly', networkAccess: !!perms.network };
  return { type: 'workspaceWrite', writableRoots: [dir, ...(perms.dirs || [])].filter(Boolean), networkAccess: !!perms.network,
    excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}
export const sandboxMode = (perms) => ({ full: 'danger-full-access', read: 'read-only' }[perms.files] || 'workspace-write');
export const approvalPolicy = (perms) => ({ ask: 'untrusted', auto: 'on-request' }[perms.commands] || 'never');

class StartError extends Error {}

/**
 * Un turno con codex app-server.
 * onApproval(richiesta) → Promise della decisione; richiesta.type: command | files | permissions | elicitation | question.
 * Lancia StartError se Codex server non parte (così chi chiama può ripiegare su codex exec).
 */
export async function appTurn({ bin, pathDirs = [], env, threadId, dir, input, inputNew, perms, config, model, signal, onDelta, onStep, onApproval }) {
  if (!bin) throw new StartError('programma Codex non trovato');
  const procEnv = { ...env, PATH: [...pathDirs, env.PATH].filter(Boolean).join(':') };
  const child = spawn(bin, ['app-server'], { env: procEnv, cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
  const tag = `[${(threadId || 'nuovo').slice(0, 8)}]`;
  log(`${tag} avvio ${bin} app-server`);
  let stderr = '';
  child.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
  let nextId = 1;
  const pending = new Map();                              // nostre richieste in attesa di risposta
  let finish;                                              // chiude il turno (resolve/reject)
  const done = new Promise((res, rej) => { finish = { res, rej }; });
  done.catch(() => {});
  let started = false, running = false, exited = false, turnId = null, tid = threadId || null;
  const send = (msg) => { if (!exited && child.stdin.writable) child.stdin.write(JSON.stringify(msg) + '\n'); };
  const request = (method, params, ms = 90_000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Codex non ha risposto a ${method}`)); }, ms);
    pending.set(id, { resolve: (r) => { clearTimeout(timer); resolve(r); }, reject: (e) => { clearTimeout(timer); reject(e); }, method });
    log(`${tag} → ${method} ${short(params, 300)}`);
    send({ id, method, params });
  });
  child.stdin.on('error', () => {});
  child.on('error', (e) => { exited = true; const err = running ? e : new StartError(e.message); for (const p of pending.values()) p.reject(err); finish.rej(err); });
  child.on('exit', (code, sig) => {
    exited = true;
    log(`${tag} uscita ${code ?? sig}${stderr ? ' · ' + short(stderr.trim(), 600) : ''}`);
    const detail = stderr.trim().split('\n').filter(Boolean).slice(-3).join(' · ');
    const err = new (running ? Error : StartError)(`Codex si è chiuso (${code ?? sig})${detail ? ': ' + detail : ''}`);
    for (const p of pending.values()) p.reject(err);
    finish.rej(err);
  });

  // ---- messaggi da Codex ----
  let text = '';
  const msgText = new Map();                              // itemId → testo del messaggio (per i delta)
  const cmdOut = new Map();                               // itemId → output accumulato
  const steps = new Map();
  const answer = async (msg) => {
    const { id, method, params: p = {} } = msg;
    const reply = (result) => { log(`${tag} ← risposta a ${method}: ${short(result, 200)}`); send({ id, result }); };
    const fail = (message) => { log(`${tag} ← rifiuto ${method}: ${message}`); send({ id, error: { code: -32601, message } }); };
    try {
      if (method === 'item/commandExecution/requestApproval') {
        const d = await onApproval({ type: 'command', itemId: p.itemId, command: p.command || '', cwd: p.cwd || dir, reason: p.reason || null,
          kind: p.kind, actions: p.commandActions || [], amendment: p.proposedExecpolicyAmendment || null, network: p.networkApprovalContext || null });
        return reply({ decision: ['accept', 'acceptForSession', 'decline', 'cancel'].includes(d) ? d : 'decline' });
      }
      if (method === 'item/fileChange/requestApproval') {
        const st = steps.get(p.itemId);
        const d = await onApproval({ type: 'files', itemId: p.itemId, reason: p.reason || null, grantRoot: p.grantRoot || null, changes: st?.changes || [] });
        return reply({ decision: ['accept', 'acceptForSession', 'decline', 'cancel'].includes(d) ? d : 'decline' });
      }
      if (method === 'item/permissions/requestApproval') {
        const d = await onApproval({ type: 'permissions', itemId: p.itemId, reason: p.reason || null, cwd: p.cwd || dir, permissions: p.permissions || {} });
        if (d === 'accept' || d === 'acceptForSession') {
          const granted = {};
          if (p.permissions?.network) granted.network = p.permissions.network;
          if (p.permissions?.fileSystem) granted.fileSystem = p.permissions.fileSystem;
          return reply({ permissions: granted, scope: d === 'acceptForSession' ? 'session' : 'turn' });
        }
        return reply({ permissions: {}, scope: 'turn' });
      }
      if (method === 'mcpServer/elicitation/request') {
        if (p.mode && !['form', 'openai/form', 'openaiForm'].includes(p.mode)) return reply({ action: 'decline', content: null, _meta: null });
        // conferma di uno strumento (es. il browser): _meta dice quale strumento e con quali dati
        const m = p._meta && typeof p._meta === 'object' ? p._meta : {};
        const persist = [].concat(m.persist || []);
        const d = await onApproval({ type: 'elicitation', server: p.serverName, message: p.message || '',
          tool: typeof m.tool_name === 'string' ? m.tool_name : null, params: m.tool_params ?? null, canSession: persist.includes('session') });
        if (d === 'accept' || d === 'acceptForSession') return reply({ action: 'accept', content: {}, _meta: d === 'acceptForSession' && persist.includes('session') ? { persist: 'session' } : null });
        return reply({ action: d === 'cancel' ? 'cancel' : 'decline', content: null, _meta: null });
      }
      if (method === 'item/tool/requestUserInput') {
        const res = await onApproval({ type: 'question', questions: (p.questions || []).map(q => ({ id: q.id, header: q.header, question: q.question,
          options: (q.options || []).map(o => o.label), secret: !!q.isSecret })) });
        const answers = {};
        for (const q of p.questions || []) answers[q.id] = { answers: res && res[q.id] != null ? [String(res[q.id])] : [] };
        return reply({ answers });
      }
      fail(`chatStorm non gestisce ${method}`);
    } catch (e) { fail(String(e?.message || e)); }
  };
  const onNotify = ({ method, params: p = {} }) => {
    if (method !== 'item/agentMessage/delta' && method !== 'item/commandExecution/outputDelta') log(`${tag} • ${method} ${short(p, 240)}`);
    if (p.threadId && tid && p.threadId !== tid) return;
    switch (method) {
      case 'item/agentMessage/delta': {
        const prev = msgText.get(p.itemId) || '';
        if (!prev && text) { text += '\n\n'; onDelta?.('\n\n'); }
        msgText.set(p.itemId, prev + p.delta);
        text += p.delta; onDelta?.(p.delta);
        break;
      }
      case 'item/started': case 'item/completed': {
        const item = p.item || {}, fin = method === 'item/completed';
        if (item.type === 'agentMessage') {
          const prev = msgText.get(item.id) || '';
          const full = String(item.text || '');
          if (fin && full.length > prev.length && full.startsWith(prev)) {   // testo arrivato senza (tutti i) delta
            const add = full.slice(prev.length);
            if (!prev && text) { text += '\n\n'; onDelta?.('\n\n'); }
            text += add; onDelta?.(add); msgText.set(item.id, full);
          }
          break;
        }
        const st = stepFromItem(item, dir, fin);
        if (st) {
          if (st.kind === 'cmd' && !st.output && cmdOut.get(st.id)) st.output = tail(cmdOut.get(st.id));
          steps.set(st.id, st); onStep?.(st);
        }
        break;
      }
      case 'item/commandExecution/outputDelta': {
        const out = (cmdOut.get(p.itemId) || '') + p.delta;
        cmdOut.set(p.itemId, out.slice(-20000));
        const st = steps.get(p.itemId);
        if (st) { st.output = tail(out); onStep?.(st); }
        break;
      }
      case 'turn/plan/updated':
        onStep?.({ id: 'plan', kind: 'plan', items: (p.plan || []).map(s => ({ text: String(s.step || ''), done: s.status === 'completed' })) });
        break;
      case 'error':
        if (!p.willRetry && p.error?.message) onStep?.({ id: `err-${Date.now()}`, kind: 'error', message: String(p.error.message).slice(0, 500) });
        break;
      case 'turn/started':
        if (p.turn?.id) turnId = p.turn.id;
        break;
      case 'turn/completed': {
        const t = p.turn || {};
        if (turnId && t.id && t.id !== turnId) break;
        if (t.status === 'completed') finish.res();
        else if (t.status === 'interrupted') finish.rej(Object.assign(new Error('Interrotto'), { aborted: true }));
        else finish.rej(new Error(t.error?.message || 'Codex non è riuscito a completare il lavoro'));
        break;
      }
    }
  };
  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { log(`${tag} riga non valida: ${short(line, 200)}`); return; }
    if (msg.id !== undefined && msg.method) answer(msg);                                  // richiesta di Codex
    else if (msg.id !== undefined) {                                                       // risposta a una nostra richiesta
      const p = pending.get(msg.id); if (!p) return;
      pending.delete(msg.id);
      if (msg.error) { log(`${tag} ✕ ${p.method}: ${short(msg.error)}`); p.reject(new Error(msg.error.message || `errore in ${p.method}`)); }
      else p.resolve(msg.result);
    } else if (msg.method) onNotify(msg);
  });

  // ---- Stop ----
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    log(`${tag} stop`);
    if (tid && turnId && !exited) request('turn/interrupt', { threadId: tid, turnId }, 3000).catch(() => {});
    setTimeout(() => { if (!exited) child.kill('SIGTERM'); }, 2500).unref();
    setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, 5000).unref();
    finish.rej(Object.assign(new Error('Interrotto'), { aborted: true }));
  };
  if (signal) { if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true }); }

  // ---- avvio: initialize → thread → turn ----
  const threadParams = { cwd: dir, approvalPolicy: approvalPolicy(perms), sandbox: sandboxMode(perms), config: config || null, ...(model ? { model } : {}) };
  try {
    await Promise.race([request('initialize', { clientInfo: { name: 'chatstorm', title: 'chatStorm', version: '1' },
      capabilities: { experimentalApi: false, requestAttestation: false } }, 30_000), done]);
    send({ method: 'initialized' });
    started = true;
    let res = null;
    if (tid) {
      try { res = await Promise.race([request('thread/resume', { threadId: tid, ...threadParams, excludeTurns: true }), done]); }
      catch (e) {
        if (e.aborted) throw e;
        log(`${tag} ripresa non riuscita (${e.message}): nuova conversazione`);
        onStep?.({ id: 'no-resume', kind: 'error', message: 'Codex non ha ritrovato la conversazione precedente: questa risposta riparte senza il contesto di prima.' });
        res = null;
      }
    }
    const fresh = !res;
    if (!res) res = await Promise.race([request('thread/start', threadParams), done]);
    tid = res?.thread?.id || tid;
    const text0 = fresh && inputNew ? inputNew : input;
    const turn = await Promise.race([request('turn/start', { threadId: tid, input: [{ type: 'text', text: text0, text_elements: [] }],
      cwd: dir, approvalPolicy: approvalPolicy(perms), sandboxPolicy: sandboxPolicy(perms, dir) }), done]);
    if (turn?.turn?.id) turnId = turn.turn.id;
    running = true;
    await done;
    return { text: text.trim(), sessionId: tid, resumedNew: !!(threadId && tid !== threadId) };
  } catch (e) {
    // finché il turno non è partito, un errore vuol dire che Codex server non si è avviato come previsto
    if (!running && !(e instanceof StartError) && !e.aborted) throw new StartError(e.message);
    throw e;
  } finally {
    signal?.removeEventListener?.('abort', stop);
    rl.close();
    for (const p of pending.values()) p.reject(new Error('turno finito'));
    if (!exited) { try { child.stdin.end(); } catch {} setTimeout(() => { if (!exited) child.kill('SIGTERM'); }, 1500).unref(); }
  }
}
export { StartError };
