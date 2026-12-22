import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errMsg } from '../api.js';

// Microphone capture with simple voice-activity detection, transcription via
// the main process, and text-to-speech (system voices or a cloud voice).
export function useVoice({ onTranscript, onError }) {
  const [state, setState] = useState('idle'); // idle | listening | transcribing | speaking
  const [level, setLevel] = useState(0);
  const r = useRef({});
  const cbs = useRef({ onTranscript, onError });
  cbs.current = { onTranscript, onError };

  const cleanup = useCallback(() => {
    const s = r.current;
    if (s.timer) clearInterval(s.timer);
    if (s.stream) s.stream.getTracks().forEach((t) => t.stop());
    if (s.ctx) s.ctx.close().catch(() => {});
    r.current = { speechAudio: s.speechAudio };
    setLevel(0);
  }, []);

  const stopListening = useCallback(
    (deliver = true) => {
      const s = r.current;
      if (!s.rec) return;
      s.deliver = deliver;
      if (s.rec.state !== 'inactive') s.rec.stop();
    },
    [],
  );

  const startListening = useCallback(
    async ({ autoStop = true } = {}) => {
      if (r.current.rec) return;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        const ctx = new AudioContext();
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        src.connect(analyser);
        const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
        const rec = new MediaRecorder(stream, { mimeType: mime });
        const chunks = [];
        const s = { stream, ctx, rec, chunks, deliver: true, heard: false, lastVoice: 0, started: Date.now(), mime };
        r.current = { ...r.current, ...s };
        rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
        rec.onstop = async () => {
          const heard = r.current.heard;
          const deliver = r.current.deliver;
          cleanup();
          if (!deliver || !heard || !chunks.length) {
            setState('idle');
            if (deliver && !heard && cbs.current.onTranscript) cbs.current.onTranscript('', { silent: true });
            return;
          }
          setState('transcribing');
          try {
            const recorded = await new Blob(chunks, { type: mime }).arrayBuffer();
            const wav = await toWav(recorded).catch(() => null);
            const text = await api.invoke('voice:transcribe', wav || recorded, wav ? 'audio/wav' : mime);
            setState('idle');
            cbs.current.onTranscript && cbs.current.onTranscript(text || '', { silent: !text });
          } catch (e) {
            setState('idle');
            cbs.current.onError && cbs.current.onError(errMsg(e));
          }
        };
        rec.start(250);
        setState('listening');
        const data = new Float32Array(analyser.fftSize);
        s.timer = setInterval(() => {
          analyser.getFloatTimeDomainData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
          const rms = Math.sqrt(sum / data.length);
          setLevel(Math.min(1, rms * 8));
          const now = Date.now();
          const cur = r.current;
          if (rms > 0.018) {
            cur.heard = true;
            cur.lastVoice = now;
          }
          if (autoStop) {
            if (cur.heard && now - cur.lastVoice > 1400) stopListening(true);
            else if (!cur.heard && now - cur.started > 20000) stopListening(true);
          }
          if (now - cur.started > 120000) stopListening(true);
        }, 60);
        r.current.timer = s.timer;
      } catch (e) {
        cleanup();
        setState('idle');
        cbs.current.onError && cbs.current.onError(`Microphone unavailable: ${errMsg(e)}`);
      }
    },
    [cleanup, stopListening],
  );

  const cancelSpeech = useCallback(() => {
    window.speechSynthesis && window.speechSynthesis.cancel();
    const a = r.current.speechAudio;
    if (a) {
      a.pause();
      r.current.speechAudio = null;
    }
    setState((s) => (s === 'speaking' ? 'idle' : s));
  }, []);

  const speak = useCallback(async (text, voiceSettings = {}) => {
    const clean = speakable(text);
    if (!clean) return;
    setState('speaking');
    try {
      if (voiceSettings.ttsEngine === 'cloud') {
        const b64 = await api.invoke('voice:speak', clean);
        await new Promise((resolve) => {
          const a = new Audio(`data:audio/mpeg;base64,${b64}`);
          r.current.speechAudio = a;
          a.onended = resolve;
          a.onerror = resolve;
          a.play().catch(resolve);
        });
      } else {
        await new Promise((resolve) => {
          const u = new SpeechSynthesisUtterance(clean);
          const voices = window.speechSynthesis.getVoices();
          const v = voices.find((x) => x.name === voiceSettings.ttsVoice);
          if (v) u.voice = v;
          u.rate = 1.05;
          u.onend = resolve;
          u.onerror = resolve;
          window.speechSynthesis.speak(u);
        });
      }
    } catch (e) {
      cbs.current.onError && cbs.current.onError(`Speech failed: ${errMsg(e)}`);
    } finally {
      r.current.speechAudio = null;
      setState((s) => (s === 'speaking' ? 'idle' : s));
    }
  }, []);

  useEffect(() => () => cleanup(), [cleanup]);

  return { state, level, startListening, stopListening, speak, cancelSpeech };
}

// The recording as a 16 kHz mono WAV, which every speech-to-text engine reads (FunASR cannot open webm).
async function toWav(buf) {
  const RATE = 16000;
  const ctx = new OfflineAudioContext(1, 1, RATE);
  const audio = await ctx.decodeAudioData(buf.slice(0)); // also resamples
  const out = new DataView(new ArrayBuffer(44 + audio.length * 2));
  const text = (at, s) => [...s].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  out.setUint32(4, 36 + audio.length * 2, true);
  text(8, 'WAVEfmt ');
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, 1, true);
  out.setUint32(24, RATE, true);
  out.setUint32(28, RATE * 2, true);
  out.setUint16(32, 2, true);
  out.setUint16(34, 16, true);
  text(36, 'data');
  out.setUint32(40, audio.length * 2, true);
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
  for (let i = 0; i < audio.length; i++) {
    const v = channels.reduce((sum, c) => sum + c[i], 0) / channels.length;
    out.setInt16(44 + i * 2, Math.max(-1, Math.min(1, v)) * 32767, true);
  }
  return out.buffer;
}

// Strip Markdown and code so the reply reads naturally aloud.
export function speakable(text) {
  if (!text) return '';
  let t = text.replace(/```[\s\S]*?```/g, ' (code is shown in the chat) ');
  t = t.replace(/`([^`]+)`/g, '$1').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  t = t.replace(/^#{1,6}\s+/gm, '').replace(/[*_~>|]/g, '').replace(/^\s*[-+]\s+/gm, '').replace(/https?:\/\/\S+/g, 'a link');
  t = t.replace(/\n{2,}/g, '. ').replace(/\s+/g, ' ').trim();
  return t.length > 1500 ? `${t.slice(0, 1500)}… The rest is in the chat.` : t;
}
