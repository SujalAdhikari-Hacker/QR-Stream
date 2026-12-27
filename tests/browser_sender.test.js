/**
 * End-to-end headless Chrome test of sender.html:
 * file load -> QR render -> long-poll /feedback -> auto-adapt -> finish.
 * Run: node tests/browser_sender.test.js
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
  const fb = { payload: null, rev: 0, waiters: [], gets: [], posts: 0, held: 0, minWakeMs: null, lastPostAt: 0, timeoutReplies: 0 };
  const wakeAll = () => {
    const ws = fb.waiters.splice(0);
    for (const w of ws) w();
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const urlPath = decodeURIComponent(u.pathname);
    if (urlPath === '/feedback') {
      if (req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > 2e6) req.destroy(); });
        req.on('end', () => {
          try {
            fb.payload = JSON.parse(body);
            fb.rev++;
            fb.posts++;
            fb.lastPostAt = Date.now();
            wakeAll();
          } catch (e) {}
          res.writeHead(204); res.end();
        });
        return;
      }
      const since = Number(u.searchParams.get('since')) || 0;
      const wait = Math.max(0, Math.min(5000, Number(u.searchParams.get('wait')) || 0));
      const session = u.searchParams.get('session') || '';
      fb.gets.push({ at: Date.now(), session, since, wait, url: req.url });
      const reply = (extra) => {
        if (res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(extra || {}));
      };
      if (fb.payload && fb.rev > since) {
        reply({ ...fb.payload, rev: fb.rev });
        return;
      }
      if (wait <= 0) { reply({}); return; }
      let done = false;
      const startedAt = Date.now();
      fb.held++;
      const finish = (payload) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        fb.held--;
        reply(payload || {});
      };
      const timer = setTimeout(() => {
        const i = fb.waiters.indexOf(onPost);
        if (i >= 0) fb.waiters.splice(i, 1);
        fb.timeoutReplies++;
        finish({});
      }, wait);
      const onPost = () => {
        if (done) return;
        if (fb.rev > since) {
          const lat = Date.now() - fb.lastPostAt;
          if (fb.minWakeMs === null || lat < fb.minWakeMs) fb.minWakeMs = lat;
          finish({ ...fb.payload, rev: fb.rev });
        } else {
          fb.waiters.push(onPost);
        }
      };
      fb.waiters.push(onPost);
      return;
    }
    if (urlPath === '/metrics' || urlPath === '/telemetry') {
      req.resume();
      req.on('end', () => { res.writeHead(204); res.end(); });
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
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-sender-e2e-'));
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
    await send('Page.enable', {}, sessionId);
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__errs = [];
        window.addEventListener('error', (e) => window.__errs.push(String(e.message || e.error)));
        window.addEventListener('unhandledrejection', (e) => window.__errs.push('rejection: ' + (e.reason && e.reason.message || e.reason)));
      })();`,
    }, sessionId);
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/sender.html` }, sessionId);

    let loaded = false;
    for (let i = 0; i < 100; i++) {
      await sleep(100);
      const ok = await evalJs(`!!document.querySelector('input[type=file]') && document.body.innerText.includes('Select a file to begin.')`);
      if (ok) { loaded = true; break; }
    }
    if (!loaded) throw new Error('sender page did not load');

    await evalJs(`(() => {
      const data = new Uint8Array(4000);
      let s = 123456789;
      for (let i = 0; i < data.length; i++) { s = (s * 1664525 + 1013904223) >>> 0; data[i] = s >>> 24; }
      const dt = new DataTransfer();
      dt.items.add(new File([data], 'sender-e2e.bin', { type: 'application/octet-stream' }));
      const inp = document.querySelector('input[type=file]');
      inp.files = dt.files;
      inp.dispatchEvent(new Event('change', { bubbles: true }));
    })()`, false);

    let info = null;
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      info = await evalJs(`(() => {
        const txt = document.body.innerText;
        const btn = Array.from(document.querySelectorAll('button')).find((b) => b.innerText.trim() === 'Play');
        const m = txt.match(/round 1 \\/ (\\d+)/);
        return { hasName: txt.includes('sender-e2e.bin'), playReady: !!btn && !btn.disabled, rounds: m ? Number(m[1]) : 0 };
      })()`);
      if (info.hasName && info.playReady && info.rounds > 0) break;
    }
    if (!info || !info.playReady) throw new Error('file did not load: ' + JSON.stringify(info));
    const totalRounds = info.rounds;

    const canvasInfo = await evalJs(`(() => {
      const c = document.querySelector('canvas');
      if (!c || !c.width) return null;
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let dark = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] < 128) dark++;
      return { w: c.width, h: c.height, dark };
    })()`);

    const tPlay = Date.now();
    await evalJs(`(() => {
      const b = Array.from(document.querySelectorAll('button')).find((x) => x.innerText.trim() === 'Play');
      if (!b || b.disabled) throw new Error('Play button not ready');
      b.click();
    })()`, false);

    for (let i = 0; i < 50 && fb.gets.length === 0; i++) await sleep(50);
    if (fb.gets.length === 0) throw new Error('sender never polled /feedback');
    const firstGet = fb.gets[0];
    const sid = firstGet.session;
    await sleep(120);
    const heldDuringWait = fb.held;

    const readUi = async () => evalJs(`(() => {
      const txt = document.body.innerText;
      const m = txt.match(/interval (\\d+) ms/);
      return {
        interval: m ? Number(m[1]) : null,
        live: /Phone: live/.test(txt),
        done: txt.includes('Phone confirmed the whole file'),
        playLabel: (Array.from(document.querySelectorAll('button')).map((b) => b.innerText.trim()).find((t) => t === 'Play' || t === 'Pause')) || '',
      };
    })()`);

    // Wait past the 2 s RateController warm-up, then keep feedback fresh while
    // the interval has time to step down 75 -> 54 -> 39 -> 33 ms.
    await sleep(2200);
    const postFeedback = async (extra) => {
      const ui = await readUi();
      const iv = ui.interval || 75;
      const rate = (1000 / iv) * 2 * 0.99;
      const body = {
        session: sid, ts: Date.now() / 1000,
        decodeRate: +rate.toFixed(2), opticalRate: +rate.toFixed(2),
        goodput: Math.round(rate * 650), symbols: 10, roundIndex: 0, roundProgress: 0.5,
        roundsComplete: 0, totalRounds, doneMask: 0, doneRounds: [], miss: [],
        hasFile: true, fileComplete: false, blockSize: 650, ecc: 'L',
        ...extra,
      };
      const r = await fetch(`http://127.0.0.1:${port}/feedback`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error('POST /feedback failed ' + r.status);
      return ui;
    };
    let ui = await readUi();
    let adapted = false;
    for (let i = 0; i < 14; i++) {
      await postFeedback({});
      await sleep(90);
      ui = await readUi();
      if (ui.interval === 33) { adapted = true; break; }
    }
    const liveSeen = ui.live;
    const getsBeforeFinish = fb.gets.length;
    await postFeedback({
      doneMask: totalRounds <= 30 ? ((1 << totalRounds) - 1) : 0x3fffffff,
      doneRounds: Array.from({ length: totalRounds }, (_, i) => i),
      roundsComplete: totalRounds, roundProgress: 1, fileComplete: true, miss: [],
    });
    let finished = false;
    for (let i = 0; i < 20; i++) {
      await sleep(50);
      ui = await readUi();
      if (ui.done) { finished = true; break; }
    }
    await sleep(300);
    const getsAfterFinish = fb.gets.length;
    const errs = await evalJs('window.__errs || []');
    const elapsed = ((Date.now() - tPlay) / 1000).toFixed(2);
    console.log('  result:', JSON.stringify({
      canvas: canvasInfo, sid, totalRounds, interval: ui.interval, adapted, liveSeen, finished,
      gets: fb.gets.length, getsAfterFinish, heldDuringWait, minWakeMs: fb.minWakeMs, posts: fb.posts, elapsed,
    }));

    const checks = [
      ['file loads and QR canvas renders dark modules', !!(canvasInfo && canvasInfo.w > 0 && canvasInfo.dark > 50)],
      ['feedback request is a long-poll (session, since, wait=1000)', !!(firstGet.session && firstGet.wait === 1000 && /since=0/.test(firstGet.url))],
      ['sender waits on the long-poll instead of busy-polling', heldDuringWait >= 1],
      ['POST wakes the waiting long-poll promptly (<100 ms)', fb.minWakeMs !== null && fb.minWakeMs < 100],
      ['sender auto-adapts from 75 ms down to 33 ms on a clean link', adapted],
      ['sender shows phone live and finishes on fileComplete', liveSeen && finished && ui.playLabel === 'Play'],
      ['no new /feedback polls start after finish', getsAfterFinish === getsBeforeFinish],
      ['no uncaught page errors', Array.isArray(errs) && errs.length === 0],
    ];
    let failed = 0;
    for (const [name, ok] of checks) {
      console.log((ok ? '  ok   ' : '  FAIL ') + name);
      if (!ok) failed++;
    }
    console.log(`\n${checks.length - failed}/${checks.length} browser sender E2E checks passed in ${elapsed}s`);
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
