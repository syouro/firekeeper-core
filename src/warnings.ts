import type { AgentPlugs, AgentWarning } from "./types.js";

export type Warn = (warning: AgentWarning) => void;

export function warningReporter(onWarning: AgentPlugs["onWarning"]): Warn {
  return warning => {
    try {
      if (onWarning) void Promise.resolve(onWarning(warning)).catch(() => {});
      else process.emitWarning(warning.message, { code: warning.code });
    } catch { /* Diagnostics must never change a turn's outcome. */ }
  };
}
