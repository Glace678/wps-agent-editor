export type { DebugBreakpoint, DebugCommand } from './generated'

/**
 * UI-narrowed view over `src/types/generated/CodeRunResult.ts` with known `errorCode` literals.
 */
export interface CodeRunResult {
  success: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  command: string
  durationMs: number
  errorCode?: 'unsupported' | 'runtime-missing' | 'timeout' | 'failed'
}

export interface DebugFrame {
  index: number
  name: string
  file: string
  line: number
  column: number
}

export interface DebugVariable {
  name: string
  value: string
}

export type DebugStatus = 'idle' | 'starting' | 'running' | 'paused' | 'error'

export type DebugEvent =
  | { event: 'started'; kind: 'node' | 'python' }
  | { event: 'paused'; reason: string; frames: DebugFrame[]; variables: DebugVariable[] }
  | { event: 'resumed' }
  | { event: 'output'; kind: 'stdout' | 'stderr'; text: string }
  | { event: 'breakpoint-verified'; file: string; line: number }
  | { event: 'eval-result'; id: string; result?: string; error?: string }
  // wps_10 D2: error events identify themselves by a stable messageKey the
  // renderer localizes; `message` remains only for older backends/diagnostics.
  | { event: 'error'; messageKey?: string; message?: string }
  | { event: 'exit'; code: number | null }

export type RoutedDebugEvent = DebugEvent & {
  sessionId: string
  windowLabel: string
}

/**
 * UI-narrowed view over `src/types/generated/DebugStartResult.ts` with known `kind`/`error` literals.
 */
export interface DebugStartResult {
  ok: boolean
  kind?: 'node' | 'python'
  error?: 'unsupported' | 'failed' | string
  sessionId?: string
}
