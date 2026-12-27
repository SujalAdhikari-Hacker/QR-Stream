// Regression goldens for vendor/qrcode.js QR matrices (hashes of final module grids).
// Run `node tests/qr_golden.js --dump` to print hashes; default mode checks against GOLDEN.
const crypto = require('crypto');
const qrcode = require('../vendor/qrcode.js');

function hashQr(data, opts) {
  opts = opts || {};
  const qr = qrcode(opts.type || 0, opts.ecc || 'L');
  qr.addData(data, opts.mode || 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  const bits = new Uint8Array(n * n);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) bits[r * n + c] = qr.isDark(r, c) ? 1 : 0;
  return { n, sha: crypto.createHash('sha256').update(bits).digest('hex').slice(0, 16) };
}

function cases() {
  const out = [];
  const rnd = (seed, len) => {
    let s = seed >>> 0, str = '';
    const al = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    for (let i = 0; i < len; i++) { s = (s * 1664525 + 1013904223) >>> 0; str += al[(s >>> 24) % al.length]; }
    return str;
  };
  const caps = { L: 2953, M: 2331, Q: 1663, H: 1273 };
  const lens = [1, 5, 17, 40, 80, 150, 300, 650, 1200, 1650, 2300, 2900];
  const eccs = ['L', 'M', 'Q', 'H'];
  for (const ecc of eccs) for (const len of lens) if (len <= caps[ecc]) out.push({ name: `byte-${ecc}-${len}`, data: rnd(len * 7 + ecc.charCodeAt(0), len), opts: { ecc } });
  // Auto version across every version boundary-ish and explicit types
  for (const t of [1, 2, 3, 7, 10, 15, 20, 33, 40]) out.push({ name: `v${t}`, data: rnd(t * 13 + 1, 8), opts: { type: t, ecc: 'L' } });
  // numeric / alphanumeric / mixed data segments / kanji-ish
  out.push({ name: 'num', data: '0123456789012345678901234567890123456789012345678901234567890123456789', opts: { mode: 'Numeric', ecc: 'M' } });
  out.push({ name: 'alnum', data: 'HELLO WORLD 1234567890 $%*+-./: ABCDEF', opts: { mode: 'Alphanumeric', ecc: 'Q' } });
  // multi-segment
  out.push({ name: 'multi', multi: [['ABC123', 'Alphanumeric'], ['hello world payload 42', 'Byte'], ['9876543210', 'Numeric']], opts: { ecc: 'M' } });
  return out;
}

function runOne(c) {
  if (c.multi) {
    const qr = qrcode(c.opts.type || 0, c.opts.ecc || 'L');
    for (const [d, m] of c.multi) qr.addData(d, m);
    qr.make();
    const n = qr.getModuleCount();
    const bits = new Uint8Array(n * n);
    for (let r = 0; r < n; r++) for (let col = 0; col < n; col++) bits[r * n + col] = qr.isDark(r, col) ? 1 : 0;
    return { n, sha: crypto.createHash('sha256').update(bits).digest('hex').slice(0, 16) };
  }
  return hashQr(c.data, c.opts);
}

if (process.argv.includes('--dump')) {
  const res = {};
  for (const c of cases()) res[c.name] = runOne(c);
  require('fs').writeFileSync(require('path').join(__dirname, 'qr_golden.json'), JSON.stringify(res, null, 1));
  console.log('wrote', Object.keys(res).length, 'goldens');
} else {
  const path = require('path');
  const fs = require('fs');
  const ref = JSON.parse(fs.readFileSync(path.join(__dirname, 'qr_golden.json'), 'utf8'));
  let fail = 0;
  for (const c of cases()) {
    const got = runOne(c);
    const exp = ref[c.name];
    if (!exp || exp.sha !== got.sha || exp.n !== got.n) {
      fail++;
      console.error('MISMATCH', c.name, 'got', got, 'expected', exp);
    }
  }
  console.log(`${cases().length - fail}/${cases().length} QR golden matrices match`);
  process.exitCode = fail ? 1 : 0;
}
