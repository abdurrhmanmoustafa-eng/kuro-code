'use strict';
// Speech to text on this computer with FunASR (https://github.com/modelscope/FunASR, MIT licence).
// Installs FunASR's own native program and its SenseVoiceSmall model (Apache-2.0): no Python, no
// account and no key, and recordings never leave the PC. Every download is pinned to one exact file
// and checked against its SHA-256 before it is used.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');

const RELEASE = 'v1.4.30';
const GITHUB = `https://github.com/modelscope/FunASR/releases/download/${RELEASE}`;
const HF = 'https://huggingface.co/FunAudioLLM';
const FILES = {
  // Two builds of the same program: the first needs a CPU with AVX2 (nearly all since 2015).
  fast: { file: 'fast.zip', url: `${GITHUB}/funasr-llamacpp-windows-x64-avx2.zip`, size: 5204372, sha256: '062cda8fefadd31c3e811227116daccf448a8520f4b0bb168d225c896e65ebbd' },
  basic: { file: 'basic.zip', url: `${GITHUB}/funasr-llamacpp-windows-x64.zip`, size: 4967457, sha256: 'f6a73a548413ba9fbaf2145263ea66ec53cbdad1fb11790dbeeee493e339492e' },
  model: { file: 'sensevoice-small-q8.gguf', url: `${HF}/SenseVoiceSmall-GGUF/resolve/91d50fabe39c61f16d1cae3f2cba5b8a81271296/sensevoice-small-q8.gguf`, size: 254208320, sha256: '4ae45c94422de949b387e2e0fb10d7e14e4c42c69db30c3444ecc7d4b844b7c5' },
  vad: { file: 'fsmn-vad.gguf', url: `${HF}/fsmn-vad-GGUF/resolve/2b532e9af5b78c4e8c9e77dcc361ef00fc3cba3f/fsmn-vad.gguf`, size: 1720512, sha256: '1270f2559c495f4e7b6e739541151027d360761a3fda43fc147034f5719f5479' },
};
const PROGRAM = 'llama-funasr-sensevoice.exe';

// One second of 16 kHz mono silence, to check that the program starts on this CPU.
function silence() {
  const data = Buffer.alloc(32000);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

class FunASR extends EventEmitter {
  constructor({ dir, files = FILES, platform = `${process.platform}-${process.arch}` }) {
    super();
    Object.assign(this, { dir, files, supported: platform === 'win32-x64', job: null, error: null });
    this.marker = path.join(dir, 'installed.json');
  }

  // What is installed, or null. The marker is written last, so a half-finished install does not count.
  installed() {
    try {
      const m = JSON.parse(fs.readFileSync(this.marker, 'utf8'));
      return m.release === RELEASE && [m.program, this.files.model.file, this.files.vad.file].every((f) => fs.existsSync(path.join(this.dir, f))) ? m : null;
    } catch {
      return null;
    }
  }

  status() {
    const { fast, model, vad } = this.files;
    return {
      supported: this.supported,
      installed: !!this.installed(),
      installing: this.job ? { received: this.job.received, total: this.job.total, step: this.job.step } : null,
      error: this.error,
      release: RELEASE,
      size: fast.size + model.size + vad.size,
    };
  }

  changed() {
    this.emit('change', this.status());
  }

  // ---------------------------------------------------------------- install
  install() {
    if (!this.supported) return Promise.reject(new Error('FunASR in Kuro Code needs 64-bit Windows. Pick another speech-to-text provider in Settings → Voice.'));
    if (this.job) return this.job.done;
    if (this.installed()) return Promise.resolve(this.status());
    const { fast, model, vad } = this.files;
    this.error = null;
    this.job = { received: 0, total: fast.size + model.size + vad.size, step: 'download', stop: new AbortController() };
    this.job.done = this.runInstall()
      .catch((e) => {
        this.error = this.job.stop.signal.aborted ? null : e.message;
      })
      .then(() => {
        this.job = null;
        this.changed();
        return this.status();
      });
    this.changed();
    return this.job.done;
  }

  cancel() {
    if (this.job) this.job.stop.abort();
  }

  async runInstall() {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.rmSync(this.marker, { force: true });
    await this.download(this.files.vad);
    await this.download(this.files.fast);
    await this.download(this.files.model);
    this.job.step = 'check';
    this.changed();
    let program = await this.unpack('fast');
    if (!(await this.starts(program))) {
      await this.download(this.files.basic);
      program = await this.unpack('basic');
      if (!(await this.starts(program))) throw new Error('FunASR was downloaded but does not start on this PC. Pick another speech-to-text provider in Settings → Voice.');
    }
    fs.writeFileSync(this.marker, JSON.stringify({ release: RELEASE, program, at: new Date().toISOString() }));
  }

  // Downloads to a .part file and renames it once its checksum matches.
  async download(f) {
    const to = path.join(this.dir, f.file);
    if (fs.existsSync(to)) {
      if ((await hashFile(to)) === f.sha256) {
        this.job.received += f.size;
        return;
      }
      fs.rmSync(to);
    }
    const part = `${to}.part`;
    const signal = this.job.stop.signal;
    let r;
    try {
      r = await fetch(f.url, { signal });
    } catch (e) {
      throw signal.aborted ? e : new Error('The download could not start. Check your internet connection and try again.');
    }
    if (!r.ok || !r.body) throw new Error(`The download failed (${r.status} from ${new URL(f.url).host}). Try again in a few minutes.`);
    const hash = crypto.createHash('sha256');
    const out = await fs.promises.open(part, 'w');
    const before = this.job.received;
    let got = 0;
    let told = 0;
    try {
      for await (const chunk of r.body) {
        got += chunk.length;
        if (got > f.size) break;
        hash.update(chunk);
        await out.write(chunk);
        this.job.received = before + got;
        if (Date.now() - told > 250) {
          told = Date.now();
          this.changed();
        }
      }
    } catch (e) {
      throw signal.aborted ? e : new Error('The download was cut off. Try again.');
    } finally {
      await out.close();
      if (got !== f.size) fs.rmSync(part, { force: true });
    }
    if (got !== f.size || hash.digest('hex') !== f.sha256) {
      fs.rmSync(part, { force: true });
      throw new Error(`${f.file} did not match its published checksum, so it was deleted. Try again.`);
    }
    fs.renameSync(part, to);
  }

  // Takes the one program Kuro Code uses out of the zip, with the tar that comes with Windows.
  async unpack(kind) {
    const to = path.join(this.dir, kind);
    fs.mkdirSync(to, { recursive: true });
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    await new Promise((resolve, reject) => execFile(tar, ['-xf', path.join(this.dir, this.files[kind].file), '-C', to, PROGRAM], { windowsHide: true }, (e) => (e ? reject(new Error('FunASR could not be unpacked. Try again.')) : resolve())));
    return path.join(kind, PROGRAM);
  }

  async starts(program) {
    return this.run(program, silence()).then(
      () => true,
      () => false,
    );
  }

  remove() {
    this.cancel();
    fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 3 });
    this.error = null;
    this.changed();
    return this.status();
  }

  // ---------------------------------------------------------------- transcribe
  // audio: a WAV, MP3 or FLAC file's bytes.
  async transcribe(audio) {
    const m = this.installed();
    if (!m) throw new Error('Voice typing is not set up yet. Click the microphone to install FunASR.');
    return this.run(m.program, audio);
  }

  async run(program, audio) {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'k3-voice-'));
    try {
      const wav = path.join(tmp, 'speech.wav');
      await fs.promises.writeFile(wav, audio);
      return await new Promise((resolve, reject) => {
        const p = spawn(path.join(this.dir, program), ['-m', path.join(this.dir, this.files.model.file), '--vad', path.join(this.dir, this.files.vad.file), '-a', wav], { windowsHide: true, timeout: 120000 });
        const out = [];
        let err = '';
        p.stdout.on('data', (d) => out.push(d));
        p.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
        p.on('error', reject);
        p.on('close', (code) => {
          const text = Buffer.concat(out).toString('utf8').replace(/\s+/g, ' ').trim();
          // A recording with no speech in it ends in an error from the voice detector, not in text.
          if (code === 0 || /\b0 (vad )?segments/i.test(err)) resolve(text);
          else reject(new Error(`FunASR could not read that recording (code ${code}).`));
        });
      });
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); // recordings are not kept
    }
  }
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

module.exports = { FunASR, FILES, RELEASE, silence };
