import { useCallback, useEffect, useState } from "react";
import { api, onEvent } from "@/lib/api";
// useLockoutState mirrors the backend's persisted lockout marker into
// React state. It performs the initial fetch on mount and subscribes
// to `lockout:state` so a 401 detected by a background goroutine
// flips the UI immediately — no full page reload needed.
//
// A `null` payload on the event means "lockout cleared" (e.g. after
// the operator's Check status succeeded). We treat the absence of a
// state the same as the absence of the marker on disk.
export function useLockoutState() {
    const [state, setState] = useState(null);
    const [loading, setLoading] = useState(true);
    const refresh = useCallback(async () => {
        try {
            const next = await api.GetLockoutState();
            setState(next ?? null);
        }
        catch {
            // If the binding isn't yet bound (very early on first render)
            // we'll be retried by the eventual event.
            setState(null);
        }
        finally {
            setLoading(false);
        }
    }, []);
    useEffect(() => {
        refresh();
        const off = onEvent("lockout:state", (payload) => {
            setState(payload ?? null);
            setLoading(false);
        });
        return off;
    }, [refresh]);
    return { state, loading, refresh };
}
