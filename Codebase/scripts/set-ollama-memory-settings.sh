#!/usr/bin/env bash
#
# set-ollama-memory-settings.sh
#
# Configures Ollama, server-wide, for a memory-constrained Linux VM:
#   - OLLAMA_MAX_LOADED_MODELS=1   only one model resident at a time
#   - OLLAMA_KV_CACHE_TYPE=q8_0    8-bit KV cache (smaller memory footprint)
#   - OLLAMA_FLASH_ATTENTION=1     force flash attention on (harmless if
#                                  already auto-enabled on your hardware)
#   - OLLAMA_KEEP_ALIVE=-1         once a model loads, keep it loaded
#                                  indefinitely rather than unloading it
#                                  after the usual idle timeout -- "-1"
#                                  is Ollama's own syntax for "forever"
#                                  (same value the keep_alive API field
#                                  accepts), not a value this script
#                                  invented.
#
# Does this the one way that actually sticks for a systemd-managed
# Ollama install: a systemd drop-in override file, applied via
# `systemctl daemon-reload` + `systemctl restart`. A plain shell
# `export`, or an edit to ~/.bashrc, does NOT reach a systemd service --
# that only affects a manually-run `ollama serve` in a terminal. See
# the drop-in file this script writes below for exactly what's
# persisted; it survives Ollama upgrades, since upgrades only replace
# Ollama's own unit file, never anything under its .d/ override
# directory.
#
# Safe to re-run: it always writes the same file to the same path, so
# running this again (e.g. after changing a value below) just replaces
# it and reloads, rather than piling up duplicate settings.
#
# Usage:
#   sudo ./set-ollama-memory-settings.sh
#   sudo ./set-ollama-memory-settings.sh ollama.service   # override auto-detect

set -euo pipefail

# ---- Values -- edit these if you want different settings -----------
MAX_LOADED_MODELS="1"
KV_CACHE_TYPE="q8_0"
FLASH_ATTENTION="1"
KEEP_ALIVE="-1"
# ----------------------------------------------------------------------

if [[ "${EUID}" -ne 0 ]]; then
  echo "This needs to write to /etc/systemd/system, so run it as root:" >&2
  echo "  sudo $0" >&2
  exit 1
fi

# ---- Find the actual systemd unit name ------------------------------
#
# Usually "ollama.service" (the official install script). Some setups
# install Ollama via snap instead, where the real unit name looks like
# "snap.ollama.ollama.service" or similar -- systemctl status ollama
# would report "not found" in that case even though Ollama is running.
# Pass the unit name explicitly as this script's one argument if
# auto-detection below doesn't find the right one for your system.
if [[ "${1:-}" != "" ]]; then
  UNIT="$1"
elif systemctl list-units --type=service --all --no-legend 2>/dev/null | awk '{print $1}' | grep -qx "ollama.service"; then
  UNIT="ollama.service"
else
  UNIT="$(systemctl list-units --type=service --all --no-legend 2>/dev/null | awk '{print $1}' | grep -i 'ollama' | head -n1 || true)"
fi

if [[ -z "${UNIT:-}" ]]; then
  echo "Could not find an Ollama systemd service automatically." >&2
  echo "Check 'systemctl status ollama' or 'snap services' yourself to find" >&2
  echo "the real unit name, then re-run this script with it as an argument:" >&2
  echo "  sudo $0 <unit-name>" >&2
  exit 1
fi

echo "Using systemd unit: ${UNIT}"

# ---- Write the override ----------------------------------------------
#
# Writing directly under /etc/systemd/system/<unit>.d/ works regardless
# of where the unit file itself actually lives (a plain install under
# /etc/systemd/system, or a snap-generated one elsewhere) -- systemd
# always merges drop-ins from this path by unit name, which is also
# exactly what `systemctl edit <unit>` does under the hood.
DROPIN_DIR="/etc/systemd/system/${UNIT}.d"
DROPIN_FILE="${DROPIN_DIR}/memory-settings.conf"

mkdir -p "${DROPIN_DIR}"
cat > "${DROPIN_FILE}" <<EOF
# Written by set-ollama-memory-settings.sh -- safe to edit by hand or
# re-run that script to regenerate this file.
[Service]
Environment="OLLAMA_MAX_LOADED_MODELS=${MAX_LOADED_MODELS}"
Environment="OLLAMA_KV_CACHE_TYPE=${KV_CACHE_TYPE}"
Environment="OLLAMA_FLASH_ATTENTION=${FLASH_ATTENTION}"
Environment="OLLAMA_KEEP_ALIVE=${KEEP_ALIVE}"
EOF

echo "Wrote ${DROPIN_FILE}:"
sed 's/^/  /' "${DROPIN_FILE}"

# ---- Reload and restart ----------------------------------------------
echo "Reloading systemd and restarting ${UNIT} ..."
systemctl daemon-reload
systemctl restart "${UNIT}"

# Give it a moment to come up before checking.
sleep 2

if ! systemctl is-active --quiet "${UNIT}"; then
  echo "Warning: ${UNIT} does not look active after restart -- check 'systemctl status ${UNIT}'." >&2
  exit 1
fi

echo
echo "${UNIT} restarted and is active."
echo
echo "Confirming the settings it booted with (from journalctl):"
journalctl -u "${UNIT}" -b --no-pager 2>/dev/null | grep -i "server config" | tail -n1 || \
  echo "(No 'server config' line found yet -- it may log that on the first request rather than at startup on your Ollama version; this is informational, not a failure.)"

echo
echo "Done. These settings persist across reboots and Ollama upgrades --"
echo "only removing ${DROPIN_FILE} (and reloading/restarting again) undoes them."
