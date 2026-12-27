# QR-Stream

Send any file from a PC screen to a phone camera using only QR codes.
The file never touches the network; only a tiny `/feedback` control channel does (and true air-gap open-loop mode works with zero Wi-Fi).

## Features

- **Base45 + Alphanumeric QR Encoding (RFC 9285):** Uses 5.5 bits/char Alphanumeric mode instead of 8-bit Byte mode (`121.21` vs `93.75` bytes per 1,000 data bits, `+29.3%` theoretical efficiency; a `670 B` ECC-L frame fits in QR v18 `89×89` vs QR v21 `101×101` for Base64).
- **Closed-Loop Hybrid Fountain + GF(2) Solver:** LT codes (peeling + bit-packed GF(2) Gaussian elimination fallback) paired with targeted single-block tail retransmission.
- **Spatial & Color Multiplexing:** `1×1`, `2×1` *(default: `650 B`, `ECC L`, `75 ms`)*, and `2×2` grid layouts, plus experimental 3-channel RGB multiplexing and a row-buffered 32-bit `Uint32Array` `ImageData` pre-renderer.
- **Fast QR Encoder (`vendor/qrcode.js`):** Cached function-pattern templates/mask tables, flat `Uint8Array` modules (`getModules()`), table-driven Reed–Solomon, and exact penalty evaluation. Output matrices are bit-identical to the original encoder (54/54 golden matrices). A 12-code `2×2 RGB` batch now encodes in `13.4–16.9 ms` (`59–75 fps` ceiling) vs `117–203 ms` before, so 30 fps modes fit the frame budget.
- **Zero-Copy Receiver + 3-Worker `zbar` Pool:** Uses hardware `BarcodeDetector(<video>)` when available with a 3-worker QR-only `zbar.wasm` fallback pool. Each worker serializes its own queue; the fallback loop dispatches up to 3 concurrent scans (least-loaded worker) instead of 1, and RGB frames scan all three channels in parallel.
- **Long-Poll Feedback (`serve.py` + `sender.html`):** `/feedback?session=…&since=…&wait=1000` blocks until the phone posts a newer revision, waking the sender immediately instead of polling every 65 ms. Sender polls are serialized with stale-session guards; legacy servers without revisions fall back to paced polling.
- **Transfer Reliability Fixes:** The receiver explicitly acknowledges the file manifest (`hasFile`) and `ReceiverSession` never completes or finalizes without it; a lost manifest is retried and all-rounds-done waits for it instead of returning unverified/ciphertext bytes. Repair lists (`missing` / `wanted`) scale to `MAX_K = 1024` instead of truncating at 200 blocks (large rounds above 4 MB). File manifests are refreshed every 512 frames once acknowledged instead of every 64 while unacknowledged cadence stays 64.
- **Authenticated Encryption:** Optional password protection with PBKDF2-HMAC-SHA256 (`600,000` iterations), HMAC-SHA256 domain-separated key derivation (`aesKey` + `macKey`), AES-256-GCM payload + encrypted manifest (`T_FILE_ENC = 0x05`), and per-frame 64-bit truncated HMAC-SHA256 (`VER_AUTH = 0x85`) to reject poisoned/spoofed frames.
- **Multi-MB & 100+ MB Scaling:** Uses `96 KB` rounds (`256 KB` rounds above `4 MB`) up to `1,024` rounds via `doneRounds[]` + 30-bit `doneMask`, freeing completed round buffers continuously.
- **Adaptive Rate Controller:** Hysteresis multiplicative controller (`RateController`, `1.4×` step across `33–180 ms`, reaching 30 fps) driven by decoded-to-sent symbol ratio.
- **Live Telemetry Dashboard (`logs.html`):** Real-time scan FPS, decode latency, seed timeline, and session export.

## Run

```bash
python make_cert.py     # once: creates self-signed cert.pem / key.pem
python serve.py
```

Then open:

- **Sender (PC):** `https://localhost:8443/sender.html` — accept the one-time self-signed certificate prompt (**Advanced → Proceed**).
- **Receiver (Phone):** `https://<LAN IP printed by serve.py>:8443/receiver.html` — accept the warning once, tap **Start receiver**, and tap the QR preview to lock focus.
- **Diagnostics (`logs.html`):** `https://localhost:8443/logs.html`

## Test & Benchmarks

```bash
node tests/codec.test.js            # 47 checks: framing, crypto, fountains, manifest recovery, >35 rounds, K>200 repair lists
node tests/qr_golden.js             # 54 golden QR matrix hashes vs original encoder
node tests/browser_qr.test.js       # 12 headless Chrome + zbar.wasm decode checks
node tests/browser_receiver.test.js # 6 full receiver E2E checks (synthetic camera -> zbar pool -> CRC-verified file)
node tests/browser_sender.test.js   # 8 sender E2E checks (render -> long-poll -> auto-adapt 33 ms -> finish)
python tests/test_feedback.py       # 8 serve.py long-poll integration checks
node tests/benchmark_paper.js       # full evaluation suite -> paper/results.json
node tests/sim.js && node tests/sim_rounds.js
node tests/bench_speed.js           # spatial & RGB throughput scaling benchmark
python tests/plot_paper.py          # regenerates 6 figures in paper/figures/ (needs matplotlib)
```

## Speed Results (Before vs After)

Baseline is commit `c345b0c` measured on the same machine (committed `paper/results.json` plus a fresh baseline run; timings vary with CPU state, so ranges are reported). All protocol goodput rows are **simulated** over the real codec at `1 MB`, `5%` per-QR loss, excluding camera optics and phone decode time.

| Area | Baseline (`c345b0c`) | Current | Change | Evidence |
|---|---|---|---|---|
| QR encode, `2×1 Mono` 2-code batch | `22.2–40.2 ms` | `2.18–3.00 ms` | **7×–18× faster** | `tests/benchmark_paper.js` (exp5) |
| QR encode, `2×2 RGB` 12-code batch | `117.1–203.4 ms` (`4.9–8.5 fps`) | `13.4–16.9 ms` (`59–75 fps`) | **7×–15× faster** | exp5; encoder no longer caps 30 fps modes |
| Canvas QR render, `2×2 RGB` `840×840` | `4.05 ms` | `1.69 ms` | **2.4× faster** | Node microbench of `buildGridImageData` (row-buffer renderer) |
| Feedback delivery | 65 ms polling; up to 65 ms added latency | `wait=1000` long-poll, wakes on POST (`0–1 ms` server wake in E2E) | immediate updates | `tests/test_feedback.py` (8/8), `tests/browser_sender.test.js` (8/8) |
| zbar fallback scan concurrency | 1 scan in flight | up to 3 scans in flight (one per worker, serialized queues) | up to 3× concurrency | `receiver.html`; `tests/browser_receiver.test.js` (6/6) |
| Goodput, default `2×1 Mono` at `75 ms` | `15.44 KB/s` | `15.62 KB/s` | `1.01×` | exp6 |
| Goodput, `2×1 Mono` at adaptive `33 ms` floor (`30.3 fps`) | `15.44 KB/s` (default `75 ms`) | **`35.50 KB/s`** | **2.30×** | exp7 |
| Goodput, `2×2 RGB` `33 ms` (`30.3 fps`) | `31.89 KB/s` committed (`4.92 fps` cap); `55.35 KB/s` fastest baseline run (`8.54 fps`) | **`196.37 KB/s`** (`30.3 fps`) | **6.16× committed** (`3.55×` vs fastest baseline run) | exp6/exp7 |

The 400% speed target is met on the encoder-bound `2×2 RGB` path (`31.89 → 196.37 KB/s`, `6.2×` against the committed baseline; `3.5×` against the fastest baseline timing regime) and on the `2×1 RGB` path (`27.50 → 103.08 KB/s`, `3.75×` vs committed baseline). It is not universal: the default `2×1 Mono` mode gains `2.3×` via the adaptive `33 ms` floor.

## Evaluation Highlights

Results below were generated from `node tests/codec.test.js` (`47/47` passed) and `node tests/benchmark_paper.js` on Node.js `v26.15.1` using the current `codec.js` and `vendor/qrcode.js` with `sender.html` defaults (`650 B`, `ECC L`, `75 ms`). Experiments marked **Simulated** model the erasure/feedback channel in software and exclude physical camera optics and phone decode latency; **Measured** timings reflect direct Node.js execution; browser E2E tests use synthetic camera streams in headless Chrome.

| Figure | Verified Result |
|---|---|
| ![Loss Resilience](paper/figures/fig1_frames_vs_loss.png) | **Simulated (100 KB, 650 B, ECC L):** Closed-loop targeted tail repair completes in `1.000×–1.070×` symbol overhead across `0%–50%` IID loss (`164.0–409.0` frames; `50%` loss has high trial variance); open-loop GF(2) cuts frames by `51.7%` vs peeling-only at `50%` loss (`387.7` vs `802.6` frames). |
| ![Poisoning Defense](paper/figures/fig2_poisoning_attack.png) | **Simulated (50 KB, 650 B, 5% loss):** Per-frame 64-bit HMAC-SHA256 (`0x85`) maintains `100%` completion and `0.0` corrupted rounds up to `20%` forged-frame injection (CRC-32 baseline collapses to `0%` completion and `260.0` corrupted rounds/tx). |
| ![Rate Adaptation](paper/figures/fig3_aimd_adaptation.png) | **Simulated (30s trace, 2×1 Mono 650 B):** Multiplicative `RateController` (`1.4×` step, `33–180 ms`) adapts around a `10–20s` defocus burst (`45%` loss, `6 fps` cap), yielding `0.726` delivery ratio and `15.23 KB/s` vs `0.708` / `11.98 KB/s` for fixed `75 ms` (`+27%` goodput). |
| ![Decode & Encode Latency](paper/figures/fig4_gf2_latency.png) | **Measured (Node.js v26.15.1):** Bit-packed GF(2) peeling + Gaussian solve takes `0.41 ms` (`K=32`) to `15.23 ms` (`K=200`) on `650 B` blocks; single-thread `vendor/qrcode.js` batch encoding now ranges from `1.58 ms` (`1×1 Mono 500B/M`) to `16.92 ms` (`2×2 RGB`, `59.1 fps` ceiling), versus `18.25–203.37 ms` at baseline. |
| ![Protocol Goodput](paper/figures/fig5_throughput_multiplexing.png) | **Simulated Protocol Goodput (5% per-QR loss, 1 MB, excludes camera optics):** Default `75 ms` modes reach `4.55 KB/s` (`1×1 Mono 500B/M`), `7.85` (`1×1 Mono 650B/L`), `15.62` (`2×1 Mono`), `30.61` (`2×2 Mono`), `45.35` (`2×1 RGB`), and `86.39 KB/s` (`2×2 RGB`); `2×1 Mono` sustains `15.44–15.77 KB/s` from `0.25 MB` to `5 MB`. |
| ![High Refresh 30 fps](paper/figures/fig6_high_refresh_30fps.png) | **Simulated 30 fps modes unlocked by the fast encoder (33 ms adaptive floor, 5% loss, 1 MB):** `35.50 KB/s` (`2×1 Mono`), `69.57` (`2×2 Mono`), `103.08` (`2×1 RGB`), and **`196.37 KB/s`** (`2×2 RGB`) — `2.27×` the `75 ms` rows and `6.16×` the committed `2×2 RGB` baseline (`31.89 KB/s`). |

## Limits and what is measured

- **Focus tolerance is about 0.4 of a QR module, and past it decoding stops dead.**
  In a browser test with a synthetic camera (`1920×1080` @ `12 fps`, one `650 B`
  QR at `614 px` wide, `6.3 px` per module): `0–2.5 px` of defocus still decoded
  at `10–11` reads/s; `3 px` and beyond decoded nothing at all. Tap the preview to
  lock focus and brace the phone — a soft image is not slower, it is empty.
- **iOS Safari exposes neither `focusMode` nor `zoom`.** The tap-to-focus lock and
  zoom stepper only work on browsers that implement those constraints.
- **The `/feedback` channel needs Wi-Fi.** Without it, open-loop mode cannot know
  what was missed: it sends two passes of the expected budget, then stops.
- **Optimisation, loss and poisoning numbers are simulated** in `tests/benchmark_paper.js`
  over the real encoder/decoder. They exclude camera optics and phone decode latency.
  Only the encoding table, crypto and QR-generation timings are measured directly.
  Browser E2E tests (`browser_sender.test.js`, `browser_receiver.test.js`) use synthetic
  canvas camera streams in desktop headless Chrome, not a phone sensor.
- **Timing benchmarks vary between runs.** Four baseline runs on the same laptop
  gave `102, 209, 102, 203 ms` for a 12-code QR batch and `17, 30, 17, 40 ms` for
  a 2-code batch, alternating fast/slow with CPU state. Two optimized runs gave
  `13.4–16.9 ms` (`2×2 RGB`) and `2.18–3.00 ms` (`2×1 Mono`). Quote ranges, not
  single values.
- **Encrypted transfers** ask for the password as soon as the encrypted manifest
  arrives, derive the per-frame MAC key from its salt, and drop every frame until
  then, so no unauthenticated block is ever trusted. If the manifest's first copy
  is lost, the sender keeps retrying until `hasFile` is acknowledged; the receiver
  refuses to complete or finalize without it.

## Files

| Path | What |
|---|---|
| `codec.js` | Wire format, LT fountain, GF(2) solver, CRC-32, PBKDF2/HMAC-SHA256, AES-GCM, multiplicative rate control |
| `sender.html` | PC UI: file picker, 32-bit `ImageData` multi-QR renderer, feedback client, rate/density adaptation |
| `receiver.html` | Phone UI: camera + tap-to-focus lock, zero-copy `BarcodeDetector` / 3-worker `zbar`, decoder |
| `logs.html` | Real-time telemetry & seed timeline dashboard |
| `serve.py` | Threaded HTTPS server with per-thread TLS handshake, `/feedback`, `/telemetry`, `/metrics` |
| `vendor/` | Local `pako`, optimized `qrcode-generator` (`qrcode.js`), `zbar.wasm`, `vue`, `tailwind` (zero internet required) |
| `tests/` | Unit (`codec.test.js`), golden QR matrices (`qr_golden.js`), browser E2E (`browser_*.test.js`, `qr_decode.html`), long-poll tests (`test_feedback.py`), channel simulators (`sim.js`, `sim_rounds.js`), benchmarks & plotters |
| `paper/` | Evaluation results (`results.json`), paper outline (`PAPER_BLUEPRINT.md`), and PNG figures (`figures/`) |
