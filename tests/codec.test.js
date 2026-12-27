/**
 * Codec tests. Run: node tests/codec.test.js
 * No framework: plain asserts so it runs anywhere Node does.
 */
const assert = require('assert');
const Q = require('../codec.js');

let passed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; }
}

function rnd(n, seed) {
  let s = seed >>> 0;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    out[i] = s >>> 24;
  }
  return out;
}

// ── crc ──────────────────────────────────────────────────────────────────
ok('crc32 known vector', () => {
  assert.strictEqual(Q.crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
  assert.strictEqual(Q.crc32(new Uint8Array(0)), 0);
});

// ── base45 ───────────────────────────────────────────────────────────────
ok('base45 RFC 9285 vectors', () => {
  const enc = (s) => Q.base45Encode(new TextEncoder().encode(s));
  assert.strictEqual(enc('AB'), 'BB8');
  assert.strictEqual(enc('Hello!!'), '%69 VD92EX0');
  assert.strictEqual(enc('base-45'), 'UJCLQE7W581');
  assert.strictEqual(enc('ietf!'), 'QED8WEX0');
});

ok('base45 round-trips every length 0..300, all byte values', () => {
  for (let n = 0; n <= 300; n++) {
    const src = rnd(n, 1234 + n);
    if (n > 0) { src[0] = 0; src[n - 1] = 255; }
    const back = Q.base45Decode(Q.base45Encode(src));
    assert.strictEqual(back.length, n, 'length ' + n);
    for (let i = 0; i < n; i++) assert.strictEqual(back[i], src[i], `byte ${i} of ${n}`);
  }
});

ok('base45 is alphanumeric-QR safe', () => {
  const s = Q.base45Encode(rnd(200, 7));
  assert.ok(/^[0-9A-Z $%*+\-./:]+$/.test(s), 'unexpected chars: ' + s);
});

ok('base45 rejects corrupt input', () => {
  assert.throws(() => Q.base45Decode('A'));
  assert.throws(() => Q.base45Decode('ZZZ'));
  assert.throws(() => Q.base45Decode('ab0'));
});

// ── frames ───────────────────────────────────────────────────────────────
ok('file manifest round-trip (unicode name)', () => {
  const b = Q.encodeFileManifest(0xDEADBEEF, 7, 123456, 99999, 0xAABBCCDD, 3, 'résumé ✓.bin', 'application/pdf');
  const f = Q.decodeFrame(b);
  assert.strictEqual(f.type, 'file');
  assert.strictEqual(f.streamId, 0xDEADBEEF);
  assert.strictEqual(f.totalRounds, 7);
  assert.strictEqual(f.origSize, 123456);
  assert.strictEqual(f.txSize, 99999);
  assert.strictEqual(f.name, 'résumé ✓.bin');
  assert.strictEqual(f.mime, 'application/pdf');
  assert.strictEqual(f.flags, 3);
});

ok('round manifest round-trip', () => {
  const b = Q.encodeRoundManifest(42, 3, 9, 137, 700, 200000, 70000, 0x12345678, 'H');
  const f = Q.decodeFrame(b);
  assert.deepStrictEqual(
    { t: f.type, r: f.round, n: f.totalRounds, K: f.K, bs: f.blockSize,
      off: f.offset, len: f.length, crc: f.roundCrc, ecc: f.ecc },
    { t: 'round', r: 3, n: 9, K: 137, bs: 700, off: 200000, len: 70000, crc: 0x12345678, ecc: 'H' });
});

ok('block round-trip', () => {
  const data = rnd(500, 99);
  const b = Q.encodeBlock(7, 2, 61, 1234, data);
  assert.strictEqual(b.length, 20 + 500);
  const f = Q.decodeFrame(b);
  assert.strictEqual(f.type, 'block');
  assert.strictEqual(f.round, 2);
  assert.strictEqual(f.K, 61);
  assert.strictEqual(f.seed, 1234);
  assert.deepStrictEqual(Buffer.from(f.data), Buffer.from(data));
});

ok('every single-bit corruption is rejected', () => {
  const b = Q.encodeBlock(7, 2, 61, 5, rnd(300, 3));
  for (let i = 0; i < b.length; i++) {
    const c = Uint8Array.from(b); c[i] ^= 0x40;
    assert.strictEqual(Q.decodeFrame(c), null, 'byte ' + i);
  }
});

ok('garbage / truncated input never throws', () => {
  for (let n = 0; n < 40; n++) {
    assert.strictEqual(Q.decodeFrame(rnd(n, n)), null);
  }
  const b = Q.encodeBlock(1, 0, 1, 0, rnd(100, 1));
  for (let cut = 0; cut < b.length; cut++) assert.strictEqual(Q.decodeFrame(b.subarray(0, cut)), null);
});

// ── symbol determinism ───────────────────────────────────────────────────
ok('symbolIndices is deterministic and in range', () => {
  for (const K of [1, 2, 5, 40, 137]) {
    for (let seed = 0; seed < 60; seed++) {
      const a = Q.symbolIndices(seed, 3, K);
      const b = Q.symbolIndices(seed, 3, K);
      assert.deepStrictEqual(a, b);
      for (const i of a) assert.ok(i >= 0 && i < K, `idx ${i} for K=${K}`);
      assert.strictEqual(new Set(a).size, a.length, 'duplicate index');
      if (seed < K) assert.deepStrictEqual(a, [seed]);
    }
  }
});

ok('different rounds give different index sets', () => {
  const a = Q.symbolIndices(50, 0, 40).join();
  const b = Q.symbolIndices(50, 1, 40).join();
  assert.notStrictEqual(a, b);
});

// ── full pipeline ────────────────────────────────────────────────────────
async function transfer(payload, opts, lossPlan, withFeedback) {
  const tx = new Q.Transmission(payload, opts);
  await tx.init();
  const rx = new Q.ReceiverSession();
  let frames = 0, done = false;
  const limit = 200000;
  while (!done && frames < limit) {
    const frame = tx.nextFrame();
    frames++;
    if (lossPlan && lossPlan(frame, frames)) {
      // dropped frame: the sender still counts it as airtime
    } else {
      const wire = Q.base45Decode(Q.base45Encode(frame));
      const res = rx.ingest(wire);
      if (res.status === 'complete') done = true;
    }
    if (withFeedback && frames % 4 === 0) {
      let cur = 0;
      for (let i = 0; i < rx.totalRounds; i++) {
        const r = rx.rounds.get(i);
        if (!r || !r.complete) { cur = i; break; }
      }
      tx.applyFeedback({ doneMask: rx.roundsDone(), roundIndex: cur, miss: rx.missing(cur), hasFile: !!rx.fileMeta });
    }
  }
  if (!done) return { done: false, frames };
  const out = await rx.finalize(opts && opts.password ? opts.password : undefined);
  return { done: true, frames, out, tx, rx };
}

function sameBytes(a, b) {
  if (a.length !== b.length) return 'length ' + a.length + ' vs ' + b.length;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return 'byte ' + i;
  return null;
}

(async () => {
  const cases = [
    ['clean', rnd(50000, 1), {}, null],
    ['5% loss', rnd(50000, 2), {}, (f, n) => n % 20 === 0],
    ['15% loss', rnd(50000, 3), {}, (f, n) => n % 7 === 0],
    ['35% bursty loss', rnd(50000, 4), {}, (f, n) => (n % 100) < 35],
    ['start scanning mid-stream (drop first 60 frames)', rnd(50000, 5), {}, (f, n) => n <= 60],
    ['start scanning very late (drop 300)', rnd(120000, 6), {}, (f, n) => n <= 300],
    ['compressed text', Uint8Array.from(rnd(200000, 77), (b) => b & 0x0f), { compress: true }, null],
    ['compression disabled', rnd(30000, 7), { compress: false }, null],
    ['encrypted + compressed', rnd(80000, 78), { compress: true, password: 'hunter2' }, null],
    ['encrypted mid-stream loss', rnd(50000, 79), { password: 'hunter2' }, (f, n) => n % 6 === 0],
    ['tiny file (1 byte)', new Uint8Array([0x42]), {}, null],
    ['empty file', new Uint8Array(0), {}, null],
    ['small blocks (200B)', rnd(20000, 8), { blockSize: 200, ecc: 'H' }, (f, n) => n % 5 === 0],
    ['big blocks (700B)', rnd(200000, 9), { blockSize: 700, ecc: 'L' }, (f, n) => n % 9 === 0],
    ['many rounds', rnd(400000, 10), { blockSize: 400 }, (f, n) => n % 11 === 0],
  ];

  for (const [name, payload, opts, loss] of cases) {
    const r = await transfer(payload, opts, loss, true);
    ok('transfer: ' + name, () => {
      assert.ok(r.done, 'never completed (frames=' + r.frames + ')');
      assert.ok(!r.out.error, 'finalize error: ' + r.out.error);
      const diff = sameBytes(r.out.data, payload);
      assert.strictEqual(diff, null, diff);
    });
    if (r.done) {
      const K = r.tx.rounds.reduce((s, x) => s + x.K, 0);
      console.log(`         frames=${r.frames} symbols=${r.rx.symbols} K=${K} overhead=${(r.rx.symbols / K).toFixed(3)}x`);
    }
  }

  // ── wrong password ─────────────────────────────────────────────────────
  {
    const tx = new Q.Transmission(new TextEncoder().encode('hello world'.repeat(50)), { password: 'right' });
    await tx.init();
    const rx = new Q.ReceiverSession();
    for (let i = 0; i < 5000; i++) {
      const res = rx.ingest(Q.base45Decode(Q.base45Encode(tx.nextFrame())));
      if (res.status === 'complete') break;
    }
    const bad = await rx.finalize('wrong');
    ok('wrong password rejected', () => assert.ok(bad.error, 'should have errored'));
    const need = await rx.finalize();
    ok('password required is reported', () => assert.strictEqual(need.needPassword, true));
    const good = await rx.finalize('right');
    ok('right password accepted', () => assert.strictEqual(good.data.length, 'hello world'.repeat(50).length));
  }

  // ── rate controller ────────────────────────────────────────────────────
  ok('rate controller slows down on loss, speeds up on clean', () => {
    const c = new Q.RateController({ start: 140, min: 60, max: 500 });
    for (let i = 0; i < 40; i++) c.update(0.4);
    assert.strictEqual(c.interval, 500, 'should hit the ceiling');
    const up = [];
    for (let i = 0; i < 40; i++) { c.update(0.99); up.push(c.interval); }
    assert.strictEqual(c.interval, 60, 'should hit the floor');
    assert.ok(up.filter((v, i) => i && v !== up[i - 1]).length <= 8, 'should recover in <=8 steps, took ' + JSON.stringify(up));
  });

  ok('rate controller ignores silence and noise', () => {
    const c = new Q.RateController({ start: 140 });
    c.update(0); c.update(NaN); c.update(-1); c.update(99);
    assert.strictEqual(c.interval, 140);
  });

  ok('rate controller default floor reaches 30 fps (33 ms)', () => {
    const c = new Q.RateController({ start: 75 });
    for (let i = 0; i < 30; i++) c.update(0.99);
    assert.strictEqual(c.interval, 33);
  });

  ok('round selection skips confirmed rounds', () => {
    const tx = new Q.Transmission(rnd(400000, 11), { blockSize: 500 });
    tx.rounds = [{ index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }];
    tx.roundIndex = 0;
    tx.doneMask = 0b0001;
    assert.strictEqual(tx.nextRound(), 1);
    tx.doneMask = 0b1111;
    assert.strictEqual(tx.nextRound(), 0, 'stays put when everything is confirmed');
    tx.doneMask = 0b1011;
    tx.roundIndex = 1;
    assert.strictEqual(tx.nextRound(), 2, 'picks the next unfinished round');
  });

  // ── SHA-256 & HMAC-SHA256 ──────────────────────────────────────────────
  ok('sha256 & hmacSha256 match Node crypto across lengths', () => {
    const nodeCrypto = require('crypto');
    for (const len of [0, 1, 55, 64, 128, 512]) {
      const msg = rnd(len, 900 + len);
      const key = rnd(32, 700 + len);
      const h1 = Buffer.from(Q.sha256(msg));
      const h2 = nodeCrypto.createHash('sha256').update(msg).digest();
      assert.ok(h1.equals(h2), 'sha256 mismatch at len=' + len);
      const m1 = Buffer.from(Q.hmacSha256(key, msg));
      const m2 = nodeCrypto.createHmac('sha256', key).update(msg).digest();
      assert.ok(m1.equals(m2), 'hmac mismatch at len=' + len);
    }
  });

  // ── encrypted metadata privacy ─────────────────────────────────────────
  {
    const secretName = 'top_secret_private_key.pem';
    const secretMime = 'application/x-pem-file';
    const payload = rnd(10000, 555);
    const tx = new Q.Transmission(payload, { password: 'strong-passphrase', name: secretName, mime: secretMime });
    await tx.init();
    const wireFile = tx.fileFrame();
    const wireStr = Buffer.from(wireFile).toString('utf8');
    ok('encrypted file manifest hides filename, mime, and plaintext CRC', () => {
      assert.ok(!wireStr.includes(secretName), 'filename leaked in plaintext');
      assert.ok(!wireStr.includes(secretMime), 'mime leaked in plaintext');
      const fNoKey = Q.decodeFrame(wireFile);
      assert.strictEqual(fNoKey.name, undefined);
      assert.strictEqual(fNoKey.payloadCrc, undefined);
    });
  }

  // ── anti-poisoning (frame injection) & downgrade rejection ─────────────
  {
    const payload = rnd(60000, 321);
    const tx = new Q.Transmission(payload, { password: 'correct-horse-battery', name: 'audit.bin' });
    await tx.init();
    const rx = new Q.ReceiverSession({ macKey: tx.macKey });
    let frames = 0, injected = 0, done = false;
    while (!done && frames < 10000) {
      const frame = tx.nextFrame();
      frames++;
      const res = rx.ingest(Q.base45Decode(Q.base45Encode(frame)));
      if (res.status === 'complete') { done = true; break; }
      // Inject a forged frame every 5th frame (valid CRC-32, valid streamId, poisoned data)
      if (frames % 5 === 0) {
        injected++;
        const forged = Q.encodeBlock(tx.streamId, 0, tx.rounds[0].K, frames % tx.rounds[0].K, rnd(500, frames));
        const r1 = rx.ingest(forged);
        assert.strictEqual(r1.status, 'auth-fail', 'downgrade frame must be rejected');
        // Also forge a VER_AUTH frame with random 8-byte MAC
        const forgedAuth = new Uint8Array(forged.length + 8);
        forgedAuth.set(forged, 0);
        forgedAuth[2] = Q.VER_AUTH;
        forgedAuth.set(rnd(8, frames + 99), forged.length);
        const r2 = rx.ingest(forgedAuth);
        assert.strictEqual(r2.status, 'auth-fail', 'bad MAC frame must be rejected');
      }
    }
    const out = await rx.finalize('correct-horse-battery');
    ok('per-frame HMAC rejects 100% of poisoned/downgrade frames without corrupting transfer', () => {
      assert.ok(done, 'transfer did not finish');
      assert.strictEqual(rx.authRejected, injected * 2);
      assert.strictEqual(sameBytes(out.data, payload), null);
      assert.strictEqual(out.name, 'audit.bin');
    });
  }

  // ── forged header cannot size a round ──────────────────────────────────
  {
    const tx = new Q.Transmission(rnd(5000, 77), { blockSize: 650, compress: false });
    await tx.init();
    const rx = new Q.ReceiverSession();
    const huge = Q.encodeBlock(tx.streamId, 3, 60000, 0, rnd(650, 1));
    ok('forged block header with absurd K is rejected', () => {
      assert.strictEqual(rx.ingest(huge).status, 'bad');
      assert.strictEqual(rx.rounds.has(3), false);
    });
  }

  // ── key can be set from the encrypted manifest, before any block ───────
  {
    const payload = rnd(20000, 55);
    const pw = 'early-key';
    const tx = new Q.Transmission(payload, { blockSize: 650, password: pw, name: 'locked.bin' });
    await tx.init();
    const rx = new Q.ReceiverSession();
    const r0 = rx.ingest(tx.fileFrame());
    const keys = await Q.deriveKey(pw, rx.streamId, rx.fileMeta.salt);
    rx.setMacKey(keys.macKey);
    const forged = Q.encodeBlock(tx.streamId, 0, tx.rounds[0].K, 0, rnd(650, 9));
    const badAuth = new Uint8Array(forged.length + 8);
    badAuth.set(forged, 0); badAuth[2] = Q.VER_AUTH; badAuth.set(rnd(8, 3), forged.length);
    ok('key taken from the encrypted manifest rejects forged frames before any block', () => {
      assert.strictEqual(r0.status, 'file');
      assert.ok((rx.fileMeta.flags & 2) !== 0, 'manifest must be marked encrypted');
      assert.ok(rx.macKey, 'macKey must be set from the manifest salt');
      assert.strictEqual(rx.ingest(badAuth).status, 'auth-fail');
    });
  }

  // ── open-loop (true air-gap) multi-round transfer ──────────────────────
  {
    const payload = rnd(150 * 1024, 888);
    const r = await transfer(payload, { blockSize: 500, compress: false }, (f, n) => n % 5 === 0, false);
    ok('open-loop (zero network) multi-round 20% loss completes', () => {
      assert.ok(r.done, 'open-loop failed');
      assert.strictEqual(sameBytes(r.out.data, payload), null);
    });
  }

  // ── high-rate lagged feedback never rewinds systematic pass ───────────
  {
    const payload = rnd(100 * 1024, 999);
    const tx = new Q.Transmission(payload, { blockSize: 550, ecc: 'M', compress: false });
    await tx.init();
    const rx = new Q.ReceiverSession();
    const lagQueue = [];
    let frames = 0, done = false;
    while (!done && frames < 1000) {
      const f = tx.nextFrame();
      frames++;
      const res = rx.ingest(Q.base45Decode(Q.base45Encode(f)));
      if (res.status === 'complete') { done = true; break; }
      // Snapshot feedback every 2 frames with 10-frame pipeline lag
      if (frames % 2 === 0) {
        let cur = 0;
        for (let i = 0; i < rx.totalRounds; i++) {
          const r = rx.rounds.get(i);
          if (!r || !r.complete) { cur = i; break; }
        }
        lagQueue.push({
          deliverAt: frames + 10,
          fb: { doneMask: rx.roundsDone(), doneRounds: rx.doneRoundsList(), roundIndex: cur, miss: rx.missing(cur), hasFile: !!rx.fileMeta },
        });
      }
      while (lagQueue.length && lagQueue[0].deliverAt <= frames) {
        tx.applyFeedback(lagQueue.shift().fb);
      }
    }
    const totalK = tx.rounds.reduce((s, r) => s + r.K, 0);
    const out = await rx.finalize();
    ok('high-rate lagged feedback causes zero systematic rewinds', () => {
      assert.ok(done, 'did not finish');
      assert.ok(frames <= Math.ceil(totalK * 1.06) + 10, `too many frames: ${frames} vs K=${totalK}`);
      assert.strictEqual(sameBytes(out.data, payload), null);
    });
  }

  // ── big file (>35 rounds) via doneRounds ───────────────────────────────
  {
    const payload = rnd(36 * 96 * 1024, 4242); // ~3.4 MB -> 36 rounds
    const tx = new Q.Transmission(payload, { blockSize: 1000, ecc: 'L', compress: false });
    await tx.init();
    const rx = new Q.ReceiverSession();
    let frames = 0, done = false;
    while (!done && frames < 20000) {
      const res = rx.ingest(tx.nextFrame());
      frames++;
      if (res.status === 'complete') { done = true; break; }
      if (frames % 10 === 0) {
        let cur = 0;
        for (let i = 0; i < rx.totalRounds; i++) {
          const r = rx.rounds.get(i);
          if (!r || !r.complete) { cur = i; break; }
        }
        tx.applyFeedback({ doneMask: rx.roundsDone(), doneRounds: rx.doneRoundsList(), roundIndex: cur, miss: rx.missing(cur), hasFile: !!rx.fileMeta });
      }
    }
    const out = await rx.finalize();
    ok('large multi-round file (>35 rounds) completes via doneRounds', () => {
      assert.ok(done, 'big file failed to complete');
      assert.ok(tx.rounds.length >= 35, 'expected >= 35 rounds, got ' + tx.rounds.length);
      assert.strictEqual(sameBytes(out.data, payload), null);
    });
  }

  // ── acknowledged file manifests stop consuming periodic airtime ────────
  {
    const mkTx = async () => {
      const t = new Q.Transmission(rnd(4000, 81), { blockSize: 650, compress: false });
      await t.init();
      return t;
    };
    const countFileFrames = async (tx) => {
      let files = 0;
      for (let i = 0; i < 400; i++) {
        const f = Q.decodeFrame(tx.nextFrame());
        if (f && f.type === 'file') files++;
      }
      return files;
    };
    const t1 = await mkTx();
    const filesOpen = await countFileFrames(t1);
    const t2 = await mkTx();
    t2.applyFeedback({ doneMask: 0, doneRounds: [], totalRounds: 1, roundIndex: 0, miss: [], hasFile: true });
    const filesClosed = await countFileFrames(t2);
    const t3 = await mkTx();
    // Round progress alone (totalRounds from a round manifest) is not proof
    // that the receiver has the file manifest.
    t3.applyFeedback({ doneMask: 0, doneRounds: [], totalRounds: 1, roundIndex: 0, miss: [], hasFile: false });
    const filesUnacked = await countFileFrames(t3);
    ok('file manifest airtime drops after receiver acknowledgement', () => {
      assert.ok(filesOpen >= 5, 'open-loop manifest cadence too low: ' + filesOpen);
      assert.ok(filesClosed <= 1, 'closed-loop still sends file manifest too often: ' + filesClosed);
      assert.ok(filesUnacked >= 5, 'unacknowledged manifest cadence too low: ' + filesUnacked);
    });
  }

  // ── lost file manifest must never yield unverified/ciphertext output ────
  {
    const payload = rnd(12000, 5151);
    const tx = new Q.Transmission(payload, { blockSize: 650, ecc: 'L', compress: false, password: 'audit-key' });
    await tx.init();
    const rx = new Q.ReceiverSession();
    let firstFileDropped = false, frames = 0, done = false;
    let prematureComplete = false;
    while (!done && frames < 2000) {
      let frame = tx.nextFrame();
      frames++;
      const decoded = Q.decodeFrame(frame);
      if (!firstFileDropped && decoded && decoded.type === 'file') {
        firstFileDropped = true; // drop the initial file manifest
        continue;
      }
      const res = rx.ingest(frame);
      if (res.status === 'complete') {
        if (!rx.fileMeta) prematureComplete = true;
        done = true;
        break;
      }
      if (frames % 4 === 0) {
        tx.applyFeedback({
          doneMask: rx.roundsDone(), doneRounds: rx.doneRoundsList(),
          totalRounds: rx.totalRounds, roundIndex: 0,
          miss: rx.missing(0), hasFile: !!rx.fileMeta,
        });
      }
    }
    const out = done ? await rx.finalize('audit-key') : { error: 'not done' };
    ok('lost file manifest is retried and never completes unverified', () => {
      assert.ok(firstFileDropped, 'test did not encounter a file frame');
      assert.ok(!prematureComplete, 'session completed without file manifest');
      assert.ok(done, 'transfer stalled without file manifest');
      assert.ok(rx.fileMeta, 'file manifest never recovered');
      assert.strictEqual(sameBytes(out.data, payload), null);
    });

    // All rounds decoded before the file manifest arrives: finalize must refuse
    // rather than return unverified (or encrypted) assembled bytes.
    const tx2 = new Q.Transmission(payload, { blockSize: 650, ecc: 'L', compress: false, password: 'audit-key' });
    await tx2.init();
    const rx2 = new Q.ReceiverSession();
    let allRoundsDone = false;
    for (let i = 0; i < 500 && !allRoundsDone; i++) {
      const frame = tx2.nextFrame();
      const f = Q.decodeFrame(frame);
      if (f && f.type === 'file') continue;
      const res = rx2.ingest(frame);
      if (res.status === 'complete') throw new Error('completed without manifest');
      if (res.status === 'round-complete' && rx2._allDone()) { allRoundsDone = true; break; }
    }
    const empty = await rx2.finalize('audit-key');
    ok('finalize rejects output without a file manifest', () => {
      assert.ok(allRoundsDone, 'rounds did not finish without manifest frames');
      assert.ok(!rx2.fileMeta, 'fileMeta unexpectedly present');
      assert.ok(empty && empty.error, 'finalize should reject missing manifest');
      assert.ok(!empty.data, 'finalize returned data without manifest');
    });
  }

  // ── repair list covers every block for K > 200 ─────────────────────────
  {
    const payload = rnd(300 * 1024, 5150);
    const tx = new Q.Transmission(payload, { blockSize: 200, ecc: 'L', compress: false });
    await tx.init();
    const rx = new Q.ReceiverSession();
    rx.ingest(tx.fileFrame());
    rx.ingest(tx.roundFrame(tx.rounds[0]));
    const K = rx.rounds.get(0).K;
    const miss = rx.missing(0);
    tx.setWanted(0, miss);
    ok('missing-block feedback and repair queue are not truncated at 200', () => {
      assert.ok(K > 200, 'test round must have K > 200, got ' + K);
      assert.strictEqual(miss.length, K, 'missing() returned ' + miss.length + '/' + K);
      assert.strictEqual(miss[K - 1], K - 1, 'last block index missing from repair list');
      assert.strictEqual(tx.wanted.length, K, 'setWanted() kept ' + tx.wanted.length + '/' + K);
      assert.strictEqual(tx.wanted[K - 1], K - 1, 'last wanted block dropped');
    });
  }

  // ── doneMask must not alias high rounds onto low ones ─────────────────
  ok('completing round 33 does not mark round 1 done', () => {
    const rx = new Q.ReceiverSession();
    rx.rounds.set(33, { index: 33, complete: true });
    rx.rounds.set(1, { index: 1, complete: false });
    assert.strictEqual(rx.roundsDone() & (1 << 1), 0, 'round 1 falsely marked done');
    const tx = new Q.Transmission(rnd(10, 1), {});
    tx.rounds = Array.from({ length: 40 }, (_, i) => ({ index: i }));
    tx.applyFeedback({ doneMask: rx.roundsDone(), doneRounds: rx.doneRoundsList(), roundIndex: 1, miss: [] });
    assert.ok(!tx.isRoundDone(1), 'sender skipped round 1');
    assert.ok(tx.isRoundDone(33), 'sender missed round 33');
  });

  console.log('\n' + passed + ' checks passed' + (process.exitCode ? ', SOME FAILED' : ''));
})();
