'use strict';
// Small network helpers: errors with a status, limits on guessing, and which addresses are allowed.
const dns = require('dns').promises;
const net = require('net');

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Counts attempts per key inside a time window.
class Limiter {
  constructor(max, windowMs) {
    Object.assign(this, { max, windowMs, hits: new Map() });
  }
  check(...keys) {
    const now = Date.now();
    for (const k of keys) {
      const h = this.hits.get(k);
      if (h && h.until > now && h.n >= this.max) throw new ApiError(429, `Too many attempts. Try again in ${Math.ceil((h.until - now) / 60000)} min.`);
    }
  }
  count(...keys) {
    const now = Date.now();
    if (this.hits.size > 5000) for (const [k, h] of this.hits) if (h.until <= now) this.hits.delete(k);
    for (const k of keys) {
      const h = this.hits.get(k);
      if (h && h.until > now) h.n++;
      else this.hits.set(k, { n: 1, until: now + this.windowMs });
    }
  }
  // Takes back an attempt that turned out not to be a guess.
  release(...keys) {
    for (const k of keys) if (this.hits.has(k)) this.hits.get(k).n--;
  }
  clear(...keys) {
    for (const k of keys) this.hits.delete(k);
  }
}

const PRIVATE = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) PRIVATE.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) PRIVATE.addSubnet(ip, bits, 'ipv6');
const isPrivate = (ip) => {
  if (net.isIPv4(ip)) return PRIVATE.check(ip, 'ipv4');
  if (/^::ffff:/i.test(ip)) return true; // an IPv4 address written as IPv6: no real provider needs it
  return PRIVATE.check(ip, 'ipv6');
};

// A saved provider address is called from the server, so it must not point at the server's own
// network (cloud metadata, other services) unless the host allows it for a local model.
async function checkProviderUrl(value, { allowPrivateUrls }) {
  let u;
  try {
    u = new URL(String(value || ''));
  } catch {
    throw new ApiError(400, 'Enter the full address of the provider, such as https://api.example.com/v1');
  }
  if (u.username || u.password) throw new ApiError(400, 'Put the key in the API key box, not in the address.');
  const clean = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
  if (allowPrivateUrls && /^https?:$/.test(u.protocol)) return clean;
  if (u.protocol !== 'https:') throw new ApiError(400, 'The provider address must start with https://');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let ips;
  try {
    ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  } catch {
    throw new ApiError(400, `Could not find ${host}. Check the address.`);
  }
  if (ips.some(isPrivate)) throw new ApiError(400, 'That address is on a private network. To allow it, the host can set ALLOW_PRIVATE_URLS=1.');
  return clean;
}

const isLoopback = (ip) => /^(::1$|127\.|::ffff:127\.)/.test(ip || '');

module.exports = { ApiError, Limiter, checkProviderUrl, isPrivate, isLoopback };
