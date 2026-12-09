import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";
export function useSetupStatus() {
    const [status, setStatus] = useState(null);
    const [loading, setLoading] = useState(true);
    const refresh = useCallback(async () => {
        try {
            setStatus(await api.GetSetupStatus());
        }
        finally {
            setLoading(false);
        }
    }, []);
    useEffect(() => {
        refresh();
    }, [refresh]);
    return { status, loading, refresh };
}
