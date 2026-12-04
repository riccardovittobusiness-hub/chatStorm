// Permessi delle chat in modalità Esegui: cosa può fare l'agente e quando deve chiedere.
// Valgono le impostazioni predefinite (Impostazioni → Permessi); ogni chat può averne di sue.
import { checkWorkDir } from './task.js';

export const COMMANDS = ['ask', 'auto', 'never'];   // chiedi prima dei comandi · chiedi solo per uscire dai limiti · non chiedere
export const FILES = ['work', 'read', 'full'];      // cartella di lavoro (+ cartelle in più) · solo lettura · tutto il Mac

const list = (v) => { try { const a = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(a) ? a : []; } catch { return []; } };

/** Permessi predefiniti, dalle impostazioni. */
export function defaults(settings = {}) {
  return {
    commands: COMMANDS.includes(settings.permCommands) ? settings.permCommands : 'ask',
    files: FILES.includes(settings.permFiles) ? settings.permFiles : 'work',
    dirs: list(settings.permDirs).filter(d => typeof d === 'string'),
    network: settings.taskNetwork === 'true',
    web: settings.webTools !== 'false',
    browser: settings.permBrowser === 'true',
  };
}
/** Permessi effettivi di una chat: i suoi, se li ha, altrimenti i predefiniti. */
export function forChat(chat, settings) {
  const base = defaults(settings);
  if (!chat?.perms) return { ...base, custom: false };
  let own; try { own = JSON.parse(chat.perms); } catch { own = null; }
  if (!own) return { ...base, custom: false };
  return { ...base, ...clean(own, { checkDirs: false }), custom: true };
}
/** Controlla e normalizza i permessi arrivati dall'interfaccia. Le cartelle in più seguono le regole delle cartelle di lavoro. */
export function clean(p = {}, { checkDirs = true } = {}) {
  const out = {};
  if (COMMANDS.includes(p.commands)) out.commands = p.commands;
  if (FILES.includes(p.files)) out.files = p.files;
  if (p.dirs !== undefined) out.dirs = [...new Set(list(p.dirs).map(d => (checkDirs ? checkWorkDir(d) : String(d))))].slice(0, 20);
  for (const k of ['network', 'web', 'browser']) if (p[k] !== undefined) out[k] = !!p[k];
  return out;
}

// ---------- Comandi "consentiti sempre" ----------
// Una regola è l'inizio di un comando, in parole: ["npm", "install"] consente "npm install …" senza chiedere.
// Per i comandi che possono fare danni (cancellare, privilegi, rete, script arbitrari) "sempre" non si offre.
const RISKY = new Set(['rm', 'rmdir', 'sudo', 'su', 'doas', 'chmod', 'chown', 'dd', 'mkfs', 'diskutil', 'kill', 'killall', 'pkill', 'launchctl',
  'curl', 'wget', 'ssh', 'scp', 'rsync', 'nc', 'osascript', 'open', 'mv', 'bash', 'sh', 'zsh', 'eval', 'exec', 'xargs', 'find', 'security', 'defaults',
  'networksetup', 'shutdown', 'reboot', 'crontab', 'env', 'nohup', 'git']);
const SAFE_GIT = new Set(['status', 'diff', 'log', 'show', 'branch', 'add', 'commit', 'init', 'checkout', 'switch', 'stash']);
const WRAP = /^(?:\/bin\/|\/usr\/bin\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/;

/** Divide un comando in parole (virgolette semplici e doppie), togliendo l'eventuale "bash -lc '…'". */
export function words(command = '') {
  const c = String(command).trim().match(WRAP)?.[2] ?? String(command).trim();
  const out = []; let cur = '', q = null, has = false;
  for (const ch of c) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (cur || has) out.push(cur); cur = ''; has = false; continue; }
    if (/[|;&<>()`$]/.test(ch)) return null;              // pipe, concatenazioni, sottoshell: niente regole automatiche
    cur += ch;
  }
  if (q) return null;
  if (cur || has) out.push(cur);
  return out;
}
/** La regola da proporre per "Consenti sempre", o null se il comando è troppo rischioso per una regola. */
export function suggestRule(command, amendment) {
  const w = words(command);
  if (!w?.length) return null;
  const prog = w[0].split('/').pop();
  if (RISKY.has(prog) && !(prog === 'git' && SAFE_GIT.has(w[1]))) return null;
  if (Array.isArray(amendment) && amendment.length && amendment.every(t => typeof t === 'string')) {
    const a = amendment.map(t => t.split('/').pop() === prog ? prog : t);
    if (a[0] === prog) return a.slice(0, 3);
  }
  const second = w[1];
  return second && /^[a-z][\w:.-]*$/i.test(second) && !second.includes('/') ? [prog, second] : [prog];
}
/** Il comando inizia con una delle regole salvate? */
export function allowedBy(rules, command) {
  const w = words(command);
  if (!w?.length) return null;
  const prog = w[0].split('/').pop();
  const norm = [prog, ...w.slice(1)];
  return list(rules).find(r => Array.isArray(r.prefix) && r.prefix.length && r.prefix.every((t, i) => norm[i] === t)) || null;
}
