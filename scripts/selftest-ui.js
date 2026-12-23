'use strict';
// Runs the Kuro Code window in self-test mode against the mock model server.
//   node scripts/selftest-ui.js                 -> tests the dev build (electron .)
//   node scripts/selftest-ui.js path\to\Kuro Code.exe -> tests a packaged build
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMockServer } = require('./mock-llm');

// A short "spoken" clip (modulated tone + noise) followed by silence, used as
// the fake microphone so voice mode's speech detection triggers.
function writeSpeechWav(file) {
  const rate = 48000;
  const seconds = [0.4, 1.6, 3.0];
  const total = Math.round(rate * seconds.reduce((a, b) => a + b, 0));
  const data = Buffer.alloc(total * 2);
  const start = Math.round(rate * seconds[0]);
  const end = start + Math.round(rate * seconds[1]);
  for (let i = 0; i < total; i++) {
    let v = 0;
    if (i >= start && i < end) {
      const t = i / rate;
      const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t);
      v = env * (0.35 * Math.sin(2 * Math.PI * 220 * t) + 0.2 * Math.sin(2 * Math.PI * 660 * t) + 0.08 * (Math.random() * 2 - 1));
    }
    data.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

(async () => {
  const packaged = process.argv[2];
  const exe = packaged ? path.resolve(packaged) : require('electron');
  const args = packaged ? [] : [path.join(__dirname, '..')];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'k3-ui-'));
  const project = path.join(tmp, 'demo-project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'README.md'), '# Demo project\n');
  fs.writeFileSync(path.join(project, 'notes.txt'), 'notes\n');
  fs.writeFileSync(path.join(project, 'index.js'), 'console.log("hi");\n');
  const out = process.env.K3_SELFTEST_OUT || path.join(__dirname, '..', 'selftest-output', packaged ? 'packaged' : 'dev');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const wav = path.join(tmp, 'speech.wav');
  // K3_SELFTEST_SPEECH: a WAV of someone talking, used as the microphone instead of a made-up sound.
  // Three seconds of silence follow it, because the clip repeats and hands-free mode sends at a pause.
  if (process.env.K3_SELFTEST_SPEECH) {
    const speech = fs.readFileSync(process.env.K3_SELFTEST_SPEECH);
    const data = speech.indexOf('data');
    const all = Buffer.concat([speech, Buffer.alloc(speech.readUInt32LE(28) * 3)]);
    all.writeUInt32LE(all.length - 8, 4);
    all.writeUInt32LE(all.length - data - 8, data + 4);
    fs.writeFileSync(wav, all);
  } else writeSpeechWav(wav);

  const mock = await startMockServer({});
  mock.state.delayMs = 350;
  const env = {
    ...process.env,
    K3_SELFTEST: '1',
    K3_USER_DATA: path.join(tmp, 'userdata'),
    K3_HOME: path.join(tmp, 'k3-home'),
    K3_SELFTEST_OUT: out,
    K3_SELFTEST_PROJECT: project,
    K3_MOCK_URL: mock.url,
    K3_FAKE_AUDIO: wav,
    CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
    K3_FUNASR_DIR: path.join(tmp, 'funasr'),
  };
  // A shared workspace with one person already in it, for the window to join as the second.
  const { readConfig } = require('../server/config');
  const workspace = await require('../server').startServer(readConfig({ PORT: '0', DATA_DIR: path.join(tmp, 'workspace'), ALLOW_PRIVATE_URLS: '1', CANARY: 'off' }));
  const ws = workspace.workspace;
  const sam = await ws.join({ invite: ws.createInvite().code, name: 'Sam', password: 'selftest password' });
  await ws.saveKey(sam, 'workspace', { provider: 'custom', api: 'openai', baseURL: `${mock.url}/v1`, model: 'mock-coder', apiKey: 'sk-selftest-shared-0000' });
  ws.createWorkflow(sam, { name: 'Plan and review', description: 'Writes a plan, then checks it', steps: [{ name: 'Plan', prompt: '#scenario:team Plan this: {{input}}' }, { name: 'Review', prompt: 'Review the plan.' }] });
  const { pack } = require('../electron/team-sync');
  const packed = pack({ title: "Sam's session", projectDir: '/home/sam/sams-app', messages: [{ role: 'user', content: [{ type: 'text', text: 'Written on another computer' }] }] });
  ws.db.insert('shared_sessions', { id: 'sam-1', owner: sam.id, title: "Sam's session", rev: 1, hash: packed.hash, created_at: Date.now(), updated_at: Date.now(), updated_by: sam.id });
  ws.db.insert('shared_session_data', { id: 'sam-1', data: require('zlib').gzipSync(packed.body).toString('base64') });
  env.K3_TEAM_INVITE = `http://127.0.0.1:${workspace.port}/#invite=${ws.createInvite(sam.id).code}`;
  delete env.ELECTRON_RUN_AS_NODE;
  console.log(`Running ${packaged ? exe : 'dev build'} - screenshots in ${out}`);
  const child = spawn(exe, args, { env, stdio: 'inherit' });
  const timer = setTimeout(() => {
    console.error('Self-test timed out after 7 minutes');
    child.kill();
  }, 420000);
  const code = await new Promise((r) => child.on('exit', r));
  clearTimeout(timer);
  let res = null;
  try {
    res = JSON.parse(fs.readFileSync(path.join(out, 'results.json'), 'utf8'));
  } catch {
    console.error('No results.json was written.');
  }
  if (res) {
    console.log(`\n${res.passed} passed, ${res.failed} failed`);
    for (const r of res.results.filter((x) => !x.ok)) console.log(`  FAIL ${r.name}: ${r.detail}`);
  }
  await workspace.stop();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  process.exit(code || (res && res.failed ? 1 : 0));
})();
