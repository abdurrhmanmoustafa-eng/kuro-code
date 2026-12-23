// Kuro Code iPhone self-check. Runs inside the iPhone app's web view, only in the self-check build
// and only while scripts/phone-test.js is running on the PC. It uses the interface the way a person
// would, and sends what it finds (and pictures of the screen, taken by the app) back to the PC.
(function () {
  'use strict';
  try {
    if (sessionStorage.getItem('k3-selfcheck-done')) return;
  } catch (e) {
    /* no storage */
  }
  if (window.__k3SelfcheckStarted) return;
  window.__k3SelfcheckStarted = true;

  var k3 = window.k3;
  var results = [];
  var errors = [];
  window.addEventListener('error', function (e) {
    errors.push(String(e.message || e));
  });
  window.addEventListener('unhandledrejection', function (e) {
    errors.push('unhandled: ' + String((e.reason && e.reason.message) || e.reason));
  });

  function sleep(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  }
  async function waitFor(fn, ms, label) {
    var t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try {
        var v = fn();
        if (v) return v;
      } catch (e) {
        /* not ready */
      }
      await sleep(150);
    }
    throw new Error('Timed out after ' + ms + 'ms waiting for ' + label);
  }
  function find(sel, text) {
    var els = Array.prototype.slice.call(document.querySelectorAll(sel));
    return text ? els.filter(function (e) {
      return e.textContent.indexOf(text) >= 0;
    })[0] : els[0];
  }
  function tap(sel, text) {
    var el = find(sel, text);
    if (!el) throw new Error('Nothing to tap for ' + sel + (text ? ' "' + text + '"' : ''));
    el.click();
  }
  var snapWaiters = {};
  window.__k3SnapDone = function (label) {
    var w = snapWaiters[label];
    if (w) {
      delete snapWaiters[label];
      w();
    }
  };
  function snap(label) {
    return new Promise(function (resolve) {
      snapWaiters[label] = resolve;
      k3.post({ type: 'snapshot', label: label });
      setTimeout(resolve, 10000);
    }).then(function () {
      return sleep(200);
    });
  }
  function check(name, ok, detail) {
    results.push({ name: name, ok: !!ok, detail: String(detail || '').slice(0, 500) });
    k3.report('progress', { results: results, errors: errors }).catch(function () {});
  }
  function view() {
    return window.__k3 && window.__k3.views.get(window.__k3.active());
  }
  function idle() {
    var v = view();
    return !!v && !v.running && v.items.length > 1;
  }
  async function send(text) {
    var ta = document.querySelector('.composer textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, text);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(200);
    tap('.send-btn:not(.stop)');
  }
  async function newSession() {
    tap('.topbar .icon-btn[title^="Show sidebar"]');
    await waitFor(function () {
      return document.querySelector('.sidebar:not(.collapsed) .btn-new');
    }, 4000, 'the sessions drawer');
    tap('.sidebar .btn-new');
    await waitFor(function () {
      return document.querySelector('.welcome');
    }, 4000, 'a new session');
  }
  async function step(name, fn) {
    try {
      await fn();
    } catch (e) {
      check(name, false, e.message);
      await snap('fail-' + name.replace(/\W+/g, '-'));
    }
  }

  async function run() {
    await waitFor(function () {
      return document.querySelector('.app .composer textarea');
    }, 30000, 'the interface');
    await sleep(1500);
    k3.post({ type: 'native', label: 'native' });

    await step('loads', async function () {
      var cs = getComputedStyle(document.querySelector('.app'));
      var root = document.documentElement;
      var st = {
        width: innerWidth,
        height: innerHeight,
        appHeight: cs.height,
        safeTop: cs.paddingTop,
        mobile: !!document.querySelector('.app.mobile'),
        remote: root.classList.contains('remote'),
        native: root.classList.contains('native'),
        offline: root.classList.contains('offline'),
        ua: navigator.userAgent,
      };
      check('the interface loads in the iPhone app, connected, in the phone layout', st.mobile && st.remote && st.native && !st.offline, JSON.stringify(st));
      await snap('d01-home');
    });

    await step('drawer', async function () {
      tap('.topbar .icon-btn[title^="Show sidebar"]');
      await waitFor(function () {
        return document.querySelector('.sidebar:not(.collapsed)');
      }, 4000, 'the sessions drawer');
      await sleep(400);
      var n = document.querySelectorAll('.session-item').length;
      await snap('d02-sessions');
      check('the sessions drawer opens', true, n + ' sessions');
      tap('.scrim');
      await sleep(300);
    });

    await step('folder', async function () {
      tap('.crumb-project');
      await waitFor(function () {
        return find('.sheet .fp-item', 'demo-project');
      }, 8000, 'the folder list from the PC');
      await sleep(300);
      await snap('d03-folder-picker');
      tap('.sheet .fp-item', 'demo-project');
      await waitFor(function () {
        return document.querySelector('.crumb-project').textContent.indexOf('demo-project') >= 0;
      }, 5000, 'the chosen folder');
      check("picking a project folder on the PC from the phone works", true);
    });

    await step('run', async function () {
      await send('#scenario:basic make a file from my iPhone');
      await waitFor(function () {
        return view() && view().running;
      }, 8000, 'the run to start');
      await sleep(900);
      await snap('d04-running');
      await waitFor(idle, 40000, 'the run to finish');
      await sleep(500);
      var text = document.querySelector('.chat').innerText;
      await snap('d05-done');
      check('a new session started on the phone runs on the PC and streams back', /k3-ok/.test(text), text.slice(-200));
    });

    await step('approval', async function () {
      await newSession();
      tap('.pill-btn[title="Permissions"]');
      await sleep(250);
      tap('.pop-item', 'Ask before changes');
      await sleep(250);
      await send('#scenario:approve write a marker file');
      await waitFor(function () {
        return document.querySelector('.approval:not(.resolved)');
      }, 15000, 'the approval card');
      await sleep(400);
      await snap('d06-approval');
      tap('.approval .btn.primary', 'Allow');
      await waitFor(idle, 20000, 'the run to finish');
      var text = document.querySelector('.chat').innerText;
      check('approving a step from the phone lets it run', /DENIAL-MISSING/.test(text), text.slice(-160));
      tap('.pill-btn[title="Permissions"]');
      await sleep(250);
      tap('.pop-item', 'Full auto');
    });

    await step('panel', async function () {
      tap('.topbar .icon-btn[title^="Show workspace panel"]');
      await waitFor(function () {
        return document.querySelector('.panel');
      }, 4000, 'the workspace panel');
      await sleep(500);
      var t = document.querySelector('.panel').innerText;
      await snap('d07-panel');
      check('the workspace panel opens over the chat', /Environment/.test(t), t.slice(0, 160));
      tap('.panel-top .icon-btn');
      await sleep(300);
    });

    await step('settings', async function () {
      tap('.topbar .icon-btn[title^="Settings"]');
      await waitFor(function () {
        return document.querySelector('.modal');
      }, 4000, 'settings');
      await sleep(400);
      var tabs = Array.prototype.map.call(document.querySelectorAll('.modal-nav button'), function (b) {
        return b.textContent.trim();
      });
      await snap('d08-settings');
      check('settings open full screen, without the PC-only Phone tab', tabs.indexOf('Phone') < 0 && tabs.length > 4, tabs.join(', '));
      tap('.modal-close');
      await sleep(300);
    });

    await step('file', async function () {
      var p = await k3.invoke('remote:listDir', 'drives');
      check("the PC's drives and folders can be browsed", p && p.dirs && p.dirs.length > 0, JSON.stringify(p && p.dirs && p.dirs.slice(0, 4)));
    });

    check('no script errors on the phone', errors.length === 0, errors.join(' | '));
    await snap('d09-final');
    var failed = results.filter(function (r) {
      return !r.ok;
    }).length;
    try {
      sessionStorage.setItem('k3-selfcheck-done', '1');
    } catch (e) {
      /* no storage */
    }
    await k3.report('summary', { passed: results.length - failed, failed: failed, results: results, errors: errors });
  }

  run().catch(function (e) {
    k3.report('summary', { crash: String(e && e.message), results: results, errors: errors });
  });
})();
