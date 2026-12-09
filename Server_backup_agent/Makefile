.PHONY: build build-windows build-linux build-linux-arm64 build-darwin build-darwin-arm64 build-all package-linux clean run vet test help dev-bin

# ── Variables ─────────────────────────────────────────────────────────────────
APP_NAME     := ekbak
CMD_PATH     := ./cmd/agent
DIST_DIR     := ./dist
BIN_DIR      := ./bin
VERSION      := 1.0.0
BUILD_DATE   := $(shell date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)
GIT_COMMIT   := $(shell git rev-parse --short HEAD 2>/dev/null || echo none)
LDFLAGS      := -ldflags "-s -w -X main.Version=$(VERSION) -X main.BuildDate=$(BUILD_DATE) -X main.GitCommit=$(GIT_COMMIT)"

# ── Default build (current host platform → dist/<os>-<arch>/) ────────────────
#
# Each platform target writes to its own dist/<os>-<arch>/ directory so
# you can drop the whole folder onto a target server without renaming
# anything. The binary name stays `ekbak` (or `.exe` on Windows) —
# this is what the registration / install scripts expect.
build:
	@echo "Building $(APP_NAME) for current platform..."
	go build $(LDFLAGS) -o $(DIST_DIR)/host/$(APP_NAME)$(if $(filter windows,$(GOOS)),.exe,) $(CMD_PATH)
	@echo "Done: $(DIST_DIR)/host/"

# ── Cross-platform builds — each lands in dist/<os>-<arch>/ ──────────────────
build-windows:
	@echo "Building $(APP_NAME) for Windows (amd64)..."
	@mkdir -p $(DIST_DIR)/windows-amd64
	GOOS=windows GOARCH=amd64 go build $(LDFLAGS) -o $(DIST_DIR)/windows-amd64/$(APP_NAME).exe $(CMD_PATH)
	@echo "Done: $(DIST_DIR)/windows-amd64/$(APP_NAME).exe"

build-linux:
	@echo "Building $(APP_NAME) for Linux (amd64)..."
	@mkdir -p $(DIST_DIR)/linux-amd64
	GOOS=linux GOARCH=amd64 go build $(LDFLAGS) -o $(DIST_DIR)/linux-amd64/$(APP_NAME) $(CMD_PATH)
	@echo "Done: $(DIST_DIR)/linux-amd64/$(APP_NAME)"

build-linux-arm64:
	@echo "Building $(APP_NAME) for Linux (arm64)..."
	@mkdir -p $(DIST_DIR)/linux-arm64
	GOOS=linux GOARCH=arm64 go build $(LDFLAGS) -o $(DIST_DIR)/linux-arm64/$(APP_NAME) $(CMD_PATH)
	@echo "Done: $(DIST_DIR)/linux-arm64/$(APP_NAME)"

build-darwin:
	@echo "Building $(APP_NAME) for macOS (amd64)..."
	@mkdir -p $(DIST_DIR)/darwin-amd64
	GOOS=darwin GOARCH=amd64 go build $(LDFLAGS) -o $(DIST_DIR)/darwin-amd64/$(APP_NAME) $(CMD_PATH)
	@echo "Done: $(DIST_DIR)/darwin-amd64/$(APP_NAME)"

build-darwin-arm64:
	@echo "Building $(APP_NAME) for macOS (arm64)..."
	@mkdir -p $(DIST_DIR)/darwin-arm64
	GOOS=darwin GOARCH=arm64 go build $(LDFLAGS) -o $(DIST_DIR)/darwin-arm64/$(APP_NAME) $(CMD_PATH)
	@echo "Done: $(DIST_DIR)/darwin-arm64/$(APP_NAME)"

build-all: build-windows build-linux build-linux-arm64 build-darwin build-darwin-arm64
	@echo ""
	@echo "All platform builds complete. Layout:"
	@echo "  dist/windows-amd64/$(APP_NAME).exe"
	@echo "  dist/linux-amd64/$(APP_NAME)"
	@echo "  dist/linux-arm64/$(APP_NAME)"
	@echo "  dist/darwin-amd64/$(APP_NAME)"
	@echo "  dist/darwin-arm64/$(APP_NAME)"

# ── Release packaging ─────────────────────────────────────────────────────────
#
# `package-linux` produces a hand-off-able folder containing everything
# the Monitool backend team needs to host the one-liner installer:
#
#   dist/release/
#   ├── install-linux.sh                          → host at  /downloads/server-agents/install-linux.sh
#   ├── linux-amd64/
#   │   ├── ekbak                                 → host at  /downloads/server-agents/linux-amd64/ekbak
#   │   └── ekbak.sha256
#   └── linux-arm64/
#       ├── ekbak                                 → host at  /downloads/server-agents/linux-arm64/ekbak
#       └── ekbak.sha256
#
# The install script downloads the .sha256 alongside the binary and
# refuses to install on mismatch — supply-chain protection.
RELEASE_DIR := $(DIST_DIR)/release

package-linux: build-linux build-linux-arm64
	@echo "Packaging Linux release artifacts..."
	@rm -rf $(RELEASE_DIR)
	@mkdir -p $(RELEASE_DIR)/linux-amd64 $(RELEASE_DIR)/linux-arm64
	cp scripts/install-linux.sh $(RELEASE_DIR)/install-linux.sh
	cp $(DIST_DIR)/linux-amd64/$(APP_NAME) $(RELEASE_DIR)/linux-amd64/$(APP_NAME)
	cp $(DIST_DIR)/linux-arm64/$(APP_NAME) $(RELEASE_DIR)/linux-arm64/$(APP_NAME)
	@cd $(RELEASE_DIR)/linux-amd64 && sha256sum $(APP_NAME) > $(APP_NAME).sha256
	@cd $(RELEASE_DIR)/linux-arm64 && sha256sum $(APP_NAME) > $(APP_NAME).sha256
	@chmod 0755 $(RELEASE_DIR)/install-linux.sh
	@echo ""
	@echo "Release artifacts ready in $(RELEASE_DIR)/"
	@echo "  install-linux.sh                          → host at  /downloads/server-agents/install-linux.sh"
	@echo "  linux-amd64/$(APP_NAME)[.sha256]   → host at  /downloads/server-agents/linux-amd64/"
	@echo "  linux-arm64/$(APP_NAME)[.sha256]   → host at  /downloads/server-agents/linux-arm64/"

# ── Dev shortcut: writes Windows .exe to ./bin (so old `cd bin && ./ekbak.exe`
# muscle memory keeps working). The source-of-truth releases live under dist/.
dev-bin:
	@echo "Dev build → bin/$(APP_NAME).exe"
	go build $(LDFLAGS) -o $(BIN_DIR)/$(APP_NAME).exe $(CMD_PATH)
	@echo "Done."

# ── Development ───────────────────────────────────────────────────────────────
run:
	go run $(CMD_PATH)

vet:
	go vet ./...

test:
	go test ./... -count=1

# ── Cleanup ───────────────────────────────────────────────────────────────────
clean:
	rm -rf $(DIST_DIR) $(BIN_DIR)
	@echo "Cleaned dist/ and bin/."

help:
	@echo "Targets:"
	@echo "  build              — host platform → dist/host/"
	@echo "  build-windows      — Windows amd64 → dist/windows-amd64/"
	@echo "  build-linux        — Linux amd64 → dist/linux-amd64/"
	@echo "  build-linux-arm64  — Linux arm64 → dist/linux-arm64/"
	@echo "  build-darwin       — macOS amd64 → dist/darwin-amd64/"
	@echo "  build-darwin-arm64 — macOS arm64 → dist/darwin-arm64/"
	@echo "  build-all          — every platform above"
	@echo "  package-linux      — bundle install-linux.sh + linux-amd64/arm64 binaries + SHA-256 into dist/release/"
	@echo "  dev-bin            — Windows .exe in ./bin (legacy dev path)"
	@echo "  run                — go run (no binary written)"
	@echo "  vet | test         — quality gates"
	@echo "  clean              — wipe dist/ and bin/"
