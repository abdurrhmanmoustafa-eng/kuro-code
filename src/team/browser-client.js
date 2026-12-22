// Talks to the workspace server from its own web page. The sign-in is an HttpOnly cookie, so nothing
// secret is reachable from scripts on the page.
export const browserClient = {
  async call(method, path, body) {
    let r;
    try {
      r = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    } catch {
      throw new Error('The workspace cannot be reached. Check your connection.');
    }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || `The server answered ${r.status}.`), { status: r.status });
    return data;
  },

  live(onMessage, onState) {
    let ws;
    let timer;
    let wait = 1000;
    let stopped = false;
    const open = () => {
      ws = new WebSocket(`${window.location.origin.replace(/^http/, 'ws')}/api/live`);
      ws.onopen = () => {
        wait = 1000;
        onState(true);
      };
      ws.onmessage = (e) => onMessage(JSON.parse(e.data));
      ws.onclose = (e) => {
        if (stopped) return;
        if (e.code === 4001) return onMessage({ type: 'signedOut' });
        onState(false);
        timer = setTimeout(open, wait);
        wait = Math.min(wait * 2, 20000);
        return undefined;
      };
    };
    open();
    return () => {
      stopped = true;
      clearTimeout(timer);
      ws.close();
    };
  },

  download(path) {
    window.location.assign(`/api/files/download?path=${encodeURIComponent(path)}`);
  },
};
