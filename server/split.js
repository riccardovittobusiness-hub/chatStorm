// Sotto-chat: quando un messaggio contiene più richieste indipendenti, il modello può proporre di dividerle
// in chat separate (contesto separato, collegate sulla mappa). La proposta arriva in un blocco <dividi>…</dividi>
// che non si mostra mai così com'è: diventa una finestra che l'utente accetta o rifiuta.

export const MAX_PARTS = 6;
const OPEN = '<dividi>', CLOSE = '</dividi>';

/** Regole per il modello, aggiunte a ogni messaggio quando la divisione è permessa. */
export const SPLIT_TURN = `<sotto_chat>
Se il messaggio dell'utente contiene due o più richieste indipendenti, ognuna con un lavoro sostanzioso (per esempio "scrivi il piano marketing, prepara il preventivo e progetta il logo"), puoi proporre di dividerle in sotto-chat: ognuna lavora con un contesto suo, in parallelo, ed è collegata a questa chat sulla mappa.
Per proporlo rispondi SOLO con questo blocco, come prima cosa e prima di fare qualsiasi altra azione (niente comandi, niente file, niente ricerche), poi fermati:
<dividi>{"motivo": "una frase per l'utente", "parti": [{"titolo": "titolo breve", "richiesta": "la richiesta completa per quella sotto-chat"}]}</dividi>
- da 2 a ${MAX_PARTS} parti; ogni "richiesta" deve essere autosufficiente e contenere tutto il contesto utile, perché la sotto-chat non vede questa conversazione; scrivila nella lingua dell'utente;
- non proporlo per una sola richiesta fatta di più passi, per domande brevi, quando le parti dipendono strettamente l'una dall'altra o quando l'utente chiede di fare tutto qui;
- l'utente può accettare o rifiutare: se rifiuta, fai tutto in questa chat.
</sotto_chat>`;

/** Il messaggio con cui la chat riparte quando l'utente rifiuta la divisione. */
export const DECLINE_TEXT = { it: 'Preferisco non dividere: fai tutto qui, in questa chat.', en: "I'd rather not split it: do everything here, in this chat." };

/**
 * Filtro per lo streaming: lascia passare il testo e trattiene i blocchi <dividi>…</dividi> (anche spezzati tra più pezzi).
 * onText riceve solo il testo da mostrare; alla fine `found` contiene la proposta (già controllata) o null.
 */
export class SplitFilter {
  constructor(onText) { this.onText = onText; this.buf = ''; this.inBlock = false; this.found = null; }
  push(d) {
    this.buf += d;
    for (;;) {
      if (!this.inBlock) {
        const i = this.buf.indexOf(OPEN);
        if (i >= 0) { this.out(this.buf.slice(0, i)); this.buf = this.buf.slice(i + OPEN.length); this.inBlock = true; continue; }
        let keep = 0;                                       // la fine del testo potrebbe essere l'inizio di "<dividi>"
        for (let k = Math.min(OPEN.length - 1, this.buf.length); k > 0; k--) if (OPEN.startsWith(this.buf.slice(-k))) { keep = k; break; }
        this.out(this.buf.slice(0, this.buf.length - keep));
        this.buf = this.buf.slice(this.buf.length - keep);
        return;
      }
      const j = this.buf.indexOf(CLOSE);
      if (j < 0) return;                                   // il blocco non è ancora finito
      this.found ||= parseProposal(this.buf.slice(0, j));
      this.buf = this.buf.slice(j + CLOSE.length);
      this.inBlock = false;
    }
  }
  /** Fine della risposta: un blocco rimasto aperto si prova a leggere; il resto del testo esce. */
  end() {
    if (this.inBlock) { this.found ||= parseProposal(this.buf); this.buf = ''; this.inBlock = false; }
    else { this.out(this.buf); this.buf = ''; }
  }
  out(s) { if (s) this.onText(s); }
}

/** Toglie i blocchi <dividi> da un testo completo e restituisce la proposta (la prima valida). */
export function extractSplit(text = '') {
  let found = null, clean = '', rest = String(text);
  for (;;) {
    const i = rest.indexOf(OPEN);
    if (i < 0) { clean += rest; break; }
    clean += rest.slice(0, i);
    rest = rest.slice(i + OPEN.length);
    const j = rest.indexOf(CLOSE);
    const body = j < 0 ? rest : rest.slice(0, j);
    found ||= parseProposal(body);
    rest = j < 0 ? '' : rest.slice(j + CLOSE.length);
  }
  return { text: clean.trim(), split: found };
}

/** JSON della proposta → { reason, parts: [{ title, prompt }] } con controlli; null se non è usabile. */
export function parseProposal(raw = '') {
  const s = String(raw).replace(/```(?:json)?/g, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  let j; try { j = JSON.parse(s.slice(a, b + 1)); } catch { return null; }
  const parts = cleanParts(j.parti || j.parts || []);
  if (parts.length < 2) return null;
  return { reason: String(j.motivo || j.reason || '').trim().slice(0, 400), parts };
}
/** Parti scritte dal modello o modificate dall'utente nella finestra. */
export function cleanParts(list) {
  if (!Array.isArray(list)) return [];
  return list.map(p => ({
    title: String(p?.titolo ?? p?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
    prompt: String(p?.richiesta ?? p?.prompt ?? '').trim().slice(0, 8000),
  })).filter(p => p.prompt).map(p => {
    const title = p.title || p.prompt.split(/\s+/).slice(0, 6).join(' ').slice(0, 80);
    return { ...p, title: title.charAt(0).toUpperCase() + title.slice(1) };
  }).slice(0, MAX_PARTS);
}

/** Nome della sottocartella di una sotto-chat Esegui: "1 Piano marketing". */
export function subFolderName(title, i) {
  const words = String(title).replace(/[^\p{L}\p{N}\s-]/gu, ' ').split(/\s+/).filter(Boolean);
  let name = String(i + 1);
  for (const w of words) { if ((name + ' ' + w).length > 48) break; name += ' ' + w; }
  return name;
}

/** Contesto di partenza di una sotto-chat: da dove nasce e cosa fanno le altre. */
export function seedFor(parent, original, parts, i) {
  const others = parts.filter((_, k) => k !== i).map(p => `«${p.title}»`).join(', ');
  return `Questa chat è una sotto-chat di «${parent.title}», aperta per dividere il lavoro: ha un contesto suo, separato dalla chat principale.
La richiesta originale dell'utente nella chat principale era:
"""
${String(original).slice(0, 6000)}
"""
Tu ti occupi solo di questa parte: «${parts[i].title}».${others ? ` Le altre parti (${others}) sono seguite da altre sotto-chat: non rifarle.` : ''}`;
}
