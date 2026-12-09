# build.ps1 — Windows PowerShell build helper for ekbak.
#
# Mirror of Makefile targets — for contributors on Windows without `make`.
# AGENTS.md §2 is the source of truth for the dist/<os>-<arch>/ layout.
#
# Examples:
#   .\build.ps1                                # current host -> dist/host/ekbak.exe
#   .\build.ps1 -Targets windows               # -> dist/windows-amd64/ekbak.exe
#   .\build.ps1 -Targets windows,linux         # multiple platforms
#   .\build.ps1 -Targets all                   # every supported platform
#   .\build.ps1 -Targets package-linux         # bundle Linux release artifacts -> dist/release/
#   .\build.ps1 -Clean                         # wipe dist/ first
#   .\build.ps1 -Run                           # build host AND launch it
#
# Targets:
#   host | windows | linux | linux-arm64 | darwin | darwin-arm64
#   all                — every platform above
#   package-linux      — produce dist/release/ for Monitool to host

[CmdletBinding()]
param(
	[string[]] $Targets = @('host'),
	[switch]   $Clean,
	[switch]   $Run
)

$ErrorActionPreference = 'Stop'

# ── Constants ────────────────────────────────────────────────────────────────
$AppName  = 'ekbak'
$CmdPath  = './cmd/agent'
$DistDir  = 'dist'
$RelDir   = "$DistDir/release"

$Version   = '1.0.0'
$BuildDate = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
$GitCommit = try { (git rev-parse --short HEAD 2>$null).Trim() } catch { 'none' }
if ([string]::IsNullOrWhiteSpace($GitCommit)) { $GitCommit = 'none' }

$LdFlags = "-s -w -X main.Version=$Version -X main.BuildDate=$BuildDate -X main.GitCommit=$GitCommit"

# ── Output helpers ───────────────────────────────────────────────────────────
function Write-Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Write-OK($msg)   { Write-Host "  [OK] $msg" -ForegroundColor Green }
function Write-Err($msg)  { Write-Host "  [FAIL] $msg" -ForegroundColor Red }

# ── Sanity checks ────────────────────────────────────────────────────────────
if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
	throw "Go compiler not found in PATH. Install Go 1.21+ from https://go.dev/dl"
}

if ($Clean) {
	Write-Step "Cleaning $DistDir/ and bin/"
	Remove-Item -Recurse -Force $DistDir -ErrorAction SilentlyContinue
	Remove-Item -Recurse -Force 'bin'    -ErrorAction SilentlyContinue
	Write-OK "Cleaned."
}

# ── Single platform builder ─────────────────────────────────────────────────
function Invoke-Build {
	param(
		[string] $GoOS,
		[string] $GoArch,
		[string] $OutDir,
		[string] $BinName
	)

	$outFull = Join-Path $OutDir $BinName
	$null = New-Item -ItemType Directory -Force $OutDir

	Write-Step "Building $GoOS/$GoArch -> $outFull"
	$env:GOOS   = $GoOS
	$env:GOARCH = $GoArch
	try {
		& go build -ldflags $LdFlags -o $outFull $CmdPath
		if ($LASTEXITCODE -ne 0) { throw "go build failed for $GoOS/$GoArch (exit $LASTEXITCODE)" }
	} finally {
		Remove-Item Env:GOOS   -ErrorAction SilentlyContinue
		Remove-Item Env:GOARCH -ErrorAction SilentlyContinue
	}
	Write-OK "$outFull"
	return $outFull
}

# ── Package-linux target ────────────────────────────────────────────────────
function Invoke-PackageLinux {
	Write-Step "Packaging Linux release artifacts"

	# Build both linux arches first (dependencies).
	$amd64Bin = Invoke-Build -GoOS 'linux' -GoArch 'amd64' -OutDir "$DistDir/linux-amd64" -BinName $AppName
	$arm64Bin = Invoke-Build -GoOS 'linux' -GoArch 'arm64' -OutDir "$DistDir/linux-arm64" -BinName $AppName

	$installScript = 'scripts/install-linux.sh'
	if (-not (Test-Path $installScript)) {
		throw "$installScript not found - cannot package release."
	}

	if (Test-Path $RelDir) { Remove-Item -Recurse -Force $RelDir }
	$null = New-Item -ItemType Directory -Force "$RelDir/linux-amd64"
	$null = New-Item -ItemType Directory -Force "$RelDir/linux-arm64"

	Copy-Item $installScript "$RelDir/install-linux.sh" -Force
	Copy-Item $amd64Bin      "$RelDir/linux-amd64/$AppName" -Force
	Copy-Item $arm64Bin      "$RelDir/linux-arm64/$AppName" -Force

	# SHA-256 — install-linux.sh fetches this alongside the binary.
	foreach ($arch in @('linux-amd64', 'linux-arm64')) {
		$binPath = "$RelDir/$arch/$AppName"
		$hash = (Get-FileHash -Algorithm SHA256 $binPath).Hash.ToLowerInvariant()
		"$hash  $AppName" | Set-Content -Path "$binPath.sha256" -Encoding ASCII -NoNewline
		Write-OK "$arch SHA-256: $hash"
	}

	Write-Host ""
	Write-Host "Release artifacts ready in $RelDir/" -ForegroundColor Green
	Write-Host "  install-linux.sh                          -> host at  /downloads/server-agents/install-linux.sh"
	Write-Host "  linux-amd64/$AppName[.sha256]   -> host at  /downloads/server-agents/linux-amd64/"
	Write-Host "  linux-arm64/$AppName[.sha256]   -> host at  /downloads/server-agents/linux-arm64/"
}

# ── Dispatch ─────────────────────────────────────────────────────────────────
$hostOutput = $null

foreach ($t in $Targets) {
	switch -Regex ($t.ToLowerInvariant()) {
		'^host$' {
			$hostOS = if ($IsWindows -or $env:OS -eq 'Windows_NT') { 'windows' } else { 'linux' }
			$ext = if ($hostOS -eq 'windows') { '.exe' } else { '' }
			$hostOutput = Invoke-Build -GoOS $hostOS -GoArch 'amd64' -OutDir "$DistDir/host" -BinName "$AppName$ext"
		}
		'^windows$|^windows-amd64$' {
			[void](Invoke-Build -GoOS 'windows' -GoArch 'amd64' -OutDir "$DistDir/windows-amd64" -BinName "$AppName.exe")
		}
		'^linux$|^linux-amd64$' {
			[void](Invoke-Build -GoOS 'linux' -GoArch 'amd64' -OutDir "$DistDir/linux-amd64" -BinName $AppName)
		}
		'^linux-arm64$' {
			[void](Invoke-Build -GoOS 'linux' -GoArch 'arm64' -OutDir "$DistDir/linux-arm64" -BinName $AppName)
		}
		'^darwin$|^darwin-amd64$' {
			[void](Invoke-Build -GoOS 'darwin' -GoArch 'amd64' -OutDir "$DistDir/darwin-amd64" -BinName $AppName)
		}
		'^darwin-arm64$' {
			[void](Invoke-Build -GoOS 'darwin' -GoArch 'arm64' -OutDir "$DistDir/darwin-arm64" -BinName $AppName)
		}
		'^all$' {
			[void](Invoke-Build -GoOS 'windows' -GoArch 'amd64' -OutDir "$DistDir/windows-amd64" -BinName "$AppName.exe")
			[void](Invoke-Build -GoOS 'linux'   -GoArch 'amd64' -OutDir "$DistDir/linux-amd64"   -BinName $AppName)
			[void](Invoke-Build -GoOS 'linux'   -GoArch 'arm64' -OutDir "$DistDir/linux-arm64"   -BinName $AppName)
			[void](Invoke-Build -GoOS 'darwin'  -GoArch 'amd64' -OutDir "$DistDir/darwin-amd64"  -BinName $AppName)
			[void](Invoke-Build -GoOS 'darwin'  -GoArch 'arm64' -OutDir "$DistDir/darwin-arm64"  -BinName $AppName)
		}
		'^package-linux$' {
			Invoke-PackageLinux
		}
		default {
			throw "Unknown target '$t'. Valid: host, windows, linux, linux-arm64, darwin, darwin-arm64, all, package-linux"
		}
	}
}

if ($Run) {
	if (-not $hostOutput) {
		$hostOS = if ($IsWindows -or $env:OS -eq 'Windows_NT') { 'windows' } else { 'linux' }
		$ext = if ($hostOS -eq 'windows') { '.exe' } else { '' }
		$hostOutput = Invoke-Build -GoOS $hostOS -GoArch 'amd64' -OutDir "$DistDir/host" -BinName "$AppName$ext"
	}
	Write-Step "Launching $hostOutput"
	& $hostOutput
}
