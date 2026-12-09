# ekbak — Installation & Update Guide

Quick-reference guide for **installing**, **updating**, and **changing the
backup disk** for the `ekbak` agent on a Linux server.

> For the full walkthrough (Phases 0 → 5 + troubleshooting), see
> [`docs/server-install.md`](docs/server-install.md). This document is the
> short version that covers the three most common operator tasks.

---

## Table of contents

- [1. Install (curl one-liner)](#1-install-curl-one-liner)
- [2. Register & start the service](#2-register--start-the-service)
- [3. Update / upgrade the agent](#3-update--upgrade-the-agent)
- [4. Change the temp-backup disk + grant `ekbak` write permission](#4-change-the-temp-backup-disk--grant-ekbak-write-permission)
- [5. Quick command cheat-sheet](#5-quick-command-cheat-sheet)

---

## 1. Install (curl one-liner)

Run as **root** from any directory. The installer uses absolute paths
internally, so your current working directory does not matter.

```bash
curl -fsSL https://dbbackup.example.com/downloads/server-agents/install-linux.sh | sudo MONITOOL_URL=https://dbbackup.example.com bash
```

### Self-hosted Monitool (custom URL)

If your Monitool lives at a different domain, pass `MONITOOL_URL` so the
installer knows where to download the binary from **and** so the systemd
unit's `Documentation=` points at the right backend:

```bash
curl -fsSL https://m.acme.com/downloads/server-agents/install-linux.sh \
    | sudo MONITOOL_URL=https://m.acme.com bash
```

### What the installer does

1. Downloads `ekbak` → `/usr/local/bin/ekbak` (mode `0755`).
2. Creates the `ekbak` system user (nologin shell).
3. Creates `/var/lib/ekbak/` and `/var/lib/ekbak/ek-backup-agent/`
   (owner `ekbak:ekbak`, mode `0750`).
4. Writes `/etc/systemd/system/ekbak.service` (`User=ekbak`,
   `WorkingDirectory=/var/lib/ekbak`).
5. Enables the service on boot, but **does not start it** —
   registration must happen first.

### Verify the install

```bash
ekbak version
ls -la /usr/local/bin/ekbak
id ekbak
sudo ls -la /var/lib/ekbak/
```

---

## 2. Register & start the service

Generate an activation key from the Monitool dashboard
(`https://<your-monitool-url>/agents/new`), then run:

```bash
sudo bash -c 'cd /var/lib/ekbak && sudo -u ekbak /usr/local/bin/ekbak register \
    --url https://<your-monitool-url> \
    --key AGENT-XXXX-XXXX-XXXX'
```

> The `cd /var/lib/ekbak` + `sudo -u ekbak` + **full binary path** are
> all required — see [`docs/server-install.md`](docs/server-install.md#phase-3--register-the-agent)
> for why.

Then start the service:

```bash
sudo systemctl start  ekbak
sudo systemctl status ekbak
sudo journalctl -u    ekbak -f
```

The agent should report **Online** on the Monitool dashboard within a
few seconds.

---

## 3. Update / upgrade the agent

Re-running the **same curl one-liner** upgrades the binary in place.
The installer handles stop → replace → restart automatically.

```bash
curl -fsSL https://dbbackup.example.com/downloads/server-agents/install-linux.sh | sudo MONITOOL_URL=https://dbbackup.example.com bash
```

(For self-hosted Monitool, include `MONITOOL_URL=` again — same shape
as the install command.)

### What the upgrade does

| Step | Action |
|---|---|
| 1 | Detects the running service and **stops** it. |
| 2 | Downloads the new binary, replaces `/usr/local/bin/ekbak`. |
| 3 | Reloads the systemd unit (`daemon-reload`). |
| 4 | **Restarts** the service — but only if it was running before AND a token file already exists. |

Token, TLS cert, `config.json`, and the engines cache are **preserved**
across upgrades. No re-registration needed.

### Manually restart after an upgrade

If the installer skipped the auto-restart (e.g. the service was stopped
when you upgraded), restart manually:

```bash
sudo systemctl daemon-reload         # picks up any unit file changes
sudo systemctl restart ekbak         # loads the new binary
sudo systemctl status  ekbak --no-pager
sudo journalctl -u     ekbak -n 50 --no-pager
```

Or use the `ekbak` CLI (same effect, works from any directory):

```bash
sudo ekbak restart
ekbak status
ekbak logs --lines 50 --no-follow
```

### Confirm the new version is loaded

```bash
ekbak version                        # binary on disk
sudo systemctl status ekbak | grep -i 'main pid\|active'
sudo journalctl -u ekbak -n 5 --no-pager | grep -i 'starting\|version'
```

The PID after restart should be **different** from the one before.
The journal banner will print the new version on startup.

---

## 4. Change the temp-backup disk + grant `ekbak` write permission

The agent stores temporary database dumps + ZIP archives under
`temp_backup_dir` (default: `ek-backup-agent/temp_backups` inside
`/var/lib/ekbak/`). If the root disk is small or you want backups on a
dedicated volume (e.g. `/data`, `/mnt/backups`), point the agent at a
new directory **and** make sure the `ekbak` user can write to it.

### Step 1 — Pick / mount the target disk

Confirm the new disk is mounted and has free space:

```bash
df -h
lsblk
```

Pick the mount you want — for the examples below we use `/data` and
target directory `/data/ekbak-temp`.

### Step 2 — Create the directory & give `ekbak` permission

This is the **critical step** — without correct ownership the agent
will fail the write-test (interactive picker) or fail mid-backup
(silent change).

```bash
# 1. Create the directory tree as root
sudo mkdir -p /data/ekbak-temp

# 2. Make the ekbak user its owner (recursive — covers any leftovers)
sudo chown -R ekbak:ekbak /data/ekbak-temp

# 3. Lock down the permissions — owner rwx, group rx, others none
sudo chmod 0750 /data/ekbak-temp
```

### Step 3 — Verify `ekbak` can actually write

Always test as the `ekbak` user before pointing the agent at the path —
this catches mount-option issues (e.g. `noexec`, `ro`), SELinux denials,
and ACL surprises before they break a real backup.

```bash
sudo -u ekbak touch /data/ekbak-temp/.write-test \
    && echo "OK — ekbak can write" \
    || echo "FAIL — fix ownership/permissions"

sudo -u ekbak rm -f /data/ekbak-temp/.write-test
```

If the touch fails with **Permission denied**, re-run Step 2 — the
ownership is wrong. If it fails with **Read-only file system**, the
mount needs to be remounted `rw` (`sudo mount -o remount,rw /data`).

### Step 4 — Update `temp_backup_dir` via the interactive picker

The agent ships with a disk-picker that enumerates real mounts, lets
you choose one, and write-tests it for you. Run as the `ekbak` user
from `/var/lib/ekbak`:

```bash
sudo bash -c 'cd /var/lib/ekbak && sudo -u ekbak /usr/local/bin/ekbak config'
```

In the menu:

1. Press **`6`** — *Temp Backup Directory*.
2. Pick the new mount from the list (or **`c`** for a custom path).
3. The agent runs a write-test as `ekbak` — green tick = ready to go.
4. Press **`s`** to save, then **`q`** to quit.

> If the write-test prints a red ✗, the agent prints the exact
> `mkdir` / `chown` / `chmod` commands to paste — that is the same
> three-liner from Step 2 above. Run them, then re-pick.

### Step 5 — Restart the service so the new path is loaded

```bash
sudo systemctl restart ekbak
sudo journalctl -u ekbak -n 30 --no-pager | grep -i 'temp\|backup\|started'
```

### Step 6 — (Optional) edit `config.json` by hand instead

If you'd rather skip the interactive picker:

```bash
sudo -u ekbak nano /var/lib/ekbak/config.json
#   change:  "temp_backup_dir": "/data/ekbak-temp"
sudo systemctl restart ekbak
```

The field accepts **absolute paths**. Always make sure the directory
exists and is `ekbak`-owned **before** restarting — otherwise the
agent will log an error and refuse to run backups until you fix it.

### One-shot copy-paste — move temp dir to `/data/ekbak-temp`

```bash
# 1. Prepare directory + permissions
sudo mkdir -p /data/ekbak-temp
sudo chown -R ekbak:ekbak /data/ekbak-temp
sudo chmod 0750 /data/ekbak-temp

# 2. Verify ekbak can write
sudo -u ekbak touch /data/ekbak-temp/.write-test && sudo -u ekbak rm /data/ekbak-temp/.write-test

# 3. Update config (interactive)
sudo bash -c 'cd /var/lib/ekbak && sudo -u ekbak /usr/local/bin/ekbak config'

# 4. Reload the agent
sudo systemctl restart ekbak
sudo journalctl -u ekbak -n 30 --no-pager
```

---

## 5. Quick command cheat-sheet

| Goal | Command |
|---|---|
| Install (fresh) | `curl -fsSL https://dbbackup.example.com/downloads/server-agents/install-linux.sh \| sudo MONITOOL_URL=https://dbbackup.example.com bash` |
| Upgrade (in place) | *same as install — re-run the curl one-liner* |
| Register the agent | `sudo bash -c 'cd /var/lib/ekbak && sudo -u ekbak /usr/local/bin/ekbak register --url <url> --key <key>'` |
| Start service | `sudo systemctl start ekbak` *(or `sudo ekbak start`)* |
| Restart (load new binary / config) | `sudo systemctl restart ekbak` *(or `sudo ekbak restart`)* |
| Stop | `sudo systemctl stop ekbak` *(or `sudo ekbak stop`)* |
| Status | `ekbak status` *(no sudo needed)* |
| Follow logs | `ekbak logs` *(or `sudo journalctl -u ekbak -f`)* |
| Edit config + restart | `sudo bash -c 'cd /var/lib/ekbak && sudo -u ekbak /usr/local/bin/ekbak config' && sudo ekbak restart` |
| Give `ekbak` write on `<DIR>` | `sudo mkdir -p <DIR> && sudo chown -R ekbak:ekbak <DIR> && sudo chmod 0750 <DIR>` |
| Verify `ekbak` can write to `<DIR>` | `sudo -u ekbak touch <DIR>/.t && sudo -u ekbak rm <DIR>/.t && echo OK` |
| Installed version | `ekbak version` |

---

## See also

- [`docs/server-install.md`](docs/server-install.md) — full install/troubleshooting walkthrough
- [`docs/configuration.md`](docs/configuration.md) — every field in `config.json`
- [`docs/troubleshooting.md`](docs/troubleshooting.md) — error reference
- [`docs/usage.md`](docs/usage.md) — day-2 operations
