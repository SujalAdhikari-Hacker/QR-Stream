# QR-Stream: Authenticated, Rateless Screen-to-Camera Air-Gapped Data Transfer

> **Paper Blueprint & Quantitative Evaluation Report**
> Generated from `codec.js`, `vendor/qrcode.js`, `tests/benchmark_paper.js`, `tests/plot_paper.py` (`paper/results.json`) and `receiver.html` on Node.js `v26.15.1` (`win32 x64`).
> **Scope note:** Experiments 1-4, 6 and 7 evaluate the real `codec.js` encoder/decoder over simulated erasure, poisoning and feedback channels, so they exclude camera optics and phone decode latency. Experiment 5 and the Base45/Base64 comparison report directly measured Node.js timings. Tables 8-10 include the browser E2E harnesses that run the real sender/receiver UIs against a synthetic canvas camera in headless Chrome.

---

## 1. Positioning & Verified Protocol Properties

**Working title:** *QR-Stream: Resilient and Authenticated Rateless Optical Data Transfer Across Air-Gapped Devices*

1. **Per-Frame Cryptographic Authentication (`VER_AUTH = 0x85`):** Unauthenticated CRC-32 fountain rounds fail silently or stall under adversarial optical injection: at `20%` forged-frame injection (`50 KB`, `650 B` blocks, `5%` channel loss), the CRC-32 baseline suffers **260.0 corrupted rounds per transfer** and **0% completion**. Appending an **8-byte (64-bit) truncated HMAC-SHA256** tag per frame (`1.19%` wire overhead on a `670 B` block frame, verified in **4.5-14.6 us** in Node.js) reduces corrupted rounds to **0.0** and maintains **100% completion** across `0%-20%` injection.
2. **Encrypted Metadata Manifest (`T_FILE_ENC = 0x05`):** When a password is set, `codec.js` derives a 256-bit master secret via PBKDF2-HMAC-SHA256 (`600,000` iterations, 128-bit CSPRNG salt), performs domain-separated HMAC-SHA256 key derivation into `aesKey` (`'qr-stream-aes-v5'`) and `macKey` (`'qr-stream-mac-v5'`), and encrypts both the file payload and manifest metadata (`origSize`, `payloadCrc`, `name`, `mime`) with AES-256-GCM.
3. **Authentication Before Decoding, Not After:** the encrypted manifest carries the KDF salt, so the receiver asks for the password as soon as it reads that manifest, derives the MAC key, proves it by opening the AES-GCM `encMeta` field, and only then accepts block frames. Until the key exists the receiver discards every frame it sees. A wrong password fails the GCM tag, and a forged manifest cannot produce a MAC key that any real frame will verify. The receiver therefore never mixes unauthenticated fountain symbols into a round, which is the failure mode the CRC-32 baseline suffers in Table 4.
4. **True Air-Gap (Open-Loop) vs. Hybrid Closed-Loop Recovery:** Combining systematic-first emission, hybrid parity degrees (`2/3` medium-dense `ceil(0.25*K)` + `1/3` Robust Soliton `C=0.03, delta=0.5`), and bit-packed **GF(2) Gaussian elimination** yields **1.078x-1.104x** symbol overhead in network-free open-loop mode across `10%-50%` IID loss - cutting required frames by **51.7%** at `50%` loss (`387.7` vs `802.6` frames) compared to peeling-only LT decoding. With Wi-Fi `/feedback`, closed-loop targeted tail repair reduces symbol overhead to **1.000x-1.070x** across `0%-50%` loss; the `50%` point has high trial-to-trial variance (`409.0` frames in the 10-trial run here, vs `~381` over 50 trials).
5. **Spatial & Experimental Color Multiplexing with a Fast Encoder:** Current `sender.html` defaults use `2x1` Monochrome (`650 B`, `ECC L`, `75 ms` = `13.33 fps`), fitting each `670 B` frame into QR v18 (`89x89` modules). After rewriting `vendor/qrcode.js` (cached function patterns/masks, flat `Uint8Array` modules, table-driven Reed-Solomon, exact penalty evaluation; outputs verified bit-identical against 54 golden matrices), single-threaded batch generation is **`1.58-16.92 ms`** across all six modes (`59-634 fps` ceiling) - a `6x-18x` reduction from the `18.25-203.37 ms` committed baseline. In particular, 12-QR `2x2 RGB` now takes `13.4-16.9 ms`, leaving headroom inside the new `33 ms` (`30 fps`) adaptive floor that the old `117-203 ms` encoder could not sustain.
6. **Manifest Reliability & Large-Round Repair:** The receiver explicitly acknowledges the file manifest (`hasFile`) in feedback. If the initial manifest was lost, all-rounds-done no longer completes the session and `finalize()` refuses to return unverified/ciphertext bytes; the sender requeues the manifest until acknowledged. Once acknowledged, periodic manifest cadence drops from every `64` to every `512` frames. Repair lists (`missing` / `wanted`) cover all blocks up to `MAX_K = 1024` instead of truncating at `200`.

---

## 2. System Architecture (Matching Current Implementation)

- **Pipeline:** Optional zlib/deflate compression (`flags |= 1`, auto-skipped on pre-compressed extensions or an incompressible 16 KB sample) -> optional PBKDF2-HMAC-SHA256 (`600k`) + HMAC-SHA256 key separation + AES-256-GCM (`flags |= 6`) -> **96 KB rounds** (`256 KB` rounds for payloads `> 4 MB`, up to `1,024` rounds via `doneRounds[]` + 30-bit `doneMask`) -> systematic + hybrid LT fountain -> CRC-32 + optional 8-byte HMAC-SHA256 (`VER_AUTH = 0x85`) -> Base45 (RFC 9285) + QR Alphanumeric mode.
- **Sender (`sender.html`):** Defaults to `2x1 Mono`, `650 B`, `ECC L`, `75 ms`. Uses the fast `getModules()` encoder and expands each QR module row once in a row buffer before `u32.set` copies, halving render cost for multi-QR RGB frames (`4.05 -> 1.69 ms` for a `2x2 RGB` `840x840` image in a Node microbenchmark). Runs a hysteresis multiplicative `RateController` (`1.4x` step, `33-180 ms` bounds, reaching `30 fps`: slows after `3` polls `< 0.72` delivery ratio, speeds up after `2` polls `> 0.90`). Feedback uses sequential `/feedback?session=...&since=...&wait=1000` long-polls: a receiver POST wakes the waiting sender immediately, `rev` numbers prevent stale rewinds, and a token/tx guard discards replies after pause/rebuild. Legacy servers without `rev` fall back to paced polling. In open-loop mode the sender stops after two passes of `expectedFrames()` instead of looping forever.
- **Receiver (`receiver.html`):** Uses `BarcodeDetector(<video>)` zero-copy hardware decoding when supported, backed by a 3-worker QR-only `zbar.wasm` pool. Each worker has a serialized queue (`flushWorker`) so zbar scans never interleave inside a worker; the fallback path allows up to `workers.length` (3) frames in flight and dispatches to the least-loaded worker, while RGB frames scan all three colour channels in parallel. `requestAnimationFrame`-paced loop with periodic RGB probe only after `12` empty scans. Feedback payload includes `hasFile` and `fileComplete` (based on verified `session.completed`), posted every `80 ms` and immediately on round completion / late-round progress. Focus lock and the zoom stepper use `ImageCapture` constraints where the browser exposes them.
- **Server (`serve.py`):** Threaded HTTPS server; `/feedback` supports `since` + `wait` long-polling with a `threading.Condition`, per-session revision counters, TTL/max-session pruning of both payloads and revisions.

---

## 3. Verified Quantitative Results

### Table 1: Encoding Efficiency (Measured on Real `670 B` Frame, `ECC L`, `vendor/qrcode.js`)
| Encoding Scheme | QR Mode | Encoded Length | QR Version & Grid | Theoretical Payload Density |
|---|---|---:|---|---:|
| Base64 (Baseline) | Byte (8-bit) | 896 chars | v21 (`101x101`) | 93.75 B / 1,000 bits |
| **Base45 (RFC 9285)** | **Alphanumeric (5.5-bit)** | **1,005 chars** | **v18 (`89x89`)** | **121.21 B / 1,000 bits (+29.3%)** |

### Table 2: Simulated Transfer Efficiency Across IID Loss (`100 KB`, `650 B`, `ECC L`, 10 trials/cell)
| Loss Rate | Open-Loop (Peeling Only) | Open-Loop (Hybrid + GF(2) Gauss) | Closed-Loop (Feedback) | Gauss Frame Savings (Open-Loop) |
|---:|---:|---:|---:|---:|
| 0% | 173.0 fr (1.000x) | 173.0 fr (1.000x) | 164.0 fr (1.000x) | 0.0% |
| 10% | 211.2 fr (1.092x) | 208.2 fr (1.080x) | 183.6 fr (1.020x) | 1.4% |
| 20% | 288.7 fr (1.234x) | 240.6 fr (1.104x) | 206.4 fr (1.018x) | 16.7% |
| 30% | 403.9 fr (1.479x) | 268.4 fr (1.078x) | 237.0 fr (1.027x) | 33.5% |
| 40% | 538.9 fr (1.742x) | 323.6 fr (1.097x) | 280.5 fr (1.026x) | 40.0% |
| 50% | 802.6 fr (2.163x) | 387.7 fr (1.099x) | 409.0 fr (1.070x) | **51.7%** |

![Frames vs Optical Loss](figures/fig1_frames_vs_loss.png)

### Table 3: Simulated Bursty Channel (Gilbert-Elliott Model, `100 KB`, `650 B`, `ECC L`, 10 trials/cell)
| Mean Loss Rate | Open-Loop (Hybrid + Gauss) | Closed-Loop (Feedback) | Completion Rate |
|---:|---:|---:|---:|
| 10% | 211.9 fr (1.093x) | 182.0 fr (1.006x) | 100% |
| 20% | 248.2 fr (1.094x) | 212.8 fr (1.025x) | 100% |
| 30% | 264.6 fr (1.111x) | 221.6 fr (1.013x) | 100% |
| 40% | 296.6 fr (1.103x) | 253.8 fr (1.037x) | 100% |

### Table 4: Simulated Adversarial Frame Poisoning (`50 KB`, `650 B`, `ECC L`, 5% loss, 10 trials/cell)
| Injection Rate | CRC-32 Completion | CRC-32 Corrupt Rounds/Tx | HMAC-SHA256 Completion | HMAC-SHA256 Corrupt Rounds/Tx | Forged Frames Rejected/Tx |
|---:|---:|---:|---:|---:|---:|
| 0% | 100% | 0.0 | 100% | 0.0 | 0.0 |
| 1% | 100% | 0.7 | 100% | 0.0 | 1.0 |
| 5% | 100% | 5.6 | 100% | 0.0 | 4.6 |
| 10% | 100% | 65.0 | 100% | 0.0 | 8.3 |
| **20%** | **0%** | **260.0** | **100%** | **0.0** | **17.5** |

![Adversarial Frame-Poisoning Attack](figures/fig2_poisoning_attack.png)

### Table 5: Simulated Dynamic Channel Adaptation (30s Trace, `2x1 Mono 650 B`, 10s-20s Defocus Burst)
| Policy | Delivery Ratio (Decoded / Sent) | Simulated Goodput |
|---|---:|---:|
| Fixed Default (`75 ms` / `13.33 fps`) | 0.708 (`283 / 400` refreshes) | 11.98 KB/s |
| **Multiplicative `RateController` (`1.4x` step, `33-180 ms`)** | **0.726** (`360 / 496` refreshes) | **15.23 KB/s** (+27.1%) |

![Dynamic Rate Adaptation](figures/fig3_aimd_adaptation.png)

### Table 6: Measured Cryptographic, GF(2), and QR Matrix Encode Benchmarks (Node.js `v26.15.1`, current run)
| File Size | PBKDF2 (600k) + AES-256-GCM Init | Frame Gen + HMAC-SHA256 | Frame Verify HMAC-SHA256 | Base45 Decode |
|---:|---:|---:|---:|---:|
| 10 KB | 126.0 ms | 18.7 us | 7.7 us | 1.1 us |
| 100 KB | 122.5 ms | 17.0 us | 6.2 us | 1.1 us |
| 500 KB | 129.7 ms | 17.3 us | 5.8 us | 0.8 us |
| 1,024 KB | 129.3 ms | 19.4 us | 9.9 us | 1.9 us |

These are single-run figures because the same hardware does not reproduce them exactly across runs. The pre-optimization baseline alternated between two regimes: four runs gave a `2`-code QR batch of `16.9 / 29.6 / 16.9 / 40.2 ms` and a `12`-code batch of `102.0 / 208.6 / 102.0 / 203.4 ms`. Two runs of the optimized encoder gave `2.18-3.00 ms` (`2x1 Mono`) and `13.4-16.92 ms` (`2x2 RGB`) - a `6x-18x` reduction. Quote ranges; any single number in this table is one sample.

**Measured GF(2) Peeling + Sparse Gaussian Decode Latency vs. `K` (`650 B` blocks, current run):**
`K=32`: **0.41 ms** | `K=64`: **1.19 ms** | `K=100`: **3.13 ms** | `K=150`: **7.17 ms** | `K=200`: **15.23 ms**

**Measured `vendor/qrcode.js` Batch Encode Latency (Alphanumeric mode, current run):**
- `1x1 Mono (500B, M)` - QR v18 (`89x89`): **1.58 ms** (`633.8 fps` ceiling; baseline `18.25 ms`)
- `1x1 Mono (650B, L)` - QR v18 (`89x89`): **1.65 ms** (`605.0 fps` ceiling; baseline `20.64 ms`)
- `2x1 Mono (650B, L)` *(default)* - QR v18 (`89x89`): **3.00 ms** (`332.8 fps` ceiling; baseline `40.17 ms`)
- `2x2 Mono (650B, L)` - QR v18 (`89x89`): **5.34 ms** (`187.1 fps` ceiling; baseline `71.93 ms`)
- `2x1 RGB (650B, L)` - QR v18 (`89x89`): **8.47 ms** (`118.1 fps` ceiling; baseline `123.27 ms`)
- `2x2 RGB (650B, L)` - QR v18 (`89x89`): **16.92 ms** (`59.1 fps` ceiling; baseline `203.37 ms`)

All six modes now fit comfortably inside the `33 ms` (`30 fps`) adaptive frame slot on one thread, which is what unlocks the 30 fps multiplexed modes in Table 9. Two runs measured `13.4-16.92 ms` for the 12-code batch and `2.18-3.00 ms` for the 2-code default (`tests/benchmark_paper.js` logs). Encoder output correctness is checked by `tests/qr_golden.js` (`54/54` matrices bit-identical to the original encoder) and `tests/browser_qr.test.js` (`12/12` real `zbar.wasm` decodes).

![GF(2) and QR Encode Latency](figures/fig4_gf2_latency.png)

### Table 7: Simulated Protocol Goodput & Multi-MB Scaling (5% Per-QR Loss, Encode-Capped; Excludes Camera Optics)
| Configuration | File Size | Refreshes | Effective FPS | Symbol Overhead | Simulated Time | Simulated Goodput | Byte-Verified |
|---|---:|---:|---:|---:|---:|---:|---|
| `1x1 Mono (500B, M, 10fps)` | 1 MB | 2,253 | 10.00 fps | 1.001x | 225.30 s | 4.55 KB/s | Yes |
| `1x1 Mono (650B, L, 75ms)` | 1 MB | 1,739 | 13.33 fps | 1.002x | 130.46 s | 7.85 KB/s | Yes |
| **`2x1 Mono (650B, L, 75ms)` *(default)*** | **1 MB** | **874** | **13.33 fps** | **1.003x** | **65.57 s** | **15.62 KB/s** | **Yes** |
| `2x2 Mono (650B, L, 75ms)` | 1 MB | 446 | 13.33 fps | 1.010x | 33.46 s | 30.61 KB/s | Yes |
| `2x1 RGB (650B, L, 75ms)` | 1 MB | 301 | 13.33 fps | 1.017x | 22.58 s | 45.35 KB/s | Yes |
| `2x2 RGB (650B, L, 75ms)` | 1 MB | 158 | 13.33 fps | 1.022x | 11.85 s | 86.39 KB/s | Yes |
| `2x1 Mono` Scaling | 0.25 MB (3 rounds) | 221 | 13.33 fps | 1.003x | 16.58 s | 15.44 KB/s | Yes |
| `2x1 Mono` Scaling | 3 MB (32 rounds) | 2,631 | 13.33 fps | 1.006x | 197.37 s | 15.56 KB/s | Yes |
| `2x1 Mono` Scaling | 5 MB (20 rounds) | 4,329 | 13.33 fps | 1.005x | 324.76 s | 15.77 KB/s | Yes |

With the optimized encoder, every mode's measured encode ceiling exceeds `59 fps`, so at `75 ms` (`13.33 fps`) none of the rows are encode-capped anymore. The old encoder's committed ceilings were `8.1-18.8 fps` (`2x1 RGB`) and `4.9-9.8 fps` (`2x2 RGB`), capping the committed baseline `2x2 RGB` row at `31.89 KB/s` (`4.92 fps`; a faster same-machine baseline run reached `55.35 KB/s` at `8.54 fps`).

![Protocol Goodput and Scaling](figures/fig5_throughput_multiplexing.png)

### Table 9: Simulated High-Refresh Modes at the `33 ms` (`30.3 fps`) Adaptive Floor (`1 MB`, `5%` Per-QR Loss, Excludes Camera Optics)
| Configuration | Refreshes | Effective FPS | Symbol Overhead | Simulated Time | Simulated Goodput | vs `75 ms` Row (Table 7) | vs Committed Baseline |
|---|---:|---:|---:|---:|---:|---:|---:|
| `2x1 Mono (650B, L, 33ms)` | 874 | 30.30 fps | 1.003x | 28.84 s | **35.50 KB/s** | `2.27x` | `2.30x` vs `15.44` |
| `2x2 Mono (650B, L, 33ms)` | 446 | 30.30 fps | 1.010x | 14.72 s | **69.57 KB/s** | `2.27x` | `2.29x` vs `30.33` |
| `2x1 RGB (650B, L, 33ms)` | 301 | 30.30 fps | 1.017x | 9.93 s | **103.08 KB/s** | `2.27x` | `3.75x` vs `27.50` |
| `2x2 RGB (650B, L, 33ms)` | 158 | 30.30 fps | 1.022x | 5.21 s | **196.37 KB/s** | `2.27x` | **`6.16x`** vs `31.89` (`3.55x` vs fastest baseline `55.35`) |

All rows are byte-verified by `finalize()`. They assume both the encoder (`>=59 fps` ceiling) and camera/decoder sustain `30.3 fps`; the browser receiver pool scans RGB channels in parallel across three workers, but a slow phone camera or zbar CPU still lowers the achieved frame rate.

![High Refresh 30 fps Modes](figures/fig6_high_refresh_30fps.png)

### Table 8: Browser Focus Tolerance (Real Receiver UI, Synthetic Camera)

Harness: `receiver.html` driven in Chrome against a `1920x1080` canvas captured at `12 fps` and fed to the page through `navigator.mediaDevices.getUserMedia`. One `650 B / ECC L` frame (`89x89` modules, `670 B` on the wire) is drawn `614 px` wide - `32%` of frame width, **`6.3 px` per module** - centred on a grey field. CSS `blur(<r>px)` is applied to the drawn symbol to imitate defocus. Each phase lasts `4-6 s` after a `0.6 s` settle; reads are counted from the receiver's own `QR READ` counter.

| Defocus (blur radius) | Share of one module | Decoded symbols/s | Scans returning a symbol |
|---:|---:|---:|---|
| 0 px (sharp) | 0 | 10.0-11.5 | all phases |
| 2 px | 0.32 | 10.3-10.7 | yes |
| 2.5 px | 0.40 | 11.0 | yes |
| 3 px | 0.47 | 0.0 | 0 of ~40 per phase |
| 4 px | 0.63 | 0.0 | none |
| 8 px | 1.26 | 0.0 | none |

Two things follow. First, focus tolerance is generous right up to about `0.4` of a module and then decoding stops as a step, not a slope: zbar either locates all three finder patterns or returns nothing, so there is no half-rate regime. Second, a phone that is merely "a bit soft" still transfers at full speed, while a phone focused one module-width off transfers nothing. The `10-11 reads/s` ceiling is the synthetic `12 fps` capture, not the decoder.

An earlier draft of this document claimed `10.7` reads/s sharp versus `1.2` reads/s at `2 px` of defocus. That figure did not reproduce in five later phases on the same machine and is withdrawn; the `2 px` row above is the replacement measurement.

### Table 10: Reproducible Test & Browser E2E Verification (Current Working Tree, Node.js `v26.15.1`, Chrome `159`)
| Harness | Checks | What It Verifies |
|---|---:|---|
| `node tests/codec.test.js` | **47/47** | Framing, HMAC/AES, fountains, encrypted mid-stream loss, >35 rounds, `K>200` repair lists, manifest-ack cadence, lost-manifest retry, finalize refusal without manifest, `33 ms` rate floor |
| `node tests/qr_golden.js` | **54/54** | Optimized encoder matrices bit-identical to original commit across versions `1-40`, ECC `L/M/Q/H`, Byte/Alphanumeric/Numeric/multi-segment |
| `node tests/browser_qr.test.js` | **12/12** | Real `zbar.wasm` decodes in headless Chrome including 650 B Base45 frame, ECC modes, v35 QR, 2x1 grid, RGB channel extraction |
| `node tests/browser_receiver.test.js` | **6/6** | Synthetic 1280x720 camera -> 3-worker zbar pool -> receiver -> `/feedback` -> sender -> downloaded blob CRC-verified (`8192 B`, `~1.4 s`) |
| `node tests/browser_sender.test.js` | **8/8** | Sender file load/QR render, long-poll `since`/`wait=1000`, POST wake (`0 ms` measured), auto-adapt `75 -> 33 ms`, finish on `fileComplete`, no polls after finish, no page errors |
| `python tests/test_feedback.py` | **8/8** | Real `serve.py` long-poll integration: waiting, wake on POST, timeout returns latest, unknown session, stale prune of payload + revision |

---

## 4. Threats to Validity

1. **No real optics.** Table 8 and the browser E2E tests replace the camera with a canvas stream. They remove sensor noise, rolling shutter, auto-exposure hunting, print/screen moire and lens aberration. They verify decoder tolerance to blur and the real browser pipeline, not a physical phone camera.
2. **Timing is machine-state dependent.** The baseline encoder alternated between a fast and a roughly `2x` slower regime on an unchanged commit (Section 3, Table 6). The optimized encoder is `6x-18x` faster but still varies across runs (`13.4-16.9 ms` for a 12-code batch). Any single-run timing claim should be read as a sample from a range.
3. **Table 9 assumes `30.3 fps` camera + decoder throughput.** The encoder now sustains `>=59 fps`, but a phone camera capped at `20-25 fps`, low light, or slow zbar decoding will lower the achieved refresh rate; the adaptive controller steps back accordingly. Table 7 at `75 ms` is the conservative default.
4. **Erasure models are idealised.** Tables 2 and 3 use IID and Gilbert-Elliott loss over whole QR symbols. Real losses cluster around refocus events and partial occlusion, which the closed-loop mode handles differently from open-loop. The 10-trial closed-loop `50%` loss row also shows high variance (`409.0` frames vs `~381` mean over 50 trials).
5. **The poisoning experiment attacks the fountain layer, not the QR layer.** It assumes the attacker can present a well-formed QR code, which is the strongest form of the attack and the one the HMAC is designed for.
6. **Password entry is manual.** A human types the password once per transfer. The measurement above does not include that pause.
7. **Goodput excludes camera optics and real phone CPU.** The `6.16x` 30 fps gain is a protocol simulation over the real codec with the encoder ceiling actually measured; the end-to-end headless Chrome tests verify correctness and plumbing, not physical throughput.
