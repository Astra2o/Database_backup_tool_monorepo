// Implementation of the `logs` command: pm2-style log tailing.
//
// Prints the last N lines of the agent log file and (by default) follows
// the file for new lines until the user presses Ctrl+C.
//
// In systemd mode the implementation delegates to `journalctl -u ekbak`
// so the output reflects the actual service-managed process — and is
// readable from any user (assuming default journal ACLs) without
// needing read access to /var/lib/ekbak/ek-backup-agent/agent.log
// (mode 0640, owned by ekbak).
package agent

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"server-backup-agent/internal/config"
	agenterrors "server-backup-agent/internal/errors"
)

// Logs prints the last `lines` lines of cfg.LogFile and, if `follow` is
// true, continues printing new lines as they are appended. Dispatches
// to journalctl in systemd mode.
func Logs(cfg *config.Config, lines int, follow bool) error {
	if IsSystemd() {
		return logsSystemd(lines, follow)
	}
	return logsSelfManaged(cfg, lines, follow)
}

// logsSystemd shells out to `journalctl -u ekbak`. Output streams to
// the caller's terminal so Ctrl+C, paging, and process groups all
// behave naturally.
func logsSystemd(lines int, follow bool) error {
	if lines <= 0 {
		lines = 50
	}
	args := []string{"-n", strconv.Itoa(lines)}
	if follow {
		args = append(args, "-f")
	} else {
		args = append(args, "--no-pager")
	}
	if err := runJournalctl(args...); err != nil {
		return agenterrors.New(agenterrors.CodeAgentJob, "agent.logsSystemd",
			"journalctl failed (your user may need 'systemd-journal' or 'adm' group "+
				"membership, or re-run with sudo)", err)
	}
	return nil
}

// logsSelfManaged tails the agent's own log file, used on
// Windows / dev / non-systemd Linux installs.
func logsSelfManaged(cfg *config.Config, lines int, follow bool) error {
	const op = "agent.logsSelfManaged"

	if lines <= 0 {
		lines = 50
	}

	path := cfg.LogFile
	if _, err := os.Stat(path); os.IsNotExist(err) {
		fmt.Fprintf(os.Stderr, "Log file does not exist yet: %s\n", path)
		if !follow {
			return nil
		}
		fmt.Fprintln(os.Stderr, "Waiting for it to be created…")
		for {
			if _, err := os.Stat(path); err == nil {
				break
			}
			time.Sleep(500 * time.Millisecond)
		}
	}

	if err := printTail(path, lines); err != nil {
		return agenterrors.New(agenterrors.CodeAgentJob, op, "failed to read log file", err)
	}

	if !follow {
		return nil
	}

	fmt.Fprintln(os.Stderr, "")
	fmt.Fprintln(os.Stderr, "--- following ", path, " (Ctrl+C to stop) ---")

	return followFile(path)
}

// printTail reads the entire file and prints the last `n` lines.
//
// The agent log is rotated at 50 MB, so reading it fully is bounded and
// acceptable. For huge files a back-seek approach would be smarter.
func printTail(path string, n int) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()

	scanner := bufio.NewScanner(file)
	buf := make([]byte, 0, 1024*1024)
	scanner.Buffer(buf, 4*1024*1024)

	ring := make([]string, 0, n)
	for scanner.Scan() {
		if len(ring) >= n {
			copy(ring, ring[1:])
			ring = ring[:len(ring)-1]
		}
		ring = append(ring, scanner.Text())
	}
	if err := scanner.Err(); err != nil {
		return err
	}

	for _, l := range ring {
		fmt.Println(l)
	}
	return nil
}

// followFile is a minimal cross-platform `tail -f`: seek to end, then
// poll the file for new bytes every 200 ms. Detects log rotation/truncation
// by checking if the file size has shrunk below our read position and
// rewinds in that case. Exits cleanly on SIGINT / SIGTERM.
func followFile(path string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()

	if _, err := file.Seek(0, io.SeekEnd); err != nil {
		return err
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	reader := bufio.NewReader(file)
	var partial string

	for {
		select {
		case <-sigCh:
			if partial != "" {
				fmt.Println(partial)
			}
			fmt.Fprintln(os.Stderr, "--- stopped following ---")
			return nil
		default:
		}

		line, rerr := reader.ReadString('\n')
		if len(line) > 0 {
			if rerr == io.EOF {
				partial += line
			} else {
				fmt.Print(partial + line)
				partial = ""
			}
		}
		if rerr == io.EOF {
			cur, _ := file.Seek(0, io.SeekCurrent)
			if info, statErr := file.Stat(); statErr == nil && info.Size() < cur {
				if _, serr := file.Seek(0, io.SeekStart); serr != nil {
					return serr
				}
				reader = bufio.NewReader(file)
				partial = ""
			}
			time.Sleep(200 * time.Millisecond)
			continue
		}
		if rerr != nil {
			return rerr
		}
	}
}
