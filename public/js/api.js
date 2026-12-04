// Chiamate al server locale.
async function req(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Errore ${res.status}`);
  return data;
}

export const api = {
  status: () => req('GET', '/api/status'),
  settings: () => req('GET', '/api/settings'),
  providers: () => req('GET', '/api/providers'),
  models: () => req('GET', '/api/models'),
  saveSettings: (s) => req('PUT', '/api/settings', s),
  testImage: () => req('POST', '/api/images/test'),

  boards: () => req('GET', '/api/boards'),
  board: (id) => req('GET', `/api/boards/${id}`),
  createBoard: (name) => req('POST', '/api/boards', { name }),
  updateBoard: (id, patch) => req('PATCH', `/api/boards/${id}`, patch),
  deleteBoard: (id) => req('DELETE', `/api/boards/${id}`),

  chats: () => req('GET', '/api/chats'),
  chat: (id) => req('GET', `/api/chats/${id}`),
  createChat: (body = {}) => req('POST', '/api/chats', body),
  updateChat: (id, patch) => req('PATCH', `/api/chats/${id}`, patch),
  deleteChat: (id) => req('DELETE', `/api/chats/${id}`),
  stopChat: (id) => req('POST', `/api/chats/${id}/stop`),
  busy: () => req('GET', '/api/busy'),
  waiting: () => req('GET', '/api/waiting'),
  /** Proposta di sotto-chat: { action: 'accept', parts, boardId } oppure { action: 'decline', boardId }. */
  split: (id, messageId, body) => req('POST', `/api/chats/${id}/split/${messageId}`, body),
  /** Risposta a una richiesta di permesso: { decision: accept|always|session|decline } oppure { answers }. */
  approve: (id, aid, body) => req('POST', `/api/chats/${id}/approvals/${aid}`, body),
  summarize: (id) => req('POST', `/api/chats/${id}/summarize`),
  icon: (id, refreshPrompt, mode) => req('POST', `/api/chats/${id}/icon`, { refreshPrompt, mode }),
  files: (id) => req('GET', `/api/chats/${id}/files`),
  openFile: (id, path = '', reveal = false) => req('POST', `/api/chats/${id}/open`, { path, reveal }),
  /** Finestra del Mac per scegliere una cartella (la apre l'app). Fuori dall'app restituisce undefined. */
  async chooseFolder(from, lang) {
    const res = await fetch(`/__app/choose-folder?${new URLSearchParams({ from: from || '', lang: lang || 'it' })}`).catch(() => null);
    if (!res?.ok) return undefined;
    return (await res.json()).path || null;
  },

  loginState: () => req('GET', '/api/codex/login'),
  loginStart: () => req('POST', '/api/codex/login'),
  loginCancel: () => req('DELETE', '/api/codex/login'),
  update: () => req('GET', '/api/update'),
  licenses: () => req('GET', '/api/licenses'),

  exportMap: (doc) => req('POST', '/api/export', doc),
  importMap: (data) => req('POST', '/api/import', { data }),

  suggestLinks: (boardId) => req('POST', '/api/ai/suggest-links', { boardId }),
  clusters: (boardId, itemIds) => req('POST', '/api/ai/clusters', { boardId, itemIds }),
  synthesis: (boardId, itemIds) => req('POST', '/api/ai/synthesis', { boardId, itemIds }),

  /** Invia un messaggio e legge la risposta in streaming. */
  async sendMessage(chatId, text, boardId, { onDelta, signal }) {
    const res = await fetch(`/api/chats/${chatId}/message`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, boardId }), signal,
    });
    if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error || `Errore ${res.status}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '', done = null;
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = chunk.split('\n').find(l => l.startsWith('data: '));
        if (!line) continue;
        const ev = JSON.parse(line.slice(6));
        if (ev.type === 'delta') onDelta(ev.data);
        else if (ev.type === 'done') done = ev.data;
        else if (ev.type === 'error') throw new Error(ev.data);
      }
    }
    return done;
  },

  /**
   * Eventi in tempo reale dal motore (stream con fetch: funziona anche dentro l'app, senza porta). Si ricollega da solo.
   * onState(true/false) dice se il motore è raggiungibile.
   */
  events(onEvent, onState = () => {}) {
    let stopped = false;
    (async () => {
      while (!stopped) {
        try {
          const res = await fetch('/api/events', { cache: 'no-store' });
          if (!res.ok || !res.body) throw new Error(`motore ${res.status}`);
          onState(true);
          const reader = res.body.getReader(), dec = new TextDecoder();
          let buf = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, i); buf = buf.slice(i + 2);
              for (const line of block.split('\n')) {
                if (!line.startsWith('data: ')) continue;
                try { onEvent(JSON.parse(line.slice(6))); } catch (e) { console.error(e); }
              }
            }
          }
        } catch {}
        if (!stopped) { onState(false); await new Promise(r => setTimeout(r, 1500)); }
      }
    })();
    return { close() { stopped = true; } };
  },
};
