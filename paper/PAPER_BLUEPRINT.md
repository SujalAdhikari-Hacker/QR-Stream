# QR-Stream: Authenticated, Rateless Screen-to-Camera Air-Gapped Data Transfer

> **Paper Blueprint & Quantitative Evaluation Report**
> Generated from `codec.js`, `vendor/qrcode.js`, `tests/benchmark_paper.js`, `tests/plot_paper.py` (`paper/results.json`) and `receiver.html` on Node.js `v24.15.0` (`win32 x64`).
> **Scope note:** Experiments 1-4 and 6 evaluate the real `codec.js` encoder/decoder over simulated erasure, poisoning and feedback channels, so they exclude camera optics and phone decode latency. Experiment 5 and the Base45/Base64 comparison report directly measured Node.js timings. Table 8 is the only measurement that runs the real receiver UI against a camera substitute.

---

## 1. Positioning & Verified Protocol Properties

**Working title:** *QR-Stream: Resilient and Authenticated Rateless Optical Data Transfer Across Air-Gapped Devices*

1. **Per-Frame Cryptographic Authentication (`VER_AUTH = 0x85`):** Unauthenticated CRC-32 fountain rounds fail silently or stall under adversarial optical injection: at `20%` forged-frame injection (`50 KB`, `650 B` blocks, `5%` channel loss), the CRC-32 baseline suffers **256.9 corrupted rounds per transfer** and **0% completion**. Appending an **8-byte (64-bit) truncated HMAC-SHA256** tag per frame (`1.19%` wire overhead on a `670 B` block frame, verified in **4.5-14.6 us** in Node.js) reduces corrupted rounds to **0.0** and maintains **100% completion** across `0%-20%` injection.
2. **Encrypted Metadata Manifest (`T_FILE_ENC = 0x05`):** When a password is set, `codec.js` derives a 256-bit master secret via PBKDF2-HMAC-SHA256 (`600,000` iterations, 128-bit CSPRNG salt), performs domain-separated HMAC-SHA256 key derivation into `aesKey` (`'qr-stream-aes-v5'`) and `macKey` (`'qr-stream-mac-v5'`), and encrypts both the file payload and manifest metadata (`origSize`, `payloadCrc`, `name`, `mime`) with AES-256-GCM.
3. **Authentication Before Decoding, Not After:** the encrypted manifest carries the KDF salt, so the receiver asks for the password as soon as it reads that manifest, derives the MAC key, proves it by opening the AES-GCM `encMeta` field, and only then accepts block frames. Until the key exists the receiver discards every frame it sees. A wrong password fails the GCM tag, and a forged manifest cannot produce a MAC key that any real frame will verify. The receiver therefore never mixes unauthenticated fountain symbols into a round, which is the failure mode the CRC-32 baseline suffers in Table 4.
4. **True Air-Gap (Open-Loop) vs. Hybrid Closed-Loop Recovery:** Combining systematic-first emission, hybrid parity degrees (`2/3` medium-dense `ceil(0.25*K)` + `1/3` Robust Soliton `C=0.03, delta=0.5`), and bit-packed **GF(2) Gaussian elimination** yields **1.078x-1.104x** symbol overhead in network-free open-loop mode across `10%-50%` IID loss - cutting required frames by **51.7%** at `50%` loss (`387.7` vs `802.6` frames) compared to peeling-only LT decoding. With Wi-Fi `/feedback`, closed-loop targeted tail repair reduces symbol overhead to **1.000x-1.044x**.
5. **Spatial & Experimental Color Multiplexing with Real Encoder Accounting:** Current `sender.html` defaults use `2x1` Monochrome (`650 B`, `ECC L`, `75 ms` = `13.33 fps`), fitting each `670 B` frame into QR v18 (`89x89` modules). Measuring `vendor/qrcode.js` shows single-threaded QR matrix generation for the default mode at `16.9-40.2 ms` per batch (inside the `75 ms` budget), whereas 6-QR (`2x1 RGB`: `53.2-123.3 ms`, `8.1-18.8 fps` ceiling) and 12-QR (`2x2 RGB`: `102.0-203.4 ms`, `4.9-9.8 fps` ceiling) straddle or exceed `75 ms` depending on machine state.

---

## 2. System Architecture (Matching Current Implementation)

- **Pipeline:** Optional zlib/deflate compression (`flags |= 1`, auto-skipped on pre-compressed extensions or an incompressible 16 KB sample) -> optional PBKDF2-HMAC-SHA256 (`600k`) + HMAC-SHA256 key separation + AES-256-GCM (`flags |= 6`) -> **96 KB rounds** (`256 KB` rounds for payloads `> 4 MB`, up to `1,024` rounds via `doneRounds[]` + 30-bit `doneMask`) -> systematic + hybrid LT fountain -> CRC-32 + optional 8-byte HMAC-SHA256 (`VER_AUTH = 0x85`) -> Base45 (RFC 9285) + QR Alphanumeric mode.
- **Sender (`sender.html`):** Defaults to `2x1 Mono`, `650 B`, `ECC L`, `75 ms`. Renders into a reusable 32-bit `Uint32Array` `ImageData` buffer with a single-slot pre-rendered backbuffer (`schedulePreRender`). Runs a hysteresis multiplicative `RateController` (`1.4x` step, `40-180 ms` bounds: slows after `3` polls `< 0.72` delivery ratio, speeds up after `2` polls `> 0.90`). Feedback polls are serialised, so a slow reply cannot reorder round state. In open-loop mode the sender stops after two passes of `expectedFrames()` instead of looping forever.
- **Receiver (`receiver.html`):** Uses `BarcodeDetector(<video>)` zero-copy hardware decoding when supported, backed by a 3-worker QR-only `zbar.wasm` pool (`maxInFlight = 1`, `requestAnimationFrame`-paced loop, periodic RGB probe only after `12` empty scans). Focus lock and the zoom stepper use `ImageCapture` constraints where the browser exposes them.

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
| 0% | 173.0 fr (1.000x) | 173.0 fr (1.000x) | 165.0 fr (1.000x) | 0.0% |
| 10% | 211.2 fr (1.092x) | 208.2 fr (1.080x) | 186.4 fr (1.025x) | 1.4% |
| 20% | 288.7 fr (1.234x) | 240.6 fr (1.104x) | 209.4 fr (1.016x) | 16.7% |
| 30% | 403.9 fr (1.479x) | 268.4 fr (1.078x) | 238.4 fr (1.024x) | 33.5% |
| 40% | 538.9 fr (1.742x) | 323.6 fr (1.097x) | 285.3 fr (1.032x) | 40.0% |
| 50% | 802.6 fr (2.163x) | 387.7 fr (1.099x) | 357.2 fr (1.044x) | **51.7%** |

![Frames vs Optical Loss](figures/fig1_frames_vs_loss.png)

### Table 3: Simulated Bursty Channel (Gilbert-Elliott Model, `100 KB`, `650 B`, `ECC L`, 10 trials/cell)
| Mean Loss Rate | Open-Loop (Hybrid + Gauss) | Closed-Loop (Feedback) | Completion Rate |
|---:|---:|---:|---:|
| 10% | 211.9 fr (1.093x) | 184.3 fr (1.006x) | 100% |
| 20% | 248.2 fr (1.094x) | 214.6 fr (1.020x) | 100% |
| 30% | 264.6 fr (1.111x) | 224.6 fr (1.018x) | 100% |
| 40% | 296.6 fr (1.103x) | 254.4 fr (1.029x) | 100% |

### Table 4: Simulated Adversarial Frame Poisoning (`50 KB`, `650 B`, `ECC L`, 5% loss, 10 trials/cell)
| Injection Rate | CRC-32 Completion | CRC-32 Corrupt Rounds/Tx | HMAC-SHA256 Completion | HMAC-SHA256 Corrupt Rounds/Tx | Forged Frames Rejected/Tx |
|---:|---:|---:|---:|---:|---:|
| 0% | 100% | 0.0 | 100% | 0.0 | 0.0 |
| 1% | 100% | 0.7 | 100% | 0.0 | 1.0 |
| 5% | 100% | 5.3 | 100% | 0.0 | 4.8 |
| 10% | 100% | 101.1 | 100% | 0.0 | 8.4 |
| **20%** | **0%** | **256.9** | **100%** | **0.0** | **17.5** |

![Adversarial Frame-Poisoning Attack](figures/fig2_poisoning_attack.png)

### Table 5: Simulated Dynamic Channel Adaptation (30s Trace, `2x1 Mono 650 B`, 10s-20s Defocus Burst)
| Policy | Delivery Ratio (Decoded / Sent) | Simulated Goodput |
|---|---:|---:|
| Fixed Default (`75 ms` / `13.33 fps`) | 0.708 (`283 / 400` refreshes) | 11.98 KB/s |
| **Multiplicative `RateController` (`1.4x` step, `40-180 ms`)** | **0.723** | **14.94 KB/s** |

![Dynamic Rate Adaptation](figures/fig3_aimd_adaptation.png)

### Table 6: Measured Cryptographic, GF(2), and QR Matrix Encode Benchmarks (Node.js `v24.15.0`, current run)
| File Size | PBKDF2 (600k) + AES-256-GCM Init | Frame Gen + HMAC-SHA256 | Frame Verify HMAC-SHA256 | Base45 Decode |
|---:|---:|---:|---:|---:|
| 10 KB | 174.8 ms | 28.9 us | 11.8 us | 2.6 us |
| 100 KB | 172.9 ms | 29.3 us | 13.3 us | 1.9 us |
| 500 KB | 177.3 ms | 30.1 us | 14.6 us | 2.4 us |
| 1,024 KB | 175.8 ms | 31.9 us | 12.9 us | 2.0 us |

These are single-run figures because the same commit on the same laptop does not reproduce them. Four runs of `tests/benchmark_paper.js` gave a `2`-code QR batch of `16.9 / 29.6 / 16.9 / 40.2 ms` and a `12`-code batch of `102.0 / 208.6 / 102.0 / 203.4 ms` - an alternating fast/slow pattern that follows CPU state, not code changes. HMAC verification ranged `4.5-14.6 us` and GF(2) decoding at `K=200` ranged `10.6-28.2 ms`. Quote these as ranges; any single number in this table is one sample.

**Measured GF(2) Peeling + Sparse Gaussian Decode Latency vs. `K` (`650 B` blocks, current run):**
`K=32`: **0.66 ms** | `K=64`: **2.37 ms** | `K=100`: **7.00 ms** | `K=150`: **18.40 ms** | `K=200`: **26.24 ms**

**Measured `vendor/qrcode.js` Batch Encode Latency (Alphanumeric mode, current run):**
- `1x1 Mono (500B, M)` - QR v18 (`89x89`): **18.25 ms** (`54.8 fps` ceiling)
- `1x1 Mono (650B, L)` - QR v18 (`89x89`): **20.64 ms** (`48.5 fps` ceiling)
- `2x1 Mono (650B, L)` *(default)* - QR v18 (`89x89`): **40.17 ms** (`24.9 fps` ceiling)
- `2x2 Mono (650B, L)` - QR v18 (`89x89`): **71.93 ms** (`13.9 fps` ceiling)
- `2x1 RGB (650B, L)` - QR v18 (`89x89`): **123.27 ms** (`8.1 fps` ceiling)
- `2x2 RGB (650B, L)` - QR v18 (`89x89`): **203.37 ms** (`4.9 fps` ceiling)

The slow run also shows the encoder ceiling: at `203 ms` per 12-code batch the `2x2 RGB` mode cannot fill a `75 ms` frame slot on one thread. Earlier runs measured `35.2-101.9 ms` for the same batches. All colour-mode figures are therefore reported as ranges.

![GF(2) and QR Encode Latency](figures/fig4_gf2_latency.png)

### Table 7: Simulated Protocol Goodput & Multi-MB Scaling (5% Per-QR Loss, Encode-Capped; Excludes Camera Optics)
| Configuration | File Size | Refreshes | Effective FPS | Symbol Overhead | Simulated Time | Simulated Goodput | Byte-Verified |
|---|---:|---:|---:|---:|---:|---:|---|
| `1x1 Mono (500B, M, 10fps)` | 1 MB | 2,286 | 10.00 fps | 1.001x | 228.60 s | 4.48 KB/s | Yes |
| `1x1 Mono (650B, L, 75ms)` | 1 MB | 1,764 | 13.33 fps | 1.005x | 132.33 s | 7.74 KB/s | Yes |
| **`2x1 Mono (650B, L, 75ms)` *(default)*** | **1 MB** | **884** | **13.33 fps** | **1.005x** | **66.32 s** | **15.44 KB/s** | **Yes** |
| `2x2 Mono (650B, L, 75ms)` | 1 MB | 450 | 13.33 fps | 1.002x | 33.76 s | 30.33 KB/s | Yes |
| `2x1 RGB (650B, L, 75ms)` | 1 MB | 574 | 8.11 fps | 1.011x | 37.24 s | 27.50 KB/s | Yes |
| `2x2 RGB (650B, L, 75ms)` | 1 MB | 320 | 4.92 fps | 1.015x | 32.11 s | 31.89 KB/s | Yes |
| `2x1 Mono` Scaling | 0.25 MB (3 rounds) | 224 | 13.33 fps | 1.000x | 16.80 s | 15.23 KB/s | Yes |
| `2x1 Mono` Scaling | 3 MB (32 rounds) | 2,675 | 13.33 fps | 1.006x | 200.68 s | 15.31 KB/s | Yes |
| `2x1 Mono` Scaling | 5 MB (20 rounds) | 4,390 | 13.33 fps | 1.000x | 329.33 s | 15.55 KB/s | Yes |

Colour modes are encode-capped: their measured ceiling is `8.1-18.8 fps` (`2x1`) and `4.9-9.8 fps` (`2x2`), which is why the extra spatial channels do not always beat monochrome. Across four runs the same rows produced `27.5-45.2 KB/s` for `2x1 RGB` and `31.0-63.6 KB/s` for `2x2 RGB`; the fast runs are the ones where the encoder kept up.

![Protocol Goodput and Scaling](figures/fig5_throughput_multiplexing.png)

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

---

## 4. Threats to Validity

1. **No real optics.** Table 8 replaces the camera with a canvas stream. It removes sensor noise, rolling shutter, auto-exposure hunting, print/screen moire and lens aberration. It measures decoder tolerance to blur only.
2. **Timing is machine-state dependent.** The benchmark alternates between a fast and a roughly `2x` slower regime on an unchanged commit (Section 3, Table 6). Any single-run timing claim in this project should be read as a sample from a range that wide.
3. **Goodput tables assume the encoder keeps up.** Table 7 caps each configuration at its measured encode ceiling, which is the binding constraint for every colour mode and for `2x2` monochrome.
4. **Erasure models are idealised.** Tables 2 and 3 use IID and Gilbert-Elliott loss over whole QR symbols. Real losses cluster around refocus events and partial occlusion, which the closed-loop mode handles differently from open-loop.
5. **The poisoning experiment attacks the fountain layer, not the QR layer.** It assumes the attacker can present a well-formed QR code, which is the strongest form of the attack and the one the HMAC is designed for.
6. **Password entry is manual.** A human types the password once per transfer. The measurement above does not include that pause.
