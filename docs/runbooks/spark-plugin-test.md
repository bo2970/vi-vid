# Runbook — first Spark run of the zero-key ViVid stack (brief 014)

For the operator driving the DGX Spark through BleKVM. Everything runs **on the Spark**;
nothing is exposed to the LAN. Record every EXPECTED vs SAW below in the handoff report.

**Before typing anything on the Spark: switch GNOME's input source to English.** A CJK source
transforms ASCII HID keystrokes (e.g. `nmcli device status` becomes kana garbage) above the HID
layer, so raw `/dev/hidg0` writes are affected too. Confirm with a harmless command first.

Do HID actions in one continuous macro; take a screenshot only at each boundary (state change or
branch). Never put the GDM password in a file, argv, screenshot caption or chat — take it from the
owner at runtime.

## 0. Prerequisites and stopping rules

- Repo/kit on the Spark at `~/vivid` (`scripts/spark-install.sh` must exist). If it is not there,
  get the kit there first (`scp` from the orchestrator, USB, or `git clone`); do not proceed on a
  guessed path.
- Stop and report immediately if: the Spark freezes (single 121.7 GiB pool — there is no clean
  OOM; the fix is a hard reboot), `free -h` shows < 16 GiB available with a clip pending, or any
  step fails the same way twice.
- The owner's password is entered at GDM only; never write it to a file or the runbook output.

| Step | Command / action | EXPECTED | If not |
| --- | --- | --- | --- |
| 1 | On the orchestrator: `./scripts/use-target.sh spark` then one capture frame | GDM or desktop visible, 1920×1080 | Re-seat the dongle / check the Pi's `setup-gadget.sh`; do not guess a click |
| 2 | Log in at GDM as `nvidia`, open a terminal (`Ctrl+Alt+T`), `cd ~/vivid && ls scripts/spark-install.sh` | file listed | Stop — wrong directory or code not copied |
| 3 | `scripts/spark-install.sh --dry-run` | prints every command, changes nothing; ~70 GB disk mentioned | Read the first failure line; stop |
| 4 | `scripts/spark-install.sh --yes` (or first `--yes --skip-llm-pull` if bandwidth is tight) | ComfyUI venv + PyTorch cu130, Ollama, Node 24, ffmpeg, two systemd **user** services, all on `127.0.0.1` | Record the exact failing command and its output; use `--uninstall` before a retry if partial state remains |
| 5 | `systemctl --user status vivid-comfyui vivid-server --no-pager` | both `active (running)` | `journalctl --user -u vivid-server -n 100`, `-u vivid-comfyui -n 100` |
| 6 | `curl -s http://127.0.0.1:8787/health` | `{"ok":true,"providers":["fal","pika","comfy"]}` | Check the server unit log; do not open port 8787 to the LAN |
| 7 | `curl -s http://127.0.0.1:8188/system_stats` | JSON with `vram_free` roughly 110–121 GiB | If far lower, another process holds the pool; stop |
| 8 | `ollama list` | `hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q3_K_XL` present | `ollama pull qwen4:35b-a3b-q4_K_M`, then put this id in 設定 → 文字 LLM Model. Record which was used |
| 9 | `ollama ps` | empty | A loaded model is fine here but must be empty before a render (step 14) |

## Extension (Chrome on the Spark)

| Step | Action | EXPECTED | If not |
| --- | --- | --- | --- |
| 10 | `chrome://extensions` → Developer mode → Load unpacked → `~/vivid/apps/extension` | ViVid card appears, no error badge | Screenshot the error badge; do not click through |
| 11 | Open the popup → ⚙ | LLM Base URL `http://127.0.0.1:11434/v1`, model id from step 8, **no key field**, note says no key needed; Server URL `http://127.0.0.1:8787` | If a key field shows, the base URL is not loopback |
| 12 | Click **全本機模式** | video key block gone, model-link block appears, 進階 shows `本機（ComfyUI）` / `wan2.2-ti2v-5b` / 5 s | Screenshot and report the wrong field |
| 13 | Paste `https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B` → **下載** | progress line with size/percent/speed/ETA; cancel button works; finishes with `wan2.2-ti2v-5b：已安裝，可以使用` | Record the exact error URL/status. Test **取消** once mid-download, then 下載 again — it must resume, not restart |

After step 13, record `ls -l` of the three weights under `~/vivid-stack/ComfyUI/models/...`:
expected byte sizes `9 999 658 848`, `1 409 400 960`, `6 735 906 897`.

## Storyboard tests (record each result, do not judge silently)

For each of the three texts below: paste into 抓出文本 → **製作影片** → record: plan or error,
scene count, elapsed seconds, refusal text present (yes/no, quote it), `free -h` peak.

1. Neutral paragraph or chapter (~300 characters).
2. Explicit passage — first with `18+ 段落處理 = 含蓄改編` (default), then repeat with
   `忠實呈現`. Record how many refusals and whether the plan is still usable.
3. Long chapter (~50 000 characters). Record whether Ollama truncated it (plan about the tail,
   missing the beginning) — the context default is 65 536 tokens and is UNMEASURED.

Stop if two of three produce no usable plan; report the prompt, reply and `ollama ps` output.

## Generation tests

| Step | Action | EXPECTED | If not |
| --- | --- | --- | --- |
| 14 | 快速單支, 5 s, local provider. `free -h` before, during, after; `ollama ps` during | Ollama shows **nothing** while the clip renders (LLM unloaded); memory stays above the guard; video finishes | `503 not started: the local LLM could not be unloaded` → check Ollama URL and `LLM_UNLOAD_URL`; never set it to `off` to dodge the problem without telling the owner |
| 15 | Short chapter end-to-end: plan → 開始生成 → wait → play/download | scenes run one at a time, stitched video plays, no blank frames | Record scene index, error text, and the server log |
| 16 | Note the real seconds per 5 s clip and `free -h` at peak | Used to replace the "≈ 14  minutes" estimate and to set `COMFY_MIN_FREE_GB` | Do not tune the guard below the observed peak + headroom |

## Failure capture checklist

- Exact error text shown in the popup (do not retype it from memory).
- `journalctl --user -u vivid-server -n 100 --no-pager`
- `journalctl --user -u vivid-comfyui -n 100 --no-pager`
- `ollama ps`, `free -h`, `curl -s http://127.0.0.1:8787/health`, one boundary screenshot.
- Rollback only if asked: `scripts/spark-install.sh --uninstall`; see its ROLLBACK banner for the
  manual part. `rm -rf ~/vivid-stack` deletes every downloaded model and clip.

## Known unverified items (first run is the test)

1. The installer has never run on Linux — every step is a first.
2. `hf.co/unsloth/...:UD-Q3_K_XL` may not pull in Ollama (2-part GGUF, `qwen4_moe`); fallback above.
3. HF file paths and byte sizes came from page metadata; a 404 names the URL in the error.
4. The ComfyUI workflow was never executed on real ComfyUI; 1280×704 / 30 steps / ~14 min are
   estimates. The memory guard's 32 GiB default is also unmeasured.
5. Ollama unload (`/api/ps` empty → memory actually back in the shared pool) is unverified.
6. Chrome layout and the 2-second download polling were checked with a stub DOM, not real Chrome
   on the Spark.
7. No uncensored model is pinned or recommended. For explicit source text, the owner chooses a
   model id and `mature: "off"`; content responsibility is the operator's.
