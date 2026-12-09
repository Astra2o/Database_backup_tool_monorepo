import { useCallback, useEffect, useState } from "react";
import { api, onEvent, type ConnectionStatus } from "@/lib/api";

export function useConnection() {
  const [status, setStatus] = useState<ConnectionStatus | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await api.GetConnectionStatus();
      setStatus(next);
    } catch {
      // Bindings may not be ready yet during initial render.
    }
  }, []);

  useEffect(() => {
    refresh();
    const off = onEvent<ConnectionStatus>("connection:status", (s) => setStatus(s));
    const id = window.setInterval(refresh, 15_000);
    return () => {
      off();
      window.clearInterval(id);
    };
  }, [refresh]);

  return { status, refresh };
}
