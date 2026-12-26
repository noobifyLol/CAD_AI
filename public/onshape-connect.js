// Connects an Onshape account and sends a feature into a Part Studio (server side: onshapeApp.js).
// Shared by the main page ("Send to Onshape") and the panel inside Onshape (/onshape).
// window.CadAiOnshape = { status(), grant(), connect(), insert({ code, name, target }), parseUrl(url) }
(() => {
  const KEY = 'cadAiOnshapeGrant';
  let grant = localStorage.getItem(KEY) || '';
  let configured = null;
  const listeners = new Set();
  const store = value => {
    grant = value || '';
    if (grant) localStorage.setItem(KEY, grant); else localStorage.removeItem(KEY);
    listeners.forEach(fn => fn(grant));
  };

  window.addEventListener('message', event => {
    if (event.origin === location.origin && event.data?.type === 'cad-ai-onshape-grant' && event.data.ok && event.data.grant) store(event.data.grant);
  });
  window.addEventListener('storage', event => { if (event.key === KEY && event.newValue) store(event.newValue); });

  async function status() {
    if (configured === null) {
      try { configured = Boolean((await (await fetch('/onshape/status')).json()).configured); } catch { configured = false; }
    }
    return configured;
  }

  // Sign-in pages cannot load inside Onshape's frame, so it opens in a popup. The popup sends
  // the sealed grant back by message, and the server also keeps it under a one-time code, in
  // case the popup cannot reach this page (Onshape's frame keeps its storage separate).
  function connect() {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const pickup = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    window.open(`/onshape/oauth/start?pickup=${pickup}`, 'cadAiOnshapeConnect', 'width=560,height=720');
    const before = grant;
    return new Promise((resolve, reject) => {
      let finished = false;
      const started = Date.now();
      const watcher = value => {
        if (finished || !value || value === before) return;
        finished = true;
        listeners.delete(watcher);
        resolve(value);
      };
      listeners.add(watcher);
      const poll = async () => {
        if (finished) return;
        if (Date.now() - started > 5 * 60 * 1000) {
          finished = true;
          listeners.delete(watcher);
          reject(new Error('Onshape sign-in was not finished.'));
          return;
        }
        try {
          const answer = await (await fetch(`/onshape/oauth/pickup?code=${pickup}`)).json();
          if (answer.ok && answer.grant) { store(answer.grant); return; }
        } catch { /* try again */ }
        setTimeout(poll, 2000);
      };
      setTimeout(poll, 3000);
    });
  }

  function parseUrl(url) {
    const m = String(url || '').match(/\/documents\/([0-9a-f]{24})\/w\/([0-9a-f]{24})\/e\/([0-9a-f]{24})/i);
    if (!m) return null;
    const server = String(url).match(/^https:\/\/[a-z0-9-]+\.onshape\.com/i)?.[0] || 'https://cad.onshape.com';
    return { documentId: m[1], workspaceId: m[2], elementId: m[3], server };
  }

  // Returns the server's answer: { ok, status, message, featureStudioId, featureId }.
  async function insert({ code, name, target }) {
    if (!grant) await connect();
    const send = () => fetch('/onshape/insert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Onshape-Grant': grant },
      body: JSON.stringify({ ...target, code, name }),
    });
    let response = await send();
    let data = await response.json();
    if (data.needsConnect) {
      store('');
      await connect();
      response = await send();
      data = await response.json();
    }
    if (data.grant) store(data.grant);
    if (!response.ok) throw new Error(data.error || 'Onshape did not accept the part.');
    return data;
  }

  window.CadAiOnshape = { status, grant: () => grant, connect, insert, parseUrl, onChange: fn => listeners.add(fn) };
})();
