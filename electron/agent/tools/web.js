'use strict';
const TurndownService = require('turndown');
const { truncateMiddle } = require('./util');

const WebFetch = {
  name: 'WebFetch',
  readOnly: true,
  concurrent: true,
  description:
    'Fetch a URL (http/https) and return its content. HTML pages are converted to Markdown. Use it to read documentation, issues, or API references. Content is truncated to about 60k characters.',
  input_schema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Fully qualified URL' },
      prompt: { type: 'string', description: 'What you are looking for on the page' },
    },
    required: ['url'],
  },
  summarize: (i) => i.url,
  async run(input, ctx) {
    let url;
    try {
      url = new URL(input.url);
    } catch {
      return { isError: true, content: 'Invalid URL' };
    }
    if (!/^https?:$/.test(url.protocol)) return { isError: true, content: 'Only http and https URLs are supported' };
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 30000);
    const onAbort = () => ac.abort();
    if (ctx.signal) ctx.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetch(url, { signal: ac.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Kuro Code AI coding agent)', Accept: 'text/html,application/json,text/plain,*/*' } });
      const type = res.headers.get('content-type') || '';
      let body = await res.text();
      if (/html/i.test(type)) {
        body = body.replace(/<(script|style|noscript|svg|iframe)[\s\S]*?<\/\1>/gi, '');
        const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
        body = td.turndown(body);
      }
      const head = `URL: ${res.url}\nStatus: ${res.status}\nContent-Type: ${type}\n${input.prompt ? `Looking for: ${input.prompt}\n` : ''}\n`;
      return { isError: !res.ok, content: head + truncateMiddle(body, 60000) };
    } catch (e) {
      return { isError: true, content: `Fetch failed: ${e.message}` };
    } finally {
      clearTimeout(timer);
      if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
    }
  },
};

module.exports = { WebFetch };
