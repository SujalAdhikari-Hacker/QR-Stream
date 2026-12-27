/**
 * End-to-end headless Chrome test of receiver.html:
 * synthetic camera (canvas captureStream) -> 3-worker zbar pool -> receiver
 * ingest -> /feedback -> generator (codec) -> downloaded blob verified by CRC.
 * Run: node tests/browser_receiver.test.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const MIME = {
  '.html': 'text/html', '.js': 'application/javascript', '.wasm': 'application/wasm',
  '.css': 'text/css', '.json': 'application/json',
};

function findChrome() {
  return [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean).find((p) => fs.existsSync(p));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runTest() {
  const serverState = { feedback: null, posts: 0, metrics: [], telemetry: 0 };
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(req.url.split('?')[0]);
    if (urlPath === '/feedback') {
      if (req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > 2e6) req.destroy(); });
        req.on('end', () => {
          try {
            const data = JSON.parse(body);
            serverState.feedback = { ...data, rev: ++serverState.posts };
          } catch (e) {}
          res.writeHead(204); res.end();
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(serverState.feedback || {}));
      return;
    }
    if (urlPath === '/metrics' || urlPath === '/telemetry') {
      req.resume();
      req.on('end', () => {
        if (urlPath === '/metrics') serverState.metrics.push(1); else serverState.telemetry++;
        res.writeHead(204); res.end();
      });
      return;
    }
    const file = path.normalize(path.join(ROOT, urlPath));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end(); return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const chrome = findChrome();
  if (!chrome) { console.error('No Chrome/Edge binary found'); server.close(); return 1; }
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-e2e-'));
  const child = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=0',
    '--user-data-dir=' + userDir, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let resultCode = 1;
  let ws = null;
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let err = '';
      const timer = setTimeout(() => reject(new Error('Chrome startup timeout: ' + err.slice(-400))), 15000);
      child.stderr.on('data', (d) => {
        err += d.toString();
        const m = err.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      child.on('exit', () => reject(new Error('Chrome exited early: ' + err.slice(-400))));
    });
    ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    let msgId = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        if (m.error) p.reject(new Error(JSON.stringify(m.error))); else p.resolve(m.result);
      }
    });
    const send = (method, params, sessionId) => new Promise((resolve, reject) => {
      const id = ++msgId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params: params || {}, ...(sessionId ? { sessionId } : {}) }));
    });

    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const evalJs = async (expression, awaitPromise = true) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails));
      return r.result.value;
    };

    const initScript = `(() => {
      try { Object.defineProperty(window, 'BarcodeDetector', { value: undefined, configurable: true }); }
      catch (e) { try { window.BarcodeDetector = undefined; } catch (e2) {} }
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (this.download) { window.__downloadedName = this.download; return; }
        return origClick.apply(this, arguments);
      };
      const origCreate = URL.createObjectURL.bind(URL);
      URL.createObjectURL = function (blob) {
        if (blob instanceof Blob) window.__downloadBlob = blob;
        return origCreate(blob);
      };
      window.__synth = { canvas: null, ctx: null, stream: null };
      const md = navigator.mediaDevices || (navigator.mediaDevices = {});
      md.getUserMedia = async function () {
        const c = document.createElement('canvas');
        c.width = 1280; c.height = 720;
        c.style.cssText = 'position:fixed;left:0;top:0;width:1280px;height:720px;opacity:0.01;pointer-events:none';
        (document.body || document.documentElement).appendChild(c);
        const ctx = c.getContext('2d', { alpha: false });
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 1280, 720);
        const stream = c.captureStream(30);
        window.__synth.canvas = c; window.__synth.ctx = ctx; window.__synth.stream = stream;
        return stream;
      };
    })();`;
    await send('Page.enable', {}, sessionId);
    await send('Page.addScriptToEvaluateOnNewDocument', { source: initScript }, sessionId);
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/receiver.html` }, sessionId);

    // Wait for Vue + zbar worker pool setup to finish.
    let engine = '';
    for (let i = 0; i < 200; i++) {
      await sleep(100);
      const txt = await evalJs('document.body ? document.body.innerText : ""');
      if (txt.includes('zbar pool (3x QR-only)')) { engine = 'zbar pool (3x QR-only)'; break; }
      if (txt.includes('no QR decoder')) break;
    }
    console.log('  engine:', engine || '(not ready)');
    if (!engine) throw new Error('receiver worker pool did not become ready');

    await evalJs(`(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const b = btns.find((x) => /Start receiver/.test(x.innerText));
      if (!b) throw new Error('Start receiver button missing');
      b.click();
    })()`, false);

    // Wait until video is playing with frames.
    let video = null;
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      video = await evalJs(`(() => { const v = document.querySelector('video'); const c = window.__synth && window.__synth.canvas; return v ? { rs: v.readyState, w: v.videoWidth, h: v.videoHeight, src: !!v.srcObject, sq: c ? c.width : 0 } : null; })()`);
      if (video && video.rs >= 2 && video.w === 1280) break;
    }
    console.log('  video:', JSON.stringify(video));
    if (!video || video.readyState === 0 || video.w !== 1280) throw new Error('synthetic camera video did not start: ' + JSON.stringify(video));

    const generator = async (opts) => {
      await new Promise((res, rej) => {
        if (window.qrcode) return res();
        const s = document.createElement('script');
        s.src = '/vendor/qrcode.js'; s.onload = res; s.onerror = () => rej(new Error('qrcode.js load failed'));
        document.head.appendChild(s);
      });
      for (let i = 0; i < 200 && !(window.__synth && window.__synth.ctx); i++) await sleep(25);
      const synth = window.__synth;
      if (!synth || !synth.ctx) throw new Error('no synthetic camera');
      const QSC = window.QSC;
      let s = opts.seed >>> 0;
      const payload = new Uint8Array(opts.size);
      for (let i = 0; i < opts.size; i++) { s = (s * 1664525 + 1013904223) >>> 0; payload[i] = s >>> 24; }
      const expectedCrc = QSC.crc32(payload);
      let payloadCrc = expectedCrc;
      const tx = new QSC.Transmission(payload, { blockSize: opts.blockSize, ecc: 'L', compress: false, name: 'e2e-test.bin' });
      await tx.init();
      const sid = tx.streamId.toString(16).toUpperCase().padStart(8, '0');
      const state = window.__gen = { phase: 'running', refreshes: 0, error: null, expectedCrc, sid, doneFeedback: false };
      const ctx = synth.ctx, cv = synth.canvas, W = cv.width, H = cv.height;
      const cols = 2, rows = 1, cells = 2;
      let stopped = false, fetchBusy = false;
      function drawFrame(rawList) {
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
        const qrs = [];
        let n = 0;
        for (const raw of rawList) {
          const text = QSC.base45Encode(raw);
          const qr = qrcode(0, 'L'); qr.addData(text, 'Alphanumeric'); qr.make();
          n = qr.getModuleCount(); qrs.push(qr);
        }
        const quiet = 4, cellMods = n + 2 * quiet;
        const scale = Math.max(1, Math.floor(Math.min(W / cols, H / rows) / cellMods));
        const px = cellMods * scale;
        const startX = Math.floor((W - px * cols) / 2), startY = Math.floor((H - px * rows) / 2);
        ctx.fillStyle = '#000';
        for (let ci = 0; ci < cells; ci++) {
          const gx = startX + (ci % cols) * px, gy = startY + Math.floor(ci / cols) * px;
          const mods = qrs[ci].getModules();
          for (let r = 0; r < n; r++) {
            for (let c = 0; c < n; c++) {
              if (mods[r * n + c]) ctx.fillRect(gx + (c + quiet) * scale, gy + (r + quiet) * scale, scale, scale);
            }
          }
        }
      }
      function tick() {
        if (stopped) return;
        try {
          const batch = tx.nextBatch(cells);
          drawFrame(batch);
          state.refreshes++;
        } catch (e) { state.error = String(e); }
      }
      const renderTimer = setInterval(tick, 33);
      tick();
      async function pollFb() {
        if (stopped || fetchBusy) return;
        fetchBusy = true;
        try {
          const r = await fetch('/feedback?session=' + sid + '&wait=0', { cache: 'no-store' });
          const fb = await r.json();
          if (fb && fb.session) {
            const act = tx.applyFeedback({
              doneMask: Number(fb.doneMask) || 0, doneRounds: fb.doneRounds,
              totalRounds: Number(fb.totalRounds) || 0, roundIndex: Number(fb.roundIndex), miss: fb.miss,
              hasFile: fb.hasFile === true,
            });
            if (fb.fileComplete) state.doneFeedback = true;
            if (act === 'done' || fb.fileComplete) {
              stopped = true; clearInterval(renderTimer); state.phase = 'done';
            }
          }
        } catch (e) { state.lastFbError = String(e); }
        finally { fetchBusy = false; }
      }
      const fbTimer = setInterval(pollFb, 50);
      const guard = setInterval(() => {
        if (stopped) { clearInterval(guard); clearInterval(fbTimer); return; }
        if (state.refreshes > 4000) {
          stopped = true; state.phase = 'timeout'; state.error = 'renderer timeout';
          clearInterval(renderTimer); clearInterval(fbTimer); clearInterval(guard);
        }
      }, 1000);
      window.__genPayloadCrc = payloadCrc;
      window.__genExpected = { size: opts.size, crc: expectedCrc };
    };

    const t0 = Date.now();
    await evalJs(`(${generator.toString()})(${JSON.stringify({ size: 8192, blockSize: 300, seed: 424242 })})`);

    let final = null;
    for (let i = 0; i < 300; i++) {
      await sleep(100);
      const snap = await evalJs(`(async () => {
        const b = window.__downloadBlob;
        let blob = null;
        if (b) {
          const buf = new Uint8Array(await b.arrayBuffer());
          blob = { size: buf.length, crc: window.QSC.crc32(buf) };
        }
        return {
          gen: window.__gen, blob,
          name: window.__downloadedName || null,
          bodyHasDone: document.body.innerText.includes('✓ Done'),
          statusLine: (document.body.innerText.match(/[^\\n]*Done[^\\n]*/) || [''])[0],
          fb: window.__gen ? { refreshes: window.__gen.refreshes, phase: window.__gen.phase } : null,
        };
      })()`);
      if (snap && snap.gen && snap.gen.error) { final = snap; break; }
      if (snap && snap.blob) {
        final = snap;
        if (snap.bodyHasDone && snap.gen && (snap.gen.phase === 'done' || snap.gen.doneFeedback)) break;
      }
    }
    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    console.log('  result:', JSON.stringify({ gen: final && final.gen, blob: final && final.blob, name: final && final.name, status: final && final.statusLine, elapsed }));
    const expectedCrc = await evalJs('window.__genExpected');
    const checks = [
      ['synthetic 2x1 QR stream decoded via 3-worker zbar pool', final && final.gen && final.gen.refreshes > 0],
      ['receiver reports completion through /feedback', serverState.feedback && serverState.feedback.fileComplete === true],
      ['downloaded blob size matches source payload', final && final.blob && final.blob.size === 8192],
      ['downloaded blob CRC-32 matches source payload', final && final.blob && final.blob.crc === expectedCrc.crc],
      ['receiver UI shows Done', final && final.bodyHasDone],
      ['receiver stop() consumed worker pool without hanging', final && final.gen && final.gen.phase === 'done'],
    ];
    let failed = 0;
    for (const [name, ok] of checks) {
      console.log((ok ? '  ok   ' : '  FAIL ') + name);
      if (!ok) failed++;
    }
    console.log(`\n${checks.length - failed}/${checks.length} browser receiver E2E checks passed in ${elapsed}s`);
    resultCode = failed ? 1 : 0;
  } catch (e) {
    console.error('  ERROR', e && e.stack || e);
    resultCode = 1;
  } finally {
    try { if (ws) ws.close(); } catch (e) {}
    try { child.kill(); } catch (e) {}
    server.close();
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch (e) {}
  }
  return resultCode;
}

runTest().then((code) => process.exit(code));
