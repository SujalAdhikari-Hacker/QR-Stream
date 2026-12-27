/**
 * Headless Chrome check that vendor/qrcode.js output decodes with zbar.wasm.
 * Run: node tests/browser_qr.test.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.wasm': 'application/wasm', '.json': 'application/json' };

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p));
}

function run() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(req.url.split('?')[0]);
      const file = path.normalize(path.join(ROOT, urlPath));
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end(); return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const chrome = findChrome();
      if (!chrome) { console.error('No Chrome/Edge binary found; set CHROME_PATH'); server.close(); resolve(1); return; }
      const url = `http://127.0.0.1:${port}/tests/qr_decode.html`;
      const args = [
        '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
        '--virtual-time-budget=20000', '--dump-dom', url,
      ];
      const child = spawn(chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      const timer = setTimeout(() => { try { child.kill(); } catch (e) {} }, 45000);
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.stderr.on('data', (d) => { err += d.toString(); });
      child.on('close', () => {
        clearTimeout(timer);
        server.close();
        const m = out.match(/<pre id="out">([\s\S]*?)<\/pre>/);
        if (!m) {
          console.error('No result in DOM output. stderr:', err.slice(0, 800));
          resolve(1); return;
        }
        let data = null;
        try { data = JSON.parse(m[1].replace(/^RESULT /, '').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')); } catch (e) {}
        if (!data) {
          console.error('Unparseable result:', m[1].slice(0, 500));
          resolve(1); return;
        }
        for (const r of data.results) {
          console.log((r.ok ? '  ok   ' : '  FAIL ') + r.name + (r.ok || !r.detail ? '' : ' — ' + r.detail));
        }
        console.log(`\n${data.total - data.failed}/${data.total} browser QR decode checks passed (Chrome: ${path.basename(chrome)})`);
        resolve(data.failed ? 1 : 0);
      });
    });
  });
}

run().then((code) => process.exit(code));
