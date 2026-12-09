//go:build !windows

package tray

import "context"

func startPlatform(_ *Manager) {}

func hideToTrayPlatform(ctx context.Context) {
	_ = ctx
}

func showFromTrayPlatform(ctx context.Context) {
	_ = ctx
}
