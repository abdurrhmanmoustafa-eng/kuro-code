'use strict';
// Voice: speech-to-text through any OpenAI-compatible transcription endpoint
// (OpenAI, Groq, a local whisper server...) and optional cloud text-to-speech.
// The renderer can also use the operating system's built-in voices for TTS.

async function transcribe({ baseURL, apiKey, model, audio, mimeType, language }) {
  if (!baseURL) throw new Error('No transcription provider is configured. Pick one in Settings → Voice.');
  const ext = /mp4|m4a/.test(mimeType) ? 'm4a' : /ogg/.test(mimeType) ? 'ogg' : /wav/.test(mimeType) ? 'wav' : 'webm';
  const form = new FormData();
  form.append('file', new Blob([audio], { type: mimeType || 'audio/webm' }), `speech.${ext}`);
  form.append('model', model);
  if (language) form.append('language', language);
  const res = await fetch(`${baseURL.replace(/\/$/, '')}/audio/transcriptions`, {
    method: 'POST',
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    body: form,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Transcription failed (${res.status}): ${text.slice(0, 300)}`);
  try {
    return (JSON.parse(text).text || '').trim();
  } catch {
    return text.trim();
  }
}

async function speak({ baseURL, apiKey, model, voice, text }) {
  const res = await fetch(`${baseURL.replace(/\/$/, '')}/audio/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify({ model, voice: voice || 'alloy', input: text.slice(0, 4000), response_format: 'mp3' }),
  });
  if (!res.ok) throw new Error(`Speech synthesis failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  return Buffer.from(await res.arrayBuffer()).toString('base64');
}

module.exports = { transcribe, speak };
