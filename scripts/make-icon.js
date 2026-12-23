'use strict';
// Renders the Kuro Code app icon to resources/icon.png (1024px): a white ensō on a near-black tile.
// Run with: npx electron scripts/make-icon.js [--preview out.png]
//   --ios: also the iPhone app icon, ios/Icon.png (full-bleed: iOS rounds the corners itself)
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

// Same geometry as ensoPath() in src/components/Logo.jsx.
function ensoPath({ cx = 50, cy = 50, R = 36, r = 24.5, dx = 5, dy = -5 } = {}) {
  const ix = cx + dx;
  const iy = cy + dy;
  const circle = (x, y, rr, sweep) => `M${x - rr} ${y}a${rr} ${rr} 0 1 ${sweep} ${2 * rr} 0a${rr} ${rr} 0 1 ${sweep} ${-2 * rr} 0Z`;
  return circle(cx, cy, R, 0) + circle(ix, iy, r, 1);
}

const SIZE = 1024;
const tile = (s) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 100 100">` +
  `<rect x="4" y="4" width="92" height="92" rx="22" fill="#0d0d0e"/>` +
  `<rect x="4.5" y="4.5" width="91" height="91" rx="21.5" fill="none" stroke="#2a2a2d" stroke-width="1"/>` +
  `<g transform="translate(50 50) scale(0.6) translate(-50 -50)"><path d="${ensoPath()}" fill="#f4f4f5" fill-rule="evenodd"/></g>` +
  `</svg>`;

// iPhone icons are square and opaque; iOS cuts the rounded corners. The mark sits a little larger
// than on the desktop tile, which already has its own margin.
const iosTile = (s) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 100 100">` +
  `<rect width="100" height="100" fill="#0d0d0e"/>` +
  `<g transform="translate(50 50) scale(0.68) translate(-50 -50)"><path d="${ensoPath()}" fill="#f4f4f5" fill-rule="evenodd"/></g>` +
  `</svg>`;

// A PNG without an alpha channel (colour type 2), as iOS wants for app icons.
function rgbPng(rgba, w, h) {
  const zlib = require('zlib');
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = rgba[i];
      raw[o + 1] = rgba[i + 1];
      raw[o + 2] = rgba[i + 2];
    }
  }
  const crcTable = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

async function renderRgba(win, svg, s) {
  const b64 = await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = ${s}; c.height = ${s};
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0, ${s}, ${s});
      const d = g.getImageData(0, 0, ${s}, ${s}).data;
      let bin = '';
      for (let i = 0; i < d.length; i += 0x8000) bin += String.fromCharCode.apply(null, d.subarray(i, i + 0x8000));
      resolve(btoa(bin));
    };
    img.onerror = () => reject(new Error('svg failed to load'));
    img.src = 'data:image/svg+xml;base64,' + ${JSON.stringify('')}.concat(${JSON.stringify('__SVG__')});
  })`.replace('__SVG__', Buffer.from(svg).toString('base64')));
  return Buffer.from(b64, 'base64');
}

async function render(win, svg, w, h) {
  return win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = ${w}; c.height = ${h};
      const g = c.getContext('2d');
      ${w !== h ? "g.fillStyle = '#18181b'; g.fillRect(0, 0, c.width, c.height);" : ''}
      g.drawImage(img, 0, 0, ${w}, ${h});
      resolve(c.toDataURL('image/png').split(',')[1]);
    };
    img.onerror = () => reject(new Error('svg failed to load'));
    img.src = 'data:image/svg+xml;base64,' + ${JSON.stringify(Buffer.from(svg).toString('base64'))};
  })`);
}

// ICO container holding PNG images (supported since Windows Vista).
function buildIco(sizes, pngs) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  const dir = Buffer.alloc(16 * sizes.length);
  let offset = 6 + dir.length;
  sizes.forEach((s, i) => {
    const o = i * 16;
    dir.writeUInt8(s >= 256 ? 0 : s, o);
    dir.writeUInt8(s >= 256 ? 0 : s, o + 1);
    dir.writeUInt8(0, o + 2);
    dir.writeUInt8(0, o + 3);
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(pngs[i].length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += pngs[i].length;
  });
  return Buffer.concat([head, dir, ...pngs]);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 200, height: 200, show: false });
  await win.loadURL('data:text/html,<html><body></body></html>');
  const previewAt = process.argv.indexOf('--preview');
  if (previewAt > 0) {
    // A strip of sizes, to judge how the mark reads small (taskbar) and large (installer).
    const sizes = [16, 24, 32, 48, 96, 256];
    const W = sizes.reduce((a, s) => a + s + 24, 24);
    const parts = [];
    let x = 24;
    for (const s of sizes) {
      parts.push(`<image x="${x}" y="${(300 - s) / 2}" width="${s}" height="${s}" href="data:image/svg+xml;base64,${Buffer.from(tile(s)).toString('base64')}"/>`);
      x += s + 24;
    }
    const strip = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="300">${parts.join('')}</svg>`;
    const b64 = await render(win, strip, W, 300);
    fs.writeFileSync(process.argv[previewAt + 1], Buffer.from(b64, 'base64'));
    console.log(`wrote ${process.argv[previewAt + 1]}`);
  } else if (process.argv.includes('--ios')) {
    const rgba = await renderRgba(win, iosTile(SIZE), SIZE);
    const out = path.join(__dirname, '..', 'ios', 'Icon.png');
    fs.writeFileSync(out, rgbPng(rgba, SIZE, SIZE));
    console.log(`wrote ${out}`);
  } else {
    const b64 = await render(win, tile(SIZE), SIZE, SIZE);
    const out = path.join(__dirname, '..', 'resources', 'icon.png');
    fs.writeFileSync(out, Buffer.from(b64, 'base64'));
    console.log(`wrote ${out}`);
    // A real multi-size .ico, each size drawn crisply, so Windows never falls back to a blurry
    // or default icon in the taskbar, Start menu, title bar and installer.
    const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
    const pngs = [];
    for (const s of sizes) pngs.push(Buffer.from(await render(win, tile(s), s, s), 'base64'));
    const ico = path.join(__dirname, '..', 'resources', 'icon.ico');
    fs.writeFileSync(ico, buildIco(sizes, pngs));
    console.log(`wrote ${ico}`);
  }
  app.quit();
});
