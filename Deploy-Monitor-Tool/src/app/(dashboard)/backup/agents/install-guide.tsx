"use client";

import { useState } from "react";
import {
  ChevronRight,
  Copy,
  Check,
  Download,
  ShieldCheck,
  KeyRound,
  Play,
  CheckCircle2,
  HelpCircle,
} from "lucide-react";
import { toast } from "sonner";
import Link from "next/link";

/**
 * Step-by-step Linux install guide shown inside the activation-key
 * modal. Each step is a native `<details>` so:
 *
 *   - keyboard / screen-reader users get accordion semantics for free,
 *   - no extra dependency is needed,
 *   - the open state survives React re-renders without us tracking it.
 *
 * Live commands have the dashboard origin and activation key spliced
 * in so the operator can copy-paste without editing.
 */

interface InstallGuideProps {
  /** Origin where the dashboard is hosted, e.g. `https://m.acme.com`. Used as MONITOOL_URL. */
  monitoolUrl: string;
  /** The freshly-issued activation key, format `AGENT-XXXX-XXXX-XXXX`. */
  activationKey: string;
}

export function InstallGuide({ monitoolUrl, activationKey }: InstallGuideProps) {
  const url = monitoolUrl.replace(/\/+$/, "");

  // ── Single-line commands ──
  //
  // The install + register commands stay on a single line so they
  // paste cleanly into any terminal — multi-line `\` continuations
  // are technically valid bash but trip up some SSH clients, paste
  // buffers, and tmux/screen sessions. CommandBlock's
  // `whitespace-pre-wrap break-all` styling wraps them visually
  // without inserting real newlines into the copied text.
  const installCmd =
    `curl -fsSL ${url}/downloads/server-agents/install-linux.sh ` +
    `| sudo MONITOOL_URL=${url} bash`;

  const registerCmd =
    `sudo bash -c 'cd /var/lib/ekbak && ` +
    `sudo -u ekbak /usr/local/bin/ekbak register ` +
    `--url ${url} --key ${activationKey}'`;

  // ── Independent-command blocks ──
  //
  // These are separate commands joined by newlines, NOT one command
  // split across lines. When pasted, each line runs in sequence
  // exactly as if the operator typed them one at a time.
  const verifyInstallCmd = [
    `ekbak version`,
    `ls -la /usr/local/bin/ekbak`,
    `sudo systemctl status ekbak --no-pager`,
  ].join("\n");

  const verifyRegisterCmd = `sudo ls -la /var/lib/ekbak/ek-backup-agent/`;

  const startCmd = [
    `sudo systemctl enable --now ekbak`,
    `sleep 2`,
    `sudo systemctl status ekbak --no-pager`,
  ].join("\n");

  const verifyRunningCmd = [
    `sudo systemctl is-active ekbak     # → active`,
    `sudo systemctl is-enabled ekbak    # → enabled`,
    `sudo journalctl -u ekbak -n 30 --no-pager`,
    `sudo -u ekbak /usr/local/bin/ekbak status -config /var/lib/ekbak/config.json`,
  ].join("\n");

  return (
    <div className="space-y-3">
      <div className="rounded-md border bg-amber-500/5 border-amber-500/30 p-3 text-xs">
        <p className="font-medium text-amber-700 dark:text-amber-300">
          Before you start
        </p>
        <p className="mt-1 text-muted-foreground">
          The installer downloads the <code>ekbak</code> binary from{" "}
          <code>{url}/downloads/server-agents/</code>. Make sure the
          agent bundle is uploaded under{" "}
          <Link
            href="/settings"
            className="underline underline-offset-2 hover:text-foreground"
          >
            Settings → Agent Bundle
          </Link>
          {" "}first. Server must be Linux (x86_64 / aarch64) with
          systemd, curl, and sudo.
        </p>
      </div>

      <Step
        n={1}
        icon={<Download className="h-4 w-4" />}
        title="Install ekbak (one-liner)"
        subtitle="Creates /usr/local/bin/ekbak, the ekbak system user, /var/lib/ekbak, and the systemd unit (not started yet)."
        defaultOpen
      >
        <p>
          Run on the target server as a user with <code>sudo</code>. The
          script uses absolute paths internally so the current
          directory does not matter.
        </p>
        <CommandBlock command={installCmd} />
        <Detail title="What gets created">
          <ul className="list-disc pl-5 space-y-1">
            <li>
              <code>/usr/local/bin/ekbak</code> — the agent binary
              (root:root, 0755)
            </li>
            <li>
              <code>/var/lib/ekbak/</code> — runtime state directory
              (ekbak:ekbak, 0750)
            </li>
            <li>
              <code>/etc/systemd/system/ekbak.service</code> — systemd
              unit (<code>User=ekbak</code>,{" "}
              <code>WorkingDirectory=/var/lib/ekbak</code>)
            </li>
            <li>
              System user <code>ekbak</code> with{" "}
              <code>/usr/sbin/nologin</code> shell
            </li>
          </ul>
        </Detail>
      </Step>

      <Step
        n={2}
        icon={<ShieldCheck className="h-4 w-4" />}
        title="Verify the install"
        subtitle="Confirm the binary, service unit and data directory landed correctly before registering."
      >
        <CommandBlock command={verifyInstallCmd} />
        <Detail title="Expected output">
          <pre className="font-mono text-[11px] leading-relaxed bg-muted/40 rounded-md p-2 overflow-x-auto">{`ekbak v1.0.0 (built <date>, commit <sha>)
-rwxr-xr-x 1 root root ~8M /usr/local/bin/ekbak
● ekbak.service - ekbak (ek backup agent)
   Loaded: loaded (/etc/systemd/system/ekbak.service; enabled; ...)
   Active: inactive (dead)   ← starts later in Step 4`}</pre>
          <p className="mt-2 text-muted-foreground">
            If <code>ekbak version</code> says <em>command not found</em>,
            the install failed — re-check the curl output above for the
            real error. On RHEL/CentOS, <code>/usr/local/bin</code> may
            not be in <code>sudo</code>&apos;s secure_path; call the
            binary by full path:{" "}
            <code>/usr/local/bin/ekbak version</code>.
          </p>
        </Detail>
      </Step>

      <Step
        n={3}
        icon={<KeyRound className="h-4 w-4" />}
        title="Register with the activation key"
        subtitle="Three things must be true at once: CWD = /var/lib/ekbak, user = ekbak, full path to the binary. The single command below satisfies all three."
        highlight
      >
        <p>
          Activation key (already injected below):{" "}
          <code className="font-mono">{activationKey}</code>
        </p>
        <CommandBlock command={registerCmd} />
        <p className="text-muted-foreground">
          Verify the credentials landed in the right place:
        </p>
        <CommandBlock command={verifyRegisterCmd} />
        <Detail title="What you should see">
          <pre className="font-mono text-[11px] leading-relaxed bg-muted/40 rounded-md p-2 overflow-x-auto">{`/var/lib/ekbak/ek-backup-agent/:
  .agent_token        ← JWT (agent → Monitool)
  .monitool_secret    ← bearer (Monitool → agent)
  agent.crt + agent.key  ← self-signed TLS cert`}</pre>
          <p className="mt-2 text-muted-foreground">
            All files must be owned by <code>ekbak:ekbak</code>. If any
            is owned by <code>root</code>, you registered from the wrong
            shell — see Troubleshooting at the bottom.
          </p>
        </Detail>
      </Step>

      <Step
        n={4}
        icon={<Play className="h-4 w-4" />}
        title="Start the service and enable auto-restart on boot"
        subtitle="`systemctl enable --now` starts the agent immediately and arranges for it to come back automatically after a reboot."
      >
        <CommandBlock command={startCmd} />
        <Detail title="Expected status">
          <pre className="font-mono text-[11px] leading-relaxed bg-muted/40 rounded-md p-2 overflow-x-auto">{`● ekbak.service - ekbak (ek backup agent)
   Loaded: loaded (/etc/systemd/system/ekbak.service; enabled; ...)
   Active: active (running) since ...
   Main PID: NNNNNN (ekbak)`}</pre>
          <p className="mt-2 text-muted-foreground">
            The systemd unit ships with <code>Restart=on-failure</code>{" "}
            and a 5-second back-off, so if the agent crashes systemd
            re-launches it automatically without further configuration.
          </p>
        </Detail>
      </Step>

      <Step
        n={5}
        icon={<CheckCircle2 className="h-4 w-4" />}
        title="Verify the agent is online"
        subtitle="Confirm health on the server and that this dashboard sees the agent come online."
      >
        <CommandBlock command={verifyRunningCmd} />
        <p>
          Then refresh the <strong>Registered</strong> tab above — the
          new agent should appear with status{" "}
          <span className="font-medium">Online</span> within a few
          seconds.
        </p>
        <Detail title="Reachable from this dashboard?">
          <p>
            From any machine that can reach the server&apos;s public IP
            on port 8443:
          </p>
          <CommandBlock
            command={`curl -k https://<server-public-ip>:8443/api/v1/health`}
          />
          <p className="text-muted-foreground">
            A <code>401 Unauthorized</code> is the{" "}
            <em>correct</em> response — it means the TLS listener is up
            and authenticating bearer tokens.
          </p>
        </Detail>
      </Step>

      <Step
        n={6}
        icon={<HelpCircle className="h-4 w-4" />}
        title="Troubleshooting"
        subtitle="Common gotchas seen during real installs."
      >
        <Detail title="`ekbak.service: Failed with result 'exit-code'`">
          <p>
            You probably registered from the wrong shell, so{" "}
            <code>.agent_token</code> landed somewhere other than{" "}
            <code>/var/lib/ekbak/ek-backup-agent/</code>. Find it and
            either move it or wipe and re-register:
          </p>
          <CommandBlock
            command={`find / -name '.agent_token' -type f 2>/dev/null`}
          />
        </Detail>
        <Detail title="`sudo: ekbak: command not found`">
          <p>
            <code>sudo</code> scrubs <code>$PATH</code>; on
            RHEL/CentOS/Rocky, <code>/usr/local/bin</code> isn&apos;t
            in <code>secure_path</code>. Always call the full path:
          </p>
          <CommandBlock
            command={`sudo -u ekbak /usr/local/bin/ekbak <command>`}
          />
        </Detail>
        <Detail title="Activation key was rejected">
          <ul className="list-disc pl-5 space-y-1">
            <li>
              Activation keys are <strong>single-use</strong>. If an
              earlier attempt consumed it, generate a fresh one from
              this page.
            </li>
            <li>
              The <code>--url</code> you registered with must match the
              dashboard URL that issued the key — use <code>{url}</code>.
            </li>
            <li>
              Clock skew &gt; a few minutes will fail JWT validation.
              Run <code>sudo timedatectl status</code> and enable NTP if
              needed.
            </li>
          </ul>
        </Detail>
        <Detail title="Full uninstall and start over">
          <p className="text-muted-foreground">
            Run from your home directory (<code>cd ~</code>) so you
            don&apos;t end up in a deleted CWD:
          </p>
          <CommandBlock
            command={[
              `sudo systemctl disable --now ekbak 2>/dev/null || true`,
              `sudo rm -f /etc/systemd/system/ekbak.service`,
              `sudo systemctl daemon-reload`,
              `sudo rm -f /usr/local/bin/ekbak`,
              `sudo rm -rf /var/lib/ekbak`,
              `sudo userdel ekbak  2>/dev/null || true`,
              `sudo groupdel ekbak 2>/dev/null || true`,
            ].join("\n")}
          />
          <p className="text-muted-foreground">
            Then generate a new activation key and start again from
            Step 1.
          </p>
        </Detail>
      </Step>
    </div>
  );
}

// ─── Building blocks ───────────────────────────────────────────────

function Step({
  n,
  icon,
  title,
  subtitle,
  children,
  defaultOpen = false,
  highlight = false,
}: {
  n: number;
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
  highlight?: boolean;
}) {
  return (
    <details
      open={defaultOpen}
      className={
        "group rounded-md border bg-card transition-colors " +
        (highlight
          ? "border-primary/40 ring-1 ring-primary/10"
          : "border-border")
      }
    >
      <summary
        // `list-none` + the `::-webkit-details-marker` reset hide the
        // browser's default disclosure triangle so we can render our
        // own animated chevron without two markers stacking.
        className="flex cursor-pointer items-center gap-3 px-3 py-2.5 list-none select-none rounded-md hover:bg-muted/40 [&::-webkit-details-marker]:hidden"
      >
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
          {n}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium">
            <span className="text-muted-foreground">{icon}</span>
            <span className="truncate">{title}</span>
          </div>
          {subtitle && (
            <p className="text-xs text-muted-foreground mt-0.5 group-open:hidden">
              {subtitle}
            </p>
          )}
        </div>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
      </summary>
      <div className="border-t bg-muted/10 px-3 py-3 space-y-3 text-xs leading-relaxed">
        {subtitle && (
          <p className="text-muted-foreground italic">{subtitle}</p>
        )}
        {children}
      </div>
    </details>
  );
}

function Detail({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <details className="group/inner rounded border bg-background">
      <summary className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-xs font-medium list-none select-none hover:bg-muted/40 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-3.5 w-3.5 text-muted-foreground transition-transform group-open/inner:rotate-90" />
        {title}
      </summary>
      <div className="border-t px-2.5 py-2 space-y-2">{children}</div>
    </details>
  );
}

function CommandBlock({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const multiline = command.includes("\n");

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      toast.success("Copied to clipboard");
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Could not copy — select and copy manually.");
    }
  }

  return (
    <div className="group/cmd relative rounded-md border bg-muted/50">
      <pre
        className={
          "overflow-x-auto p-2.5 pr-10 font-mono text-[11px] leading-relaxed " +
          (multiline ? "whitespace-pre" : "whitespace-pre-wrap break-all")
        }
      >
        {command}
      </pre>
      <button
        type="button"
        onClick={copy}
        className="absolute top-1.5 right-1.5 inline-flex h-6 w-6 items-center justify-center rounded-md border border-transparent bg-background/80 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover/cmd:opacity-100 focus-visible:opacity-100"
        aria-label="Copy command"
        title="Copy command"
      >
        {copied ? (
          <Check className="h-3.5 w-3.5 text-emerald-500" />
        ) : (
          <Copy className="h-3.5 w-3.5" />
        )}
      </button>
    </div>
  );
}
