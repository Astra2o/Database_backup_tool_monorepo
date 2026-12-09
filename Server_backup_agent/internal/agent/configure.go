// Implementation of the interactive `config` command.
package agent

import (
	"server-backup-agent/internal/config"
)

// Configure launches the interactive configuration menu, letting the user
// update any setting one-by-one and persist changes to `cfgPath`.
//
// The agent does not need to be stopped to run this command — changes only
// take effect after the next `ekbak restart`.
func Configure(cfg *config.Config, cfgPath string) error {
	return config.PromptConfigMenu(cfg, cfgPath)
}
