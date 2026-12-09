package app

import (
	"context"

	wruntime "github.com/wailsapp/wails/v2/pkg/runtime"

	"github.com/dbbackuptool/collector/internal/events"
)

// runtimeEmitter forwards bus events into Wails' frontend channel.
// It's the only place the rest of the codebase depends on the wails
// runtime package — keeping the coupling here means tests can swap
// in a capturing emitter.
type runtimeEmitter struct {
	ctx context.Context
}

func newRuntimeEmitter(ctx context.Context) events.Emitter {
	return &runtimeEmitter{ctx: ctx}
}

func (r *runtimeEmitter) Emit(topic events.Topic, data interface{}) {
	if r.ctx == nil || r.ctx.Err() != nil {
		return
	}
	wruntime.EventsEmit(r.ctx, string(topic), data)
}
