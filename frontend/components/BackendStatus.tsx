"use client";

import { createContext, useContext, useEffect, useState } from "react";
import type { BackendStatus } from "@backend/types";

const BackendStatusContext = createContext<BackendStatus | null>(null);

/** App-wide backend status, so UI copy names the backends actually in use. */
export function BackendStatusProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<BackendStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/memory")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d?.backends) setStatus(d.backends as BackendStatus);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <BackendStatusContext.Provider value={status}>{children}</BackendStatusContext.Provider>
  );
}

/** null until the first status response arrives. */
export function useBackendStatus(): BackendStatus | null {
  return useContext(BackendStatusContext);
}

/** Name of the memory backend; neutral while the status is unknown. */
export function memoryName(status: BackendStatus | null): string {
  if (!status) return "memory";
  return status.memory === "hindsight" ? "Hindsight" : "local memory";
}

/** Name of whatever writes the suggestion; neutral while the status is unknown. */
export function generatorName(status: BackendStatus | null): string {
  if (!status) return "the generator";
  return status.llm === "groq" ? "Groq" : "the local generator";
}
