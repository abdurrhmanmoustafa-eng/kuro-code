// Kuro Code on the phone: this runs in the iPhone app's web view before the interface loads. It gives
// the interface the same window.k3 the desktop window has, but over HTTPS to the PC:
// invoke() becomes a request and on() listens to a live event stream that resumes where it left off.
(function () {
  'use strict';
  var cfg = window.__K3_REMOTE || {};
  var token = cfg.token || '';
  try {
    var m = /[#&]token=([^&]+)/.exec(location.hash);
    if (m) {
      token = decodeURIComponent(m[1]);
      sessionStorage.setItem('k3token', token);
      history.replaceState(null, '', location.pathname);
    } else if (!token) token = sessionStorage.getItem('k3token') || '';
  } catch (e) {
    /* storage blocked */
  }
  var nativeHandler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.k3;
  function post(msg) {
    try {
      if (nativeHandler) nativeHandler.postMessage(msg);
    } catch (e) {
      /* not in the app */
    }
  }

  var listeners = {};
  function emit(channel, payload) {
    var set = listeners[channel];
    if (!set) return;
    set.forEach(function (cb) {
      try {
        cb(payload);
      } catch (e) {
        console.error(e);
      }
    });
  }

  // binary data crosses JSON as { __b64 }
  function toB64(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function enc(v) {
    if (v == null || typeof v !== 'object') return v;
    if (v instanceof ArrayBuffer) return { __b64: toB64(new Uint8Array(v)) };
    if (ArrayBuffer.isView(v)) return { __b64: toB64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
    if (Array.isArray(v)) return v.map(enc);
    var o = {};
    for (var k in v) if (Object.prototype.hasOwnProperty.call(v, k)) o[k] = enc(v[k]);
    return o;
  }
  function dec(v) {
    if (v == null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(dec);
    if (typeof v.__b64 === 'string' && Object.keys(v).length === 1) {
      var bin = atob(v.__b64);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    var o = {};
    for (var k in v) if (Object.prototype.hasOwnProperty.call(v, k)) o[k] = dec(v[k]);
    return o;
  }

  function request(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
  }

  // Things the desktop does with native windows happen on the phone instead.
  var local = {
    'browser:layout': function () {
      return null;
    },
    'shell:openExternal': function (url) {
      if (!/^https?:\/\//.test(String(url))) return null;
      if (nativeHandler) post({ type: 'open', url: String(url) });
      else window.open(String(url), '_blank', 'noopener');
      return null;
    },
    'shell:openPath': function (p) {
      window.dispatchEvent(new CustomEvent('k3:viewfile', { detail: { path: p } }));
      return null;
    },
    'shell:showItem': function (p) {
      window.dispatchEvent(new CustomEvent('k3:viewfile', { detail: { path: p } }));
      return null;
    },
    'dialog:openFolder': function () {
      return new Promise(function (resolve) {
        window.dispatchEvent(new CustomEvent('k3:pickfolder', { detail: { resolve: resolve } }));
      }).then(function (dir) {
        if (!dir) return null;
        return invoke('project:remember', dir).then(function () {
          return dir;
        });
      });
    },
    'dialog:openFiles': function () {
      return [];
    },
    'update:install': function () {
      throw new Error('Install updates on the PC.');
    },
  };

  function invoke(channel) {
    var args = Array.prototype.slice.call(arguments, 1);
    if (local[channel]) {
      try {
        return Promise.resolve(local[channel].apply(null, args));
      } catch (e) {
        return Promise.reject(e);
      }
    }
    return request('/api/invoke', { channel: channel, args: enc(args) }).then(function (res) {
      if (res.status === 401) {
        post({ type: 'unpaired' });
        throw new Error('This phone is not paired with the PC any more.');
      }
      return res.json().then(
        function (j) {
          if (!j.ok) throw new Error(j.error || 'The PC could not do that.');
          return dec(j.result);
        },
        function () {
          throw new Error('The PC sent a reply the app could not read.');
        },
      );
    });
  }

  function on(channel, cb) {
    (listeners[channel] = listeners[channel] || new Set()).add(cb);
    return function () {
      listeners[channel].delete(cb);
    };
  }

  // ------------------------------------------------------------ the live event stream
  var lastId = '';
  var lastData = 0;
  var connected = false;
  var current = null;
  var banner = null;
  var bannerTimer = 0;

  function setConnected(on) {
    if (connected === on) return;
    connected = on;
    document.documentElement.classList.toggle('offline', !on);
    post({ type: 'connection', connected: on });
    emit('remote:connection', { connected: on });
    clearTimeout(bannerTimer);
    if (on) {
      if (banner) banner.style.display = 'none';
    } else {
      bannerTimer = setTimeout(function () {
        if (!banner && document.body) {
          banner = document.createElement('div');
          banner.className = 'conn-banner';
          banner.textContent = 'Reconnecting to your PC…';
          document.body.appendChild(banner);
        }
        if (banner) banner.style.display = '';
      }, 1500);
    }
  }

  function handleBlock(block) {
    var id = null;
    var data = '';
    var lines = block.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (line.indexOf('id: ') === 0) id = line.slice(4);
      else if (line.indexOf('data: ') === 0) data += line.slice(6);
    }
    if (id) lastId = id;
    if (!data) return;
    var msg;
    try {
      msg = JSON.parse(data);
    } catch (e) {
      return;
    }
    deliver(msg);
  }

  function deliver(msg) {
    var payload = dec(msg.p);
    if (msg.c === 'remote:notify') post({ type: 'notify', note: payload });
    emit(msg.c, payload);
  }

  // Through a web link (a tunnel or proxy) event streams are often held back; use long polling there.
  var mode = /^(\d+\.){3}\d+$|^localhost$|^\[/.test(location.hostname) ? 'stream' : 'poll';

  async function pollLoop() {
    var backoff = 400;
    for (;;) {
      var ac = new AbortController();
      current = ac;
      var timer = setTimeout(function () {
        ac.abort();
      }, 40000);
      try {
        var res = await fetch('/api/poll?last=' + encodeURIComponent(lastId), { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', signal: ac.signal });
        clearTimeout(timer);
        if (res.status === 401) {
          post({ type: 'unpaired' });
          setConnected(false);
          await sleep(5000);
          continue;
        }
        if (!res.ok) throw new Error('status ' + res.status);
        var j = await res.json();
        lastData = Date.now();
        setConnected(true);
        backoff = 400;
        if (j.reset) {
          lastId = j.last;
          emit('remote:reset', { boot: j.boot });
          continue;
        }
        var evs = j.events || [];
        for (var k = 0; k < evs.length; k++) deliver(evs[k]);
        if (j.last) lastId = j.last;
      } catch (e) {
        clearTimeout(timer);
        setConnected(false);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 4000);
      }
    }
  }

  function sleep(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  }

  async function stream() {
    var backoff = 400;
    for (;;) {
      var ac = new AbortController();
      current = ac;
      try {
        var res = await fetch('/api/events', { headers: { Authorization: 'Bearer ' + token, 'Last-Event-ID': lastId }, cache: 'no-store', signal: ac.signal });
        if (res.status === 401) {
          post({ type: 'unpaired' });
          setConnected(false);
          await sleep(5000);
          continue;
        }
        if (!res.ok || !res.body) throw new Error('status ' + res.status);
        lastData = Date.now();
        setConnected(true);
        backoff = 400;
        var reader = res.body.getReader();
        var td = new TextDecoder();
        var buf = '';
        // The PC writes something at once; if nothing arrives, a proxy is holding the stream back.
        var gotBytes = false;
        var heldBack = setTimeout(function () {
          if (!gotBytes) {
            mode = 'poll';
            ac.abort();
          }
        }, 6000);
        for (;;) {
          var r = await reader.read();
          if (r.done) break;
          gotBytes = true;
          clearTimeout(heldBack);
          lastData = Date.now();
          buf += td.decode(r.value, { stream: true });
          var i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            var block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            handleBlock(block);
          }
        }
      } catch (e) {
        /* dropped: try again */
      }
      if (mode === 'poll') return pollLoop();
      setConnected(false);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 4000);
    }
  }

  // The PC pings every 15 seconds; a stream that has gone quiet (the phone slept) is restarted.
  function checkAlive() {
    if (current && connected && Date.now() - lastData > 35000) current.abort();
  }
  setInterval(checkAlive, 5000);
  window.__k3Resume = function () {
    if (current && Date.now() - lastData > 5000) current.abort();
  };
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) window.__k3Resume();
  });

  // ------------------------------------------------------------ the keyboard and the screen
  function fit() {
    var vv = window.visualViewport;
    var h = vv ? vv.height : window.innerHeight;
    var root = document.documentElement;
    root.style.setProperty('--app-h', h + 'px');
    root.classList.toggle('kb', h < window.innerHeight - 120);
    if (window.scrollY || (vv && vv.offsetTop)) window.scrollTo(0, 0);
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', fit);
    window.visualViewport.addEventListener('scroll', fit);
  }
  window.addEventListener('resize', fit);

  document.documentElement.classList.add('remote');
  if (nativeHandler) document.documentElement.classList.add('native');
  fit();

  window.k3 = {
    invoke: invoke,
    on: on,
    pathForFile: function () {
      return '';
    },
    platform: 'ios',
    remote: true,
    native: !!nativeHandler,
    haptic: function (kind) {
      post({ type: 'haptic', kind: kind || 'light' });
    },
    report: function (label, data, png) {
      return request('/api/report', { label: label, data: data, png: png });
    },
    post: post,
  };
  if (mode === 'poll') pollLoop();
  else stream();
  post({ type: 'ready' });
})();
