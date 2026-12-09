// Package events is a thin pub/sub helper that lets services emit
// typed notifications which the Wails layer forwards to the React UI
// via runtime.EventsEmit. Decoupling it through this package means
// services don't import wails directly and stay testable.
package events

import (
	"context"
	"sync"
)

// Topic enumerates the event names emitted to the frontend. Keep
// these in sync with the strings on the React side (frontend/src/lib/events.ts).
type Topic string

const (
	TopicConnectionStatus Topic = "connection:status"
	TopicQueueUpdated     Topic = "queue:updated"
	TopicDownloadProgress Topic = "download:progress"
	TopicDownloadDone     Topic = "download:completed"
	TopicServersRefreshed Topic = "servers:refreshed"
	TopicLogLine          Topic = "log:line"
	TopicNotice           Topic = "notice"

	// TopicLockout fires whenever the lockout state changes — either a
	// fresh 401-with-reason arrives, or the operator successfully clears
	// a DEACTIVATED lockout. Payload is the lockout.State JSON struct, or
	// `null` when the lockout is cleared.
	TopicLockout Topic = "lockout:state"
)

// Event is the wire envelope. `Data` is whatever JSON-serialisable
// struct each topic agrees on (see types.go on the frontend).
type Event struct {
	Topic Topic       `json:"topic"`
	Data  interface{} `json:"data,omitempty"`
}

// Emitter is what wails (and tests) implement. The real impl wraps
// runtime.EventsEmit; tests can capture events in a slice.
type Emitter interface {
	Emit(topic Topic, data interface{})
}

// Bus is a fan-out emitter: any number of subscribers receive every
// event. Used by both the Wails runtime adapter and any internal
// listener (e.g. a desktop-toast service if added later).
type Bus struct {
	mu   sync.RWMutex
	subs []Emitter
}

// NewBus returns a ready Bus with zero subscribers.
func NewBus() *Bus { return &Bus{} }

// Subscribe registers an Emitter to receive every future event.
func (b *Bus) Subscribe(e Emitter) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.subs = append(b.subs, e)
}

// Emit fan-outs to every subscriber. Safe for concurrent use.
func (b *Bus) Emit(topic Topic, data interface{}) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	for _, s := range b.subs {
		s.Emit(topic, data)
	}
}

// ContextEmitter binds the bus to a context so background goroutines
// can drop events after shutdown without panicking. Not strictly
// required, but a tidy pattern.
type ContextEmitter struct {
	bus *Bus
	ctx context.Context
}

func WithContext(bus *Bus, ctx context.Context) *ContextEmitter {
	return &ContextEmitter{bus: bus, ctx: ctx}
}

func (c *ContextEmitter) Emit(topic Topic, data interface{}) {
	if c.ctx.Err() != nil {
		return
	}
	c.bus.Emit(topic, data)
}
