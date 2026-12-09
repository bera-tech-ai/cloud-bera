#!/bin/bash
# Bera AI TEST instance boot guard (0787527753 only — never touches the
# main/second bots). Snapshot restores on this host wipe
# /etc/systemd/system, killing bera-ai-test.service registration.
# This script lives in the persistent workspace and is run every
# 2 minutes by bera-ai-test-guard.timer, and every 5 minutes by the
# runtime cron job `bera-ai-test-boot-guard` (which survives restores
# and reinstalls the timer too). Idempotent: a healthy, running
# instance is left completely alone.
set -u
BOT_DIR=/home/hatch/workspace/bera-bot
UNIT_SRC="$BOT_DIR/bera-ai-test.service"
GUARD_SVC_SRC="$BOT_DIR/bera-ai-test-guard.service"
GUARD_TIMER_SRC="$BOT_DIR/bera-ai-test-guard.timer"
LOG="$BOT_DIR/bera-test-guard.log"
exec 9>"$BOT_DIR/.bera-test-guard.lock"
flock -n 9 || exit 0

log() { echo "$(date -u +%FT%TZ) $*" >> "$LOG"; }

changed=0
install_unit() {
    local src="$1" dst="/etc/systemd/system/$(basename "$1")"
    if [ ! -f "$dst" ] || ! cmp -s "$src" "$dst"; then
        cp "$src" "$dst" && changed=1 && log "installed $dst"
    fi
}
install_unit "$UNIT_SRC"
install_unit "$GUARD_SVC_SRC"
install_unit "$GUARD_TIMER_SRC"
if [ "$changed" = 1 ]; then
    systemctl daemon-reload
fi
systemctl enable bera-ai-test.service >/dev/null 2>&1
systemctl enable --now bera-ai-test-guard.timer >/dev/null 2>&1

if systemctl is-active --quiet bera-ai-test.service; then
    exit 0
fi
# An orphaned bot process (unit wiped while it kept running) must not
# be duplicated — two sockets on one number fight (440 loop).
if pgrep -f "cloud-bera-test-0787/Connection/start.js" >/dev/null; then
    log "unit inactive but bot process already running; not starting a second"
    exit 0
fi
log "bera-ai-test.service inactive; starting"
systemctl reset-failed bera-ai-test.service >/dev/null 2>&1
systemctl start bera-ai-test.service
sleep 5
if systemctl is-active --quiet bera-ai-test.service; then
    log "bera-ai-test.service started OK"
else
    log "ERROR: bera-ai-test.service failed to start"
    exit 1
fi
