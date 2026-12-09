// Thin TypeScript wrapper around the methods Wails generates on the
// `window.go.app.Bindings` object. Wails creates these shims at build
// time from `internal/app/bindings.go`; we hand-mirror the shapes here
// so the React components have types without depending on the
// generated `wailsjs/` files (which only exist after a `wails dev` /
// `wails build` step).
function backend() {
    const b = window.go?.app?.Bindings;
    if (!b) {
        throw new Error("Wails bindings not available. Run via `wails dev` or built binary.");
    }
    return b;
}
export const api = new Proxy({}, {
    get(_t, prop) {
        return (...args) => {
            const b = backend();
            const fn = b[prop];
            if (typeof fn !== "function") {
                return Promise.reject(new Error(`Unknown binding: ${prop}`));
            }
            return fn.apply(b, args);
        };
    },
});
export function onEvent(topic, handler) {
    if (!window.runtime?.EventsOn) {
        return () => { };
    }
    return window.runtime.EventsOn(topic, (data) => handler(data));
}
