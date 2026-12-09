# Sync latest commits from the three standalone local repositories into this monorepo.
# Prerequisites: Pull latest changes in ..\Database_backup_tool\<repo> first.

$ErrorActionPreference = "Stop"

$subtrees = @(
    @{ Prefix = "Db-backup-connector"; Path = "..\Database_backup_tool\Db-backup-connector"; Branch = "feature/system-tray" },
    @{ Prefix = "Deploy-Monitor-Tool"; Path = "..\Database_backup_tool\Deploy-Monitor-Tool"; Branch = "connector/detail" },
    @{ Prefix = "Server_backup_agent"; Path = "..\Database_backup_tool\Server_backup_agent"; Branch = "main" }
)

foreach ($item in $subtrees) {
    Write-Host "=== Syncing $($item.Prefix) ($($item.Branch)) ===" -ForegroundColor Cyan
    git subtree pull --prefix=$($item.Prefix) $item.Path $item.Branch
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to sync $($item.Prefix)"
    }
}

Write-Host "`nAll subtrees synced successfully." -ForegroundColor Green
