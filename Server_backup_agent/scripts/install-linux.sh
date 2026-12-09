#!/usr/bin/env bash
# ╔════════════════════════════════════════════════════════════════════════╗
# ║  ekbak — Linux one-liner installer                                    ║
# ╚════════════════════════════════════════════════════════════════════════╝
#
# Quick install:
#   curl -fsSL https://dbbackup.example.com/downloads/server-agents/install-linux.sh | sudo MONITOOL_URL=https://dbbackup.example.com bash
#
# Or pass the URL via flag:
#   curl -fsSL https://dbbackup.example.com/downloads/server-agents/install-linux.sh | sudo bash -s -- --monitool-url https://dbbackup.example.com
#
# What it does:
#   1. Verifies it is running as root with systemd available.
#   2. Detects CPU architecture (amd64 / arm64).
#   3. Downloads the agent binary from:
#        ${MONITOOL_URL}/downloads/server-agents/linux-<arch>/ekbak
#   4. Installs to /usr/local/bin/ekbak (mode 0755).
#   5. Creates the 'ekbak' system user and /var/lib/ekbak/ data directory.
#      Backups + tokens live under /var/lib/ekbak/ek-backup-agent/.
#   6. Writes /etc/systemd/system/ekbak.service with proper
#      WorkingDirectory + hardening flags.
#   7. Enables the service on boot but does NOT start it — registration
#      must happen first (interactive flow chosen by the user).
#   8. Prints next-step register instructions.
#
# Re-running on an existing install is supported: the script becomes an
# upgrade path. If the service was previously registered AND running,
# it is restarted automatically once the new binary is in place.

set -euo pipefail

# ── Defaults — user provides MONITOOL_URL via env, flag, or prompt ───────────
MONITOOL_URL="${MONITOOL_URL:-}"

INSTALL_BIN="/usr/local/bin/ekbak"
SERVICE_USER="ekbak"
SERVICE_GROUP="ekbak"
DATA_DIR="/var/lib/ekbak"
BACKUP_DIR_NAME="ek-backup-agent"   # inner subfolder (matches config defaults)
SERVICE_FILE="/etc/systemd/system/ekbak.service"
SERVICE_NAME="ekbak"

# ── Pretty output ───────────────────────────────────────────────────────────
if [[ -t 1 ]] && command -v tput >/dev/null 2>&1; then
	BOLD=$(tput bold); GREEN=$(tput setaf 2); YELLOW=$(tput setaf 3)
	RED=$(tput setaf 1); CYAN=$(tput setaf 6); RESET=$(tput sgr0)
else
	BOLD=""; GREEN=""; YELLOW=""; RED=""; CYAN=""; RESET=""
fi

log()  { printf '%s==>%s %s\n' "${BOLD}${CYAN}" "${RESET}" "$*"; }
ok()   { printf '  %s✓%s %s\n' "${GREEN}" "${RESET}" "$*"; }
warn() { printf '  %s!%s %s\n' "${YELLOW}" "${RESET}" "$*"; }
die()  { printf '  %s✗%s %s\n' "${RED}" "${RESET}" "$*" >&2; exit 1; }

# ── Parse flags (after --) ──────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
	case "$1" in
		--monitool-url)
			[[ $# -ge 2 ]] || die "--monitool-url requires a value"
			MONITOOL_URL="$2"; shift 2;;
		--monitool-url=*)
			MONITOOL_URL="${1#*=}"; shift;;
		-h|--help)
			sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'
			exit 0;;
		*)
			die "Unknown argument: $1 (try --help)";;
	esac
done

if [[ -z "$MONITOOL_URL" ]]; then
	if [[ -t 0 ]]; then
		read -rp "Enter Monitool URL (e.g. https://dbbackup.example.com): " MONITOOL_URL
	fi
fi
[[ -n "$MONITOOL_URL" ]] || die "MONITOOL_URL is required. Pass MONITOOL_URL=https://dbbackup.example.com or --monitool-url https://dbbackup.example.com"

MONITOOL_URL="${MONITOOL_URL%/}"

# ── Pre-flight checks ───────────────────────────────────────────────────────
[[ $EUID -eq 0 ]] || die "Must run as root. Try: curl ... | sudo bash"

[[ "$(uname -s)" == "Linux" ]] || die "Linux only (detected $(uname -s))"

command -v systemctl >/dev/null 2>&1 || die "systemd not found; this installer needs systemctl"
command -v curl      >/dev/null 2>&1 || die "curl not installed (apt: 'apt-get install -y curl', rpm: 'dnf install -y curl')"

case "$(uname -m)" in
	x86_64|amd64)  ARCH="amd64";;
	aarch64|arm64) ARCH="arm64";;
	*) die "Unsupported architecture: $(uname -m) (supported: x86_64, aarch64)";;
esac

BIN_URL="${MONITOOL_URL}/downloads/server-agents/linux-${ARCH}/ekbak"

log "ekbak installer"
printf '    Source : %s\n'   "${MONITOOL_URL}"
printf '    Arch   : linux/%s\n' "${ARCH}"
printf '    Target : %s\n\n' "${INSTALL_BIN}"

# ── Locate a writable scratch directory ─────────────────────────────────────
# /tmp is the obvious choice but it can be read-only on hardened or
# disk-full hosts; a stale install would otherwise stop the running
# agent and then fail before the new binary is in place. Try a series
# of fallbacks so the download can always land somewhere.
make_tmp_dir() {
	local base d
	for base in "${TMPDIR:-}" /tmp /var/tmp "${HOME:-}" /root /; do
		[[ -n "$base" && -d "$base" ]] || continue
		if d=$(mktemp -d -p "$base" ekbak-install.XXXXXXXX 2>/dev/null); then
			printf '%s' "$d"
			return 0
		fi
	done
	return 1
}

TMP_DIR=$(make_tmp_dir) || die "Could not create a writable temp directory.
    Tried: \$TMPDIR, /tmp, /var/tmp, \$HOME, /root, /
    The most common cause is /tmp being mounted read-only or the disk
    being full. Investigate with:  mount | grep -E ' /tmp | / '  and  df -h"
trap 'rm -rf "$TMP_DIR"' EXIT

# ── Download binary FIRST (do not touch the running service yet) ────────────
# Stopping the existing service before the new binary is in hand would
# leave the host without a running agent if the download fails — which
# is exactly what happened on hosts where /tmp was read-only.
log "Downloading binary"
printf '    %s\n' "$BIN_URL"
curl --fail --silent --show-error --location \
	-o "$TMP_DIR/ekbak" "$BIN_URL" \
	|| die "Download failed. Confirm that $BIN_URL is reachable."
chmod +x "$TMP_DIR/ekbak"
ok "Downloaded $(du -h "$TMP_DIR/ekbak" | awk '{print $1}')"

# ── Detect upgrade scenario (only now that we have the new binary) ──────────
WAS_ACTIVE=0
if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
	WAS_ACTIVE=1
	log "Existing service is running — stopping for upgrade"
	systemctl stop "$SERVICE_NAME" || true
	ok "Stopped (will restart later if registration is intact)"
fi

# ── Install binary ──────────────────────────────────────────────────────────
log "Installing binary → $INSTALL_BIN"
install -m 0755 -o root -g root "$TMP_DIR/ekbak" "$INSTALL_BIN"
installed_version=$("$INSTALL_BIN" version 2>/dev/null || echo "ekbak (version probe failed)")
ok "Installed: $installed_version"

# ── System user ─────────────────────────────────────────────────────────────
if id -u "$SERVICE_USER" >/dev/null 2>&1; then
	ok "System user '$SERVICE_USER' already exists"
else
	log "Creating system user '$SERVICE_USER'"
	useradd --system --home-dir "$DATA_DIR" \
		--shell /usr/sbin/nologin "$SERVICE_USER"
	ok "User '$SERVICE_USER' created"
fi

# ── Data directory ──────────────────────────────────────────────────────────
log "Preparing data directory $DATA_DIR/"
mkdir -p "$DATA_DIR/$BACKUP_DIR_NAME"
chown -R "$SERVICE_USER:$SERVICE_GROUP" "$DATA_DIR"
chmod 0750 "$DATA_DIR" "$DATA_DIR/$BACKUP_DIR_NAME"
ok "Data dir ready (owner=$SERVICE_USER, mode=0750)"
ok "Backup subfolder: $DATA_DIR/$BACKUP_DIR_NAME"

# ── systemd unit ────────────────────────────────────────────────────────────
log "Writing systemd unit → $SERVICE_FILE"
cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=ekbak (ek backup agent)
Documentation=${MONITOOL_URL}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
WorkingDirectory=${DATA_DIR}
ExecStart=${INSTALL_BIN} run
Restart=on-failure
RestartSec=5s
StandardOutput=journal
StandardError=journal

# Hardening — drop capabilities the agent doesn't need.
# Directives chosen to work on every supported systemd, including the
# v219 that ships on CentOS 7 / RHEL 7. (Strict + ReadWritePaths would
# need systemd >= 232, and getting parsed-as-warning on old hosts.)
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
chmod 0644 "$SERVICE_FILE"

systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || true
ok "systemd unit installed and enabled on boot"

# ── Restart only if previously registered + running ─────────────────────────
ALREADY_REGISTERED=0
if [[ -s "${DATA_DIR}/${BACKUP_DIR_NAME}/.agent_token" ]]; then
	ALREADY_REGISTERED=1
fi

if (( WAS_ACTIVE == 1 && ALREADY_REGISTERED == 1 )); then
	log "Restarting service (was running before upgrade)"
	systemctl start "$SERVICE_NAME"
	ok "Service restarted"
fi

# ── Done ────────────────────────────────────────────────────────────────────
printf '\n%s%s✓ Installation complete.%s\n\n' "${BOLD}" "${GREEN}" "${RESET}"

if (( ALREADY_REGISTERED == 0 )); then
	cat <<EOF
${BOLD}Next steps — register the agent with Monitool:${RESET}

  sudo -u ${SERVICE_USER} ${INSTALL_BIN} register \\
      --url ${MONITOOL_URL} \\
      --key AGENT-XXXX-XXXX-XXXX

Then start the service:

  sudo systemctl start  ${SERVICE_NAME}
  sudo systemctl status ${SERVICE_NAME}
  sudo journalctl -u    ${SERVICE_NAME} -f

The 'ekbak' command is on \$PATH; you can also run it directly any time:

  ekbak status
  ekbak logs

Generate an activation key from the Monitool dashboard:
  ${MONITOOL_URL}/agents/new

EOF
else
	cat <<EOF
${BOLD}Service management:${RESET}

  sudo systemctl status   ${SERVICE_NAME}
  sudo systemctl restart  ${SERVICE_NAME}
  sudo systemctl stop     ${SERVICE_NAME}
  sudo journalctl -u      ${SERVICE_NAME} -f

  ekbak status            # any user
  ekbak logs              # tail log file directly

EOF
fi
