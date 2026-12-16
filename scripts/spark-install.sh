#!/usr/bin/env bash
# ViVid — one-shot installer for the zero-key local stack on an NVIDIA DGX Spark
# (Ubuntu, aarch64, GB10). Brief 014.
#
#   ╔══════════════════════════════════════════════════════════════════════════════╗
#   ║  UNTESTED ON REAL SPARK HARDWARE.                                            ║
#   ║  This script was written from public documentation (NVIDIA's DGX Spark       ║
#   ║  playbooks, the Ollama and Node.js docs) and checked with `bash -n` and its  ║
#   ║  own --dry-run on a Mac. It has never been run on a Spark. Read it first,    ║
#   ║  run it with --dry-run, and expect to fix a step or two on the first run.    ║
#   ╚══════════════════════════════════════════════════════════════════════════════╝
#
# What it brings up, all on this one machine, all on 127.0.0.1, with no API key anywhere:
#
#   1. system packages   ffmpeg (stitching), git, curl, python3-venv, xz-utils       [sudo apt]
#   2. Node.js 24        only if `node` >= 24 is not already on PATH                  [~/vivid-stack/node]
#   3. ComfyUI           NVIDIA's playbook: venv + PyTorch cu130 + ComfyUI v0.28.2    [~/vivid-stack]
#   4. Ollama            the local LLM server, 64k context, plus the scene-split model [sudo, official installer]
#   5. two user services ComfyUI on :8188 and the ViVid server on :8787               [systemd --user]
#
# What it does NOT do:
#   - It does not download the video model. That is done from the extension: 設定 →
#     全本機模式 → paste https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B → 下載 (about 18 GB).
#   - It does not open anything to the network. Nothing listens on 0.0.0.0.
#   - It does not install, pin or recommend any "uncensored" model. VIVID_LLM_MODEL is yours
#     to set; local open weights have no provider moderation, and what you generate with
#     them is your own legal and ethical responsibility.
#
# Usage:
#   scripts/spark-install.sh --dry-run        print every step and command, change nothing
#   scripts/spark-install.sh                  install (asks before it starts)
#   scripts/spark-install.sh --yes            install without asking
#   scripts/spark-install.sh --skip-llm-pull  everything but the ~31 GB LLM download
#   scripts/spark-install.sh --uninstall      roll back what this script set up (see ROLLBACK)
#
# Settings (environment variables):
#   VIVID_STACK_DIR   where ComfyUI, its venv and Node go          default: ~/vivid-stack
#   VIVID_LLM_MODEL   the Ollama model pulled for scene splitting  default: hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q3_K_XL
#   VIVID_LLM_CTX     Ollama's context window, in tokens           default: 65536
#   COMFY_TAG         the ComfyUI tag NVIDIA's playbook pins       default: v0.28.2
#   COMFY_MIN_FREE_GB free memory a clip needs before it starts    default: 32
#   VIVID_FORCE=1     go on despite a failed preflight check (wrong arch, little disk)
#
# EXPECTED DISK (estimates, not measured on a Spark) — about 70 GB in all:
#   ComfyUI + venv with PyTorch cu130   ~15 GB
#   video model (downloaded later)       18.1 GB   (three files; sizes read from Hugging Face)
#   scene-split LLM (3-bit GGUF)        ~31 GB     (the 4-bit Ollama tag is ~37 GB)
#   Node.js                              ~0.2 GB
#   clips written by ComfyUI             grows: ~/vivid-stack/ComfyUI/output/video
#   The preflight check asks for 80 GB free.
#
# EXPECTED MEMORY — the GB10 has ONE pool (about 121.7 GiB) for CPU and GPU, and it freezes
# instead of failing when the pool runs out:
#   scene splitting   the LLM holds roughly 25–35 GB while it is loaded (24.6 GB peak was
#                     measured for the 3-bit MLX build on a Mac; the GGUF on a Spark is NOT measured)
#   video             the server refuses to start a clip with less than COMFY_MIN_FREE_GB free
#   The ViVid server unloads the LLM (Ollama keep_alive: 0) before every local clip or batch,
#   and refuses to generate if it cannot. Do not run other large models while a chapter renders.
#
# ROLLBACK — `scripts/spark-install.sh --uninstall` does the first block; the rest is by hand,
# because other things on the machine may use them:
#   systemctl --user disable --now vivid-server.service vivid-comfyui.service
#   rm ~/.config/systemd/user/vivid-server.service ~/.config/systemd/user/vivid-comfyui.service
#   systemctl --user daemon-reload
#   sudo rm /etc/systemd/system/ollama.service.d/vivid.conf && sudo systemctl daemon-reload && sudo systemctl restart ollama
#   rm -rf ~/vivid-stack                       # ComfyUI, its venv, Node, AND every downloaded model and clip
#   --- by hand ---
#   ollama rm "$VIVID_LLM_MODEL"               # the scene-split model (~31 GB)
#   Ollama itself (NVIDIA's playbook): sudo systemctl stop ollama; sudo systemctl disable ollama;
#     sudo rm /usr/local/bin/ollama; sudo rm -rf /usr/share/ollama; sudo userdel ollama
#   sudo apt-get remove ffmpeg                 # only if nothing else wants it
#   The extension: chrome://extensions → remove ViVid.

set -euo pipefail

# ---- Settings -------------------------------------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VIVID_HOME="$(cd "$SCRIPT_DIR/.." && pwd)"
STACK_DIR="${VIVID_STACK_DIR:-$HOME/vivid-stack}"
LLM_MODEL="${VIVID_LLM_MODEL:-hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q3_K_XL}"
LLM_CTX="${VIVID_LLM_CTX:-65536}"
COMFY_TAG="${COMFY_TAG:-v0.28.2}"
MIN_FREE_GB="${COMFY_MIN_FREE_GB:-32}"
FORCE="${VIVID_FORCE:-0}"

NODE_MAJOR=24
NODE_DIST="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
COMFY_REPO="https://github.com/comfyanonymous/ComfyUI.git"
TORCH_INDEX="https://download.pytorch.org/whl/cu130"
OLLAMA_INSTALLER="https://ollama.com/install.sh"
NEED_DISK_GB=80

COMFY_DIR="$STACK_DIR/ComfyUI"
COMFY_VENV="$STACK_DIR/comfyui-env"
NODE_DIR="$STACK_DIR/node"
UNIT_DIR="$HOME/.config/systemd/user"
OLLAMA_DROPIN_DIR="/etc/systemd/system/ollama.service.d"
OLLAMA_DROPIN="$OLLAMA_DROPIN_DIR/vivid.conf"

DRY_RUN=0
ASSUME_YES=0
SKIP_LLM_PULL=0
UNINSTALL=0

# ---- Helpers --------------------------------------------------------------------------------------

say()  { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '    WARNING: %s\n' "$*" >&2; }
die()  { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

# Run a command — or, with --dry-run, only print it (quoted, so the line can be pasted into a shell).
run() {
  printf '    $'
  printf ' %q' "$@"
  printf '\n'
  if [ "$DRY_RUN" -eq 0 ]; then
    "$@"
  fi
}

# Write stdin to a file (through sudo when $2 is "sudo") — or, with --dry-run, print what would be written.
write_file() {
  local path="$1" how="${2:-}" content
  content="$(cat)"
  printf '    writing %s:\n' "$path"
  printf '%s\n' "$content" | sed 's/^/      | /'
  if [ "$DRY_RUN" -eq 0 ]; then
    if [ "$how" = "sudo" ]; then
      printf '%s\n' "$content" | sudo tee "$path" >/dev/null
    else
      printf '%s\n' "$content" > "$path"
    fi
  fi
}

# A preflight check failed: stop, unless VIVID_FORCE=1 (or this is only a dry run).
preflight_fail() {
  if [ "$FORCE" = "1" ] || [ "$DRY_RUN" -eq 1 ]; then
    warn "$* — continuing (dry run or VIVID_FORCE=1)"
  else
    die "$* (set VIVID_FORCE=1 to go on anyway)"
  fi
}

have() { command -v "$1" >/dev/null 2>&1; }

# The Node.js this stack runs on: one already on PATH that is new enough, else the one this script installs.
node_bin() {
  if have node && node -e "process.exit(Number(process.versions.node.split('.')[0]) >= ${NODE_MAJOR} ? 0 : 1)" 2>/dev/null; then
    command -v node
  else
    printf '%s\n' "$NODE_DIR/bin/node"
  fi
}

usage() {
  sed -n '2,/^set -euo pipefail$/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'
}

# ---- Arguments ------------------------------------------------------------------------------------

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    --skip-llm-pull) SKIP_LLM_PULL=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --help|-h) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
  shift
done

case "$STACK_DIR" in
  /*) ;;
  *) die "VIVID_STACK_DIR must be an absolute path (got: $STACK_DIR)" ;;
esac
case "$STACK_DIR" in
  /|"$HOME"|"$HOME/") die "VIVID_STACK_DIR must be a directory of its own, not $STACK_DIR" ;;
esac
case "$LLM_CTX" in
  ''|*[!0-9]*) die "VIVID_LLM_CTX must be a whole number of tokens (got: $LLM_CTX)" ;;
esac
if [ "$(id -u)" -eq 0 ]; then
  die "run this as your own user, not as root: the services are user services (sudo is asked for where it is needed)"
fi

confirm() {
  if [ "$ASSUME_YES" -eq 1 ] || [ "$DRY_RUN" -eq 1 ]; then
    return 0
  fi
  printf '\n%s [y/N] ' "$1"
  local answer
  read -r answer
  case "$answer" in
    y|Y|yes|YES) return 0 ;;
    *) return 1 ;;
  esac
}

# ---- Uninstall ------------------------------------------------------------------------------------

uninstall() {
  say "Rolling back what spark-install.sh set up"
  note "Ollama itself, the LLM model and the apt packages are left alone — see ROLLBACK in --help."
  if have systemctl; then
    run systemctl --user disable --now vivid-server.service vivid-comfyui.service || true
  fi
  run rm -f "$UNIT_DIR/vivid-server.service" "$UNIT_DIR/vivid-comfyui.service"
  if have systemctl; then
    run systemctl --user daemon-reload || true
  fi
  if [ -e "$OLLAMA_DROPIN" ] || [ "$DRY_RUN" -eq 1 ]; then
    run sudo rm -f "$OLLAMA_DROPIN"
    run sudo systemctl daemon-reload
    run sudo systemctl restart ollama || true
  fi
  if [ -d "$STACK_DIR" ] || [ "$DRY_RUN" -eq 1 ]; then
    if confirm "Delete $STACK_DIR — ComfyUI, its Python environment, Node, AND every downloaded model and generated clip?"; then
      run rm -rf "$STACK_DIR"
    else
      note "kept $STACK_DIR"
    fi
  fi
  say "Done. Still installed: Ollama, the model '$LLM_MODEL' (ollama rm …), ffmpeg."
}

if [ "$UNINSTALL" -eq 1 ]; then
  uninstall
  exit 0
fi

# ---- 0. Preflight ---------------------------------------------------------------------------------

say "ViVid local stack for DGX Spark — UNTESTED on real hardware; read the header of this script first"
[ "$DRY_RUN" -eq 1 ] && note "DRY RUN: nothing below is executed."
note "repo:       $VIVID_HOME"
note "stack dir:  $STACK_DIR"
note "LLM model:  $LLM_MODEL   (context $LLM_CTX tokens)"
note "ComfyUI:    $COMFY_TAG"

say "0/5 Preflight"
[ -f "$VIVID_HOME/apps/server/src/main.ts" ] || die "cannot find the ViVid server next to this script ($VIVID_HOME/apps/server/src/main.ts)"
[ "$(uname -s)" = "Linux" ] || preflight_fail "this is $(uname -s), not Linux"
[ "$(uname -m)" = "aarch64" ] || preflight_fail "this is $(uname -m), not aarch64 (the Node tarball and the PyTorch wheels below are arm64/CUDA 13)"
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  [ "${ID:-}" = "ubuntu" ] || warn "this is ${PRETTY_NAME:-not Ubuntu}; the apt steps assume Ubuntu (DGX OS)"
fi
have nvidia-smi || preflight_fail "nvidia-smi not found — is this a DGX Spark with its NVIDIA drivers?"
have sudo || preflight_fail "sudo not found (needed for apt, Ollama and its systemd setting)"
have systemctl || preflight_fail "systemctl not found (the services are systemd user services)"

# Free disk where the stack goes: everything, including the models downloaded later, lands there.
disk_base="$STACK_DIR"
while [ ! -d "$disk_base" ]; do disk_base="$(dirname "$disk_base")"; done
free_gb="$(df -Pk "$disk_base" | awk 'NR==2 { printf "%d", $4 / 1048576 }')"
note "free disk under $disk_base: ${free_gb} GB (about 70 GB is used in the end; ${NEED_DISK_GB} GB asked for)"
[ "$free_gb" -ge "$NEED_DISK_GB" ] || preflight_fail "only ${free_gb} GB free under $disk_base; ${NEED_DISK_GB} GB wanted"

if [ -r /proc/meminfo ]; then
  mem_gb="$(awk '/^MemTotal:/ { printf "%d", $2 / 1048576 }' /proc/meminfo)"
  note "memory: ${mem_gb} GiB total (a DGX Spark reports about 121)"
  [ "$mem_gb" -ge 100 ] || warn "less memory than a DGX Spark: lower COMFY_MIN_FREE_GB and pick a smaller LLM, or expect refusals"
fi

confirm "Install into $STACK_DIR (sudo will be asked for apt, Ollama and one systemd file)?" || die "stopped — nothing was changed"

# ---- 1. System packages ---------------------------------------------------------------------------

say "1/5 System packages (ffmpeg, git, curl, python3-venv, xz-utils)"
run sudo apt-get update
run sudo apt-get install -y ffmpeg git curl ca-certificates python3 python3-venv python3-pip xz-utils
run mkdir -p "$STACK_DIR"

# ---- 2. Node.js -----------------------------------------------------------------------------------

say "2/5 Node.js ${NODE_MAJOR} (runs the ViVid server's TypeScript directly)"
if [ "$(node_bin)" != "$NODE_DIR/bin/node" ]; then
  note "found $(node_bin) ($(node --version)) — using it"
elif [ -x "$NODE_DIR/bin/node" ]; then
  note "already installed: $NODE_DIR/bin/node ($("$NODE_DIR/bin/node" --version))"
else
  # The official arm64 tarball, checked against the published SHA-256 list before it is unpacked.
  node_tmp="$STACK_DIR/.node-download"
  run mkdir -p "$node_tmp" "$NODE_DIR"
  run curl -fsSL -o "$node_tmp/SHASUMS256.txt" "$NODE_DIST/SHASUMS256.txt"
  if [ "$DRY_RUN" -eq 1 ]; then
    node_tarball="node-v${NODE_MAJOR}.X.Y-linux-arm64.tar.xz"
    note "(the exact file name is read from SHASUMS256.txt at run time)"
  else
    # `|| true`: with pipefail a grep that finds nothing would end the script before the message below.
    node_tarball="$(grep -o "node-v${NODE_MAJOR}\.[0-9.]*-linux-arm64\.tar\.xz" "$node_tmp/SHASUMS256.txt" | head -n 1 || true)"
    [ -n "$node_tarball" ] || die "no linux-arm64 tarball listed in $NODE_DIST/SHASUMS256.txt"
  fi
  run curl -fSL -o "$node_tmp/$node_tarball" "$NODE_DIST/$node_tarball"
  printf '    $ (cd %s && grep " %s$" SHASUMS256.txt | sha256sum -c -)\n' "$node_tmp" "$node_tarball"
  if [ "$DRY_RUN" -eq 0 ]; then
    (cd "$node_tmp" && grep " $node_tarball\$" SHASUMS256.txt | sha256sum -c -) || die "the Node.js download does not match its published checksum"
  fi
  run tar -xJf "$node_tmp/$node_tarball" -C "$NODE_DIR" --strip-components=1
  run rm -rf "$node_tmp"
fi
NODE_BIN="$(node_bin)"

# ---- 3. ComfyUI -----------------------------------------------------------------------------------

say "3/5 ComfyUI $COMFY_TAG — NVIDIA's DGX Spark playbook (nvidia/comfy-ui): venv, PyTorch for CUDA 13, ComfyUI"
if [ -x "$COMFY_VENV/bin/python" ]; then
  note "venv exists: $COMFY_VENV"
else
  run python3 -m venv "$COMFY_VENV"
fi
run "$COMFY_VENV/bin/pip" install torch torchvision --index-url "$TORCH_INDEX"
if [ -d "$COMFY_DIR/.git" ]; then
  note "ComfyUI is already cloned: $COMFY_DIR (left at whatever version it is on)"
else
  run git clone --branch "$COMFY_TAG" "$COMFY_REPO" "$COMFY_DIR"
fi
run "$COMFY_VENV/bin/pip" install -r "$COMFY_DIR/requirements.txt"
note "check that PyTorch sees the GPU:"
run "$COMFY_VENV/bin/python" -c "import torch; print('cuda available:', torch.cuda.is_available(), 'cuda', torch.version.cuda)"

# ---- 4. Ollama + the scene-split model ------------------------------------------------------------

say "4/5 Ollama (local LLM server on 127.0.0.1:11434) with a ${LLM_CTX}-token context"
if have ollama; then
  note "already installed: $(command -v ollama)"
else
  # Ollama's official installer, saved to a file first so what runs is what was downloaded in full.
  if [ "$DRY_RUN" -eq 1 ]; then
    ollama_tmp="/tmp/ollama-install.sh" # a dry run creates nothing, not even a temp file
  else
    ollama_tmp="$(mktemp)"
  fi
  run curl -fsSL -o "$ollama_tmp" "$OLLAMA_INSTALLER"
  run sh "$ollama_tmp"
  run rm -f "$ollama_tmp"
fi
# Ollama's default context is 4096 tokens and the OpenAI-compatible endpoint cannot raise it per
# request: without this a chapter is silently cut to its last few paragraphs before the model sees it.
# 65536 is sized for the extension's longest grab, 50 000 characters: Chinese text runs at very
# roughly one token per character (an ESTIMATE — not measured with this model), which 32768 would
# not hold. A larger context costs memory while the LLM is loaded (also not measured).
run sudo mkdir -p "$OLLAMA_DROPIN_DIR"
write_file "$OLLAMA_DROPIN" sudo <<EOF
# Written by ViVid's scripts/spark-install.sh. Remove this file to go back to Ollama's defaults.
[Service]
Environment="OLLAMA_CONTEXT_LENGTH=${LLM_CTX}"
EOF
run sudo systemctl daemon-reload
run sudo systemctl enable --now ollama
run sudo systemctl restart ollama

# The restart returns before Ollama listens: wait for it, so a refused connection is not
# mistaken for a model that cannot be pulled.
ollama_up=1
printf '    $ ollama list   # repeated for up to 60 s, until the server answers\n'
if [ "$DRY_RUN" -eq 0 ]; then
  ollama_up=0
  for _ in $(seq 1 60); do
    if ollama list >/dev/null 2>&1; then
      ollama_up=1
      break
    fi
    sleep 1
  done
fi

if [ "$SKIP_LLM_PULL" -eq 1 ]; then
  note "skipping the model download (--skip-llm-pull). Later: ollama pull $LLM_MODEL"
elif [ "$ollama_up" -eq 0 ]; then
  warn "Ollama did not answer within 60 s of its restart — the model was not pulled; the rest of the install continues."
  warn "Look at:  systemctl status ollama   and   journalctl -u ollama -n 50"
  warn "Then:     ollama pull $LLM_MODEL"
else
  note "pulling the scene-split model — about 31 GB for the default; this takes a while"
  printf '    $ ollama pull %s\n' "$LLM_MODEL"
  if [ "$DRY_RUN" -eq 0 ] && ! ollama pull "$LLM_MODEL"; then
    warn "could not pull $LLM_MODEL — the rest of the install continues."
    warn "The default is a 3-bit GGUF pulled from Hugging Face and was NOT verified to load in Ollama."
    warn "Ollama's own library has the same model at 4 bits (~37 GB):  ollama pull qwen4:35b-a3b-q4_K_M"
    warn "Then put that id into the extension: 設定 → 文字 LLM Model."
  fi
fi

# ---- 5. Services ----------------------------------------------------------------------------------

say "5/5 User services: ComfyUI on 127.0.0.1:8188, ViVid server on 127.0.0.1:8787"
run mkdir -p "$UNIT_DIR"
write_file "$UNIT_DIR/vivid-comfyui.service" <<EOF
# Written by ViVid's scripts/spark-install.sh.
[Unit]
Description=ComfyUI for ViVid (127.0.0.1:8188)

[Service]
WorkingDirectory=$COMFY_DIR
ExecStart=$COMFY_VENV/bin/python main.py --listen 127.0.0.1 --port 8188
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
write_file "$UNIT_DIR/vivid-server.service" <<EOF
# Written by ViVid's scripts/spark-install.sh.
[Unit]
Description=ViVid server (127.0.0.1:8787)
After=vivid-comfyui.service

[Service]
WorkingDirectory=$VIVID_HOME
Environment=HOST=127.0.0.1
Environment=PORT=8787
Environment=COMFY_BASE_URL=http://127.0.0.1:8188
Environment=COMFY_MODELS_DIR=$COMFY_DIR/models
Environment=COMFY_MIN_FREE_GB=$MIN_FREE_GB
Environment=LLM_UNLOAD_URL=http://127.0.0.1:11434
ExecStart=$NODE_BIN apps/server/src/main.ts
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
run systemctl --user daemon-reload
run systemctl --user enable --now vivid-comfyui.service vivid-server.service

# ---- Check ----------------------------------------------------------------------------------------

say "Checking (ComfyUI can take a minute to come up the first time)"
check() {
  local name="$1" url="$2" tries=0
  printf '    %s  %s ... ' "$name" "$url"
  if [ "$DRY_RUN" -eq 1 ]; then
    printf 'skipped (dry run)\n'
    return 0
  fi
  while [ "$tries" -lt 30 ]; do
    if curl -fsS -o /dev/null --max-time 5 "$url"; then
      printf 'ok\n'
      return 0
    fi
    tries=$((tries + 1))
    sleep 2
  done
  printf 'NOT ANSWERING\n'
  return 1
}
failed=0
check "Ollama " "http://127.0.0.1:11434/api/version" || failed=1
check "ComfyUI" "http://127.0.0.1:8188/system_stats" || failed=1
check "ViVid  " "http://127.0.0.1:8787/health" || failed=1
check "models " "http://127.0.0.1:8787/models" || failed=1
if [ "$failed" -ne 0 ]; then
  warn "something is not answering. Look at:"
  warn "  journalctl --user -u vivid-comfyui.service -n 50"
  warn "  journalctl --user -u vivid-server.service -n 50"
  warn "  journalctl -u ollama -n 50"
fi

say "Next"
cat <<EOF
    1. In Chrome on this machine: chrome://extensions → Developer mode → Load unpacked →
       $VIVID_HOME/apps/extension
    2. ViVid → ⚙ 設定 → 全本機模式  (no API key is asked for anywhere).
    3. Paste  https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B  under 本機影片模型 → 下載
       (about 18 GB; progress and time left are shown; 取消 stops it, 下載 continues it).
    4. Tick 快速單支 and make ONE clip first. Watch memory meanwhile:  free -h
    5. Then a chapter: 抓取全章 → 製作影片 → check the plan → 開始生成.

    The services stop when you log out. To keep them running:  sudo loginctl enable-linger $USER
    Logs:      journalctl --user -u vivid-server.service -f
    Roll back: $0 --uninstall
EOF
[ "$failed" -eq 0 ] || exit 1
