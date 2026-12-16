'use strict';
// Renders the K3 Labs app icon to resources/icon.png (1024px): a white ensō on a near-black tile.
// Run with: npx electron scripts/make-icon.js [--preview out.png]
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
