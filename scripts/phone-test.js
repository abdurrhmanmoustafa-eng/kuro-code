'use strict';
// Runs a test copy of Kuro Code for the iPhone self-check: its own settings and sessions, the mock
// model server, a demo project, and phone access on. It writes a pairing link for the self-check
// build of the iPhone app (ios/), then waits for that app to report back.
//   node scripts/phone-test.js [--pairing-out file] [--port 47831] [--exe "path\to\Kuro Code.exe"] [--minutes 40]
// Reports and phone screenshots land in selftest-output/phone/.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMockServer } = require('./mock-llm');

const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : dflt;
};

(async () => {
  const port = Number(arg('--port', 47831));
  const packaged = arg('--exe');
  const minutes = Number(arg('--minutes', 40));
  const pairingOut = arg('--pairing-out');
  const exe = packaged ? path.resolve(packaged) : require('electron');
  const args = packaged ? [] : [path.join(__dirname, '..')];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'k3-phone-'));
  const project = path.join(tmp, 'demo-project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'README.md'), '# Demo project\n\nA small project for the Kuro Code phone test.\n');
  fs.writeFileSync(path.join(project, 'index.js'), 'console.log("hi");\n');
  const userData = path.join(tmp, 'userdata');
  fs.mkdirSync(userData, { recursive: true });
  const out = path.join(__dirname, '..', 'selftest-output', 'phone');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });

  const mock = await startMockServer({});
  mock.state.delayMs = 450;
  fs.writeFileSync(
    path.join(userData, 'settings.json'),
    JSON.stringify(
      {
        provider: 'custom',
        model: 'mock-coder',
        effort: 'high',
        permissionMode: 'auto',
        onboarded: true,
        claudeCompat: false,
        providers: { custom: { baseURL: `${mock.url}/v1`, api: 'openai', customModels: ['mock-coder'] } },
        lastProject: project,
        recentProjects: [project],
        remote: { enabled: true, port },
      },
      null,
      2,
    ),
  );

  const env = { ...process.env, K3_USER_DATA: userData, K3_HOME: path.join(tmp, 'k3-home'), K3_PHONE_TEST: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.K3_SELFTEST;
  console.log(`Test copy of Kuro Code (${packaged ? exe : 'dev build'}), phone access on port ${port}`);
  const child = spawn(exe, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.on('exit', (code, signal) => console.log(`  app | exited at ${new Date().toLocaleTimeString()} with code ${code}${signal ? ` (${signal})` : ''}`));
  child.stdout.on('data', (d) => process.stdout.write(String(d).replace(/^(?=.)/gm, '  app | ')));
  child.stderr.on('data', (d) => {
    const s = String(d);
    if (!/DevTools|GPU|gpu_|Autofill/.test(s)) process.stderr.write(s.replace(/^(?=.)/gm, '  app | '));
  });

  const phoneDir = path.join(userData, 'phone');
  const pairingFile = path.join(phoneDir, 'test-pairing.json');
  const t0 = Date.now();
  while (!fs.existsSync(pairingFile)) {
    if (Date.now() - t0 > 60000) {
      console.error('The test copy did not start phone access within a minute.');
      child.kill();
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  const pairing = JSON.parse(fs.readFileSync(pairingFile, 'utf8'));
  console.log(`Pairing link: ${pairing.link}`);
  console.log(`Addresses: ${pairing.hosts.join(', ')}`);
  if (pairingOut) {
    fs.writeFileSync(pairingOut, JSON.stringify({ link: pairing.link, selfcheck: true }, null, 2));
    console.log(`Wrote the self-check build's pairing to ${pairingOut}`);
  }

  // Follow the phone's reports as they arrive.
  const reports = path.join(phoneDir, 'reports');
  const seen = new Map();
  let done = false;
  const deadline = Date.now() + minutes * 60000;
  while (!done && Date.now() < deadline && child.exitCode === null) {
    if (fs.existsSync(reports)) {
      for (const f of fs.readdirSync(reports)) {
        const full = path.join(reports, f);
        const m = fs.statSync(full).mtimeMs;
        if (seen.get(f) === m) continue;
        seen.set(f, m);
        fs.copyFileSync(full, path.join(out, f));
        if (f === 'progress.json') {
          const p = JSON.parse(fs.readFileSync(full, 'utf8'));
          const last = p.results[p.results.length - 1];
          if (last) console.log(`  phone | ${last.ok ? 'PASS' : 'FAIL'} ${last.name}${last.ok ? '' : ` - ${last.detail}`}`);
        } else if (f.endsWith('.json') && f !== 'summary.json') {
          console.log(`  phone | ${f}: ${fs.readFileSync(full, 'utf8').replace(/\s+/g, ' ').slice(0, 300)}`);
        } else if (f.endsWith('.png')) {
          console.log(`  phone | screenshot ${f}`);
        }
        if (f === 'summary.json') done = true;
      }
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  let code = 1;
  const summary = path.join(out, 'summary.json');
  if (fs.existsSync(summary)) {
    const s = JSON.parse(fs.readFileSync(summary, 'utf8'));
    console.log(`\niPhone self-check: ${s.passed}/${(s.passed || 0) + (s.failed || 0)} passed${s.crash ? `, crashed: ${s.crash}` : ''}`);
    for (const r of s.results || []) if (!r.ok) console.log(`  FAIL ${r.name}: ${r.detail}`);
    code = s.failed || s.crash ? 1 : 0;
    // a moment for the last notification report from the app
    await new Promise((r) => setTimeout(r, 3000));
    if (fs.existsSync(reports)) for (const f of fs.readdirSync(reports)) fs.copyFileSync(path.join(reports, f), path.join(out, f));
  } else {
    console.log(child.exitCode === null ? `\nNo summary from the phone within ${minutes} minutes.` : '\nThe test copy of Kuro Code closed.');
  }
  child.kill();
  await mock.close?.();
  process.exit(code);
})();
