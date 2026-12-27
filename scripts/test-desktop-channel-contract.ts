import assert from 'node:assert/strict'
import { invalidatePreparedFileCache, readWordBuffer, toArrayBuffer } from '../src/lightweight-office/utils/file-io'
import { base64ToBytes, decodeWae1, encodeWae1 } from '../src/platform/binary'
import { desktopApi } from '../src/platform/desktop'
import { subscribeDesktopEvent } from '../src/platform/subscription'
import { configureTauriBindings, desktopTransport } from '../src/platform/transport'
import { useAgentStore } from '../src/stores/agent.store'
import { handleDebugEvent, useDebugStore } from '../src/stores/debug.store'
import { useEditorStore } from '../src/stores/editor.store'
import type { DesktopChannel, InvokeBody } from '../src/types/desktop-api'

let nextChannelId = 0
class MockChannel<T> implements DesktopChannel<T> {
  readonly id = ++nextChannelId
  onmessage: ((message: T) => void) | null

  constructor(handler?: (message: T) => void) {
    this.onmessage = handler ?? null
  }

  toJSON(): string {
    return `mock-channel:${this.id}`
  }
}

// Simulates Tauri v2 Channel which invokes its internal callback unconditionally
// without a null guard, throwing TypeError if onmessage was set to null.
class StrictTauriChannel<T> implements DesktopChannel<T> {
  readonly id = ++nextChannelId
  private __onmessage: (message: T) => void

  constructor(handler?: (message: T) => void) {
    this.__onmessage = handler ?? (() => undefined)
  }

  get onmessage(): ((message: T) => void) | null {
    return this.__onmessage
  }

  set onmessage(handler: ((message: T) => void) | null) {
    this.__onmessage = handler as (message: T) => void
  }

  deliver(message: T): void {
    this.__onmessage(message)
  }

  toJSON(): string {
    return `__CHANNEL__:${this.id}`
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function emitChannel(channel: DesktopChannel<unknown>, payload: unknown): void {
  const handler = channel.onmessage
  assert.equal(typeof handler, 'function', 'Channel onmessage must remain a callable function')
  if (typeof handler === 'function') {
    handler(payload)
  }
}

function assertChannelDetached(
  channel: DesktopChannel<unknown>,
  previousHandler: DesktopChannel<unknown>['onmessage'],
  message: string,
): void {
  assert.equal(typeof channel.onmessage, 'function', `${message} (must remain callable)`)
  assert.notEqual(channel.onmessage, previousHandler, `${message} (must release original handler)`)
}

const channels: DesktopChannel<unknown>[] = []
const taskRequests: unknown[] = []
configureTauriBindings({
  channel: MockChannel,
  listen: async () => () => undefined,
  invoke: async <T>(command: string, args?: InvokeBody): Promise<T> => {
    const payload = args as Record<string, unknown> | undefined
    const channel = payload?.onEvent as DesktopChannel<unknown> | undefined
    if (channel) channels.push(channel)
    if (command === 'process_terminal_start') {
      return { started: true, cwd: '.', sessionId: (payload?.request as { sessionId: string }).sessionId } as T
    }
    if (command === 'process_debug_start') {
      return { ok: true, kind: 'node', sessionId: `debug-${channels.length}` } as T
    }
    if (command === 'agents_chat') {
      const request = payload?.request as { runId: string }
      if (request.runId === 'agent-1') {
        channel?.onmessage?.({ runId: 'agent-2' })
        channel?.onmessage?.({ runId: 'agent-1' })
      }
      return { success: true, runId: `agent-${channels.length}` } as T
    }
    if (command === 'agents_run_task') {
      const request = payload?.request as { runId: string }
      taskRequests.push(request)
      const otherRunId = request.runId === 'collaboration-directed'
        ? 'collaboration-parallel'
        : 'collaboration-directed'
      channel?.onmessage?.({ runId: otherRunId })
      channel?.onmessage?.({ runId: request.runId })
      return [] as T
    }
    if (command === 'files_session_load') {
      return {
        mainDirectory: { path: 'C:\\workspace', grantId: 'dir-main-grant' },
        currentDirectory: { path: 'C:\\workspace', grantId: 'dir-current-grant' },
        recentDirectories: [{ path: 'C:\\workspace', grantId: 'dir-recent-grant' }],
        openFiles: [{ path: 'C:\\workspace\\restored.txt', grantId: 'session-writable-grant' }],
        activeFile: 'C:\\workspace\\restored.txt',
      } as T
    }
    if (command === 'files_get_recent') {
      return [
        {
          path: 'C:\\workspace\\restored.txt',
          name: 'restored.txt',
          extension: 'txt',
          modifiedAt: 1,
          size: 10,
          grantId: 'recent-readonly-grant',
        },
      ] as T
    }
    if (command === 'files_stat') {
      return {
        exists: true,
        size: 2,
        modifiedAt: 100,
        createdAt: 100,
        extension: 'docx',
      } as T
    }
    if (command === 'documents_prepare_word') {
      return encodeWae1({
        convertedFromLegacy: false,
        converter: null,
        nativeConversionFailed: false,
        normalizedLegacyImageCount: 2,
        normalizedTableCount: 3,
        removedUnderlineRunCount: 4,
        normalizedWmfCount: 0,
      }, new Uint8Array([0x50, 0x4b])) as T
    }
    throw new Error(`Unexpected command: ${command}`)
  },
})

async function testBoundedChannelDetachment(): Promise<void> {
  const captured: DesktopChannel<unknown>[] = []
  const delivered: string[] = []
  let pendingChat: Deferred<{ success: boolean; runId: string }> | undefined
  let pendingTask: Deferred<unknown[]> | undefined

  configureTauriBindings({
    channel: MockChannel,
    listen: async () => () => undefined,
    invoke: async <T>(command: string, args?: InvokeBody): Promise<T> => {
      const payload = args as Record<string, unknown> | undefined
      if (payload?.onEvent) captured.push(payload.onEvent as DesktopChannel<unknown>)
      if (command === 'agents_chat') {
        pendingChat = createDeferred<{ success: boolean; runId: string }>()
        return pendingChat.promise as Promise<T>
      }
      if (command === 'agents_run_task') {
        pendingTask = createDeferred<unknown[]>()
        return pendingTask.promise as Promise<T>
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  // 1. agents.chat resolves -> delivers while pending, detaches in finally
  const chatResolvePromise = desktopApi.agents.chat({
    agentId: 'agent',
    messages: [],
    conversationId: undefined,
    runId: 'chat-ok',
    onEvent: (event) => delivered.push(event.runId),
  })
  const chatResolveChannel = captured[0]
  const chatResolveActiveHandler = chatResolveChannel.onmessage
  assert.equal(typeof chatResolveActiveHandler, 'function')
  chatResolveChannel.onmessage?.({ runId: 'chat-other' })
  chatResolveChannel.onmessage?.({ runId: 'chat-ok' })
  assert.deepEqual(delivered, ['chat-ok'])
  pendingChat!.resolve({ success: true, runId: 'chat-ok' })
  await chatResolvePromise
  assertChannelDetached(chatResolveChannel, chatResolveActiveHandler, 'agents.chat must detach onmessage on resolution')
  emitChannel(chatResolveChannel, { runId: 'chat-ok' })
  assert.deepEqual(delivered, ['chat-ok'])

  // 2. agents.chat rejects -> detaches in finally
  const chatRejectPromise = desktopApi.agents.chat({
    agentId: 'agent',
    messages: [],
    conversationId: undefined,
    runId: 'chat-fail',
    onEvent: (event) => delivered.push(event.runId),
  })
  const chatRejectChannel = captured[1]
  const chatRejectActiveHandler = chatRejectChannel.onmessage
  assert.equal(typeof chatRejectActiveHandler, 'function')
  pendingChat!.reject(new Error('chat failed'))
  await assert.rejects(chatRejectPromise, /chat failed/)
  assertChannelDetached(chatRejectChannel, chatRejectActiveHandler, 'agents.chat must detach onmessage on rejection')
  emitChannel(chatRejectChannel, { runId: 'chat-fail' })
  assert.deepEqual(delivered, ['chat-ok'])

  // 3. agents.runTask resolves -> delivers while pending, detaches in finally
  const taskResolvePromise = desktopApi.agents.runTask({
    agentIds: ['agent'],
    task: 'resolve test',
    runId: 'task-ok',
    rootAgentId: 'agent',
    mode: 'directed',
    onEvent: (event) => delivered.push(event.runId),
  })
  const taskResolveChannel = captured[2]
  const taskResolveActiveHandler = taskResolveChannel.onmessage
  assert.equal(typeof taskResolveActiveHandler, 'function')
  taskResolveChannel.onmessage?.({ runId: 'task-other' })
  taskResolveChannel.onmessage?.({ runId: 'task-ok' })
  assert.deepEqual(delivered, ['chat-ok', 'task-ok'])
  pendingTask!.resolve([])
  await taskResolvePromise
  assertChannelDetached(taskResolveChannel, taskResolveActiveHandler, 'agents.runTask must detach onmessage on resolution')
  emitChannel(taskResolveChannel, { runId: 'task-ok' })
  assert.deepEqual(delivered, ['chat-ok', 'task-ok'])

  // 4. agents.runTask rejects -> detaches in finally
  const taskRejectPromise = desktopApi.agents.runTask({
    agentIds: ['agent'],
    task: 'reject test',
    runId: 'task-fail',
    rootAgentId: 'agent',
    mode: 'parallel',
    onEvent: (event) => delivered.push(event.runId),
  })
  const taskRejectChannel = captured[3]
  const taskRejectActiveHandler = taskRejectChannel.onmessage
  assert.equal(typeof taskRejectActiveHandler, 'function')
  pendingTask!.reject(new Error('task failed'))
  await assert.rejects(taskRejectPromise, /task failed/)
  assertChannelDetached(taskRejectChannel, taskRejectActiveHandler, 'agents.runTask must detach onmessage on rejection')
  emitChannel(taskRejectChannel, { runId: 'task-fail' })
  assert.deepEqual(delivered, ['chat-ok', 'task-ok'])
}

async function testLongLivedChannelCleanup(): Promise<void> {
  const captured: DesktopChannel<unknown>[] = []
  const delivered: string[] = []

  configureTauriBindings({
    channel: MockChannel,
    listen: async () => () => undefined,
    invoke: async <T>(command: string, args?: InvokeBody): Promise<T> => {
      const payload = args as Record<string, unknown> | undefined
      if (payload?.onEvent) captured.push(payload.onEvent as DesktopChannel<unknown>)
      if (command === 'process_debug_start') {
        const sessionId = (payload?.request as { sessionId: string }).sessionId
        if (sessionId === 'dbg-reject') throw new Error('debug spawn failed')
        if (sessionId === 'dbg-fail') return { ok: false, error: 'failed', sessionId } as T
        return { ok: true, kind: 'node', sessionId } as T
      }
      if (command === 'process_debug_stop') {
        return { success: true } as T
      }
      if (command === 'process_terminal_start') {
        const sessionId = (payload?.request as { sessionId: string }).sessionId
        if (sessionId === 'term-reject') throw new Error('terminal spawn failed')
        if (sessionId === 'term-fail') return { started: false, cwd: '.', sessionId } as T
        return { started: true, cwd: '.', sessionId } as T
      }
      if (command === 'process_terminal_kill') {
        return { success: true } as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  desktopApi.files.registerGrant({ path: 'C:\\workspace\\example.ts', grantId: 'debug-grant' })

  // Debug: stays active after ok:true, detaches on debugStop
  await desktopApi.process.debugStart('dbg-stop', 'C:\\workspace\\example.ts', [], (event) => {
    delivered.push(`${event.sessionId}:${event.event}`)
  })
  const dbgStopChannel = captured[0]
  const dbgStopActiveHandler = dbgStopChannel.onmessage
  assert.equal(typeof dbgStopActiveHandler, 'function', 'debugStart must keep channel active on success')
  dbgStopChannel.onmessage?.({ sessionId: 'dbg-stop', windowLabel: 'main', event: 'resumed' })
  assert.deepEqual(delivered, ['dbg-stop:resumed'])
  await desktopApi.process.debugStop('dbg-stop')
  assertChannelDetached(dbgStopChannel, dbgStopActiveHandler, 'debugStop must detach session channel')
  emitChannel(dbgStopChannel, { sessionId: 'dbg-stop', windowLabel: 'main', event: 'resumed' })
  assert.deepEqual(delivered, ['dbg-stop:resumed'])

  // Debug: detaches after exit event (delivering exit first)
  await desktopApi.process.debugStart('dbg-exit', 'C:\\workspace\\example.ts', [], (event) => {
    delivered.push(`${event.sessionId}:${event.event}`)
  })
  const dbgExitChannel = captured[1]
  const dbgExitActiveHandler = dbgExitChannel.onmessage
  dbgExitChannel.onmessage?.({ sessionId: 'dbg-exit', windowLabel: 'main', event: 'exit', code: 0 })
  assert.deepEqual(delivered, ['dbg-stop:resumed', 'dbg-exit:exit'])
  assertChannelDetached(dbgExitChannel, dbgExitActiveHandler, 'debug exit event must detach session channel')
  emitChannel(dbgExitChannel, { sessionId: 'dbg-exit', windowLabel: 'main', event: 'resumed' })
  assert.deepEqual(delivered, ['dbg-stop:resumed', 'dbg-exit:exit'])

  // Debug: detaches on startup rejection and ok:false failure
  await assert.rejects(
    desktopApi.process.debugStart('dbg-reject', 'C:\\workspace\\example.ts', [], (event) => {
      delivered.push(`${event.sessionId}:${event.event}`)
    }),
    /debug spawn failed/,
  )
  assert.equal(typeof captured[2].onmessage, 'function', 'debugStart rejection must keep channel callable')
  emitChannel(captured[2], { sessionId: 'dbg-reject', windowLabel: 'main', event: 'resumed' })
  assert.deepEqual(delivered, ['dbg-stop:resumed', 'dbg-exit:exit'])
  const dbgFailResult = await desktopApi.process.debugStart('dbg-fail', 'C:\\workspace\\example.ts', [], (event) => {
    delivered.push(`${event.sessionId}:${event.event}`)
  })
  assert.equal(dbgFailResult.ok, false)
  assert.equal(typeof captured[3].onmessage, 'function', 'debugStart ok:false must keep channel callable')
  emitChannel(captured[3], { sessionId: 'dbg-fail', windowLabel: 'main', event: 'resumed' })
  assert.deepEqual(delivered, ['dbg-stop:resumed', 'dbg-exit:exit'])

  // Terminal: stays active after started:true, detaches on terminalKill
  await desktopApi.process.terminalStart('term-kill', undefined, (event) => {
    delivered.push(`${event.sessionId}:${event.type}`)
  })
  const termKillChannel = captured[4]
  const termKillActiveHandler = termKillChannel.onmessage
  assert.equal(typeof termKillActiveHandler, 'function', 'terminalStart must keep channel active on success')
  termKillChannel.onmessage?.({ sessionId: 'term-kill', windowLabel: 'main', type: 'output', text: 'hi' })
  assert.equal(delivered.at(-1), 'term-kill:output')
  await desktopApi.process.terminalKill('term-kill')
  assertChannelDetached(termKillChannel, termKillActiveHandler, 'terminalKill must detach session channel')
  emitChannel(termKillChannel, { sessionId: 'term-kill', windowLabel: 'main', type: 'output', text: 'late' })
  assert.equal(delivered.at(-1), 'term-kill:output')

  // Terminal: detaches after exit event (delivering exit first)
  await desktopApi.process.terminalStart('term-exit', undefined, (event) => {
    delivered.push(`${event.sessionId}:${event.type}`)
  })
  const termExitChannel = captured[5]
  const termExitActiveHandler = termExitChannel.onmessage
  termExitChannel.onmessage?.({ sessionId: 'term-exit', windowLabel: 'main', type: 'exit', code: 0 })
  assert.equal(delivered.at(-1), 'term-exit:exit')
  assertChannelDetached(termExitChannel, termExitActiveHandler, 'terminal exit event must detach session channel')
  emitChannel(termExitChannel, { sessionId: 'term-exit', windowLabel: 'main', type: 'output', text: 'late' })
  assert.equal(delivered.at(-1), 'term-exit:exit')

  // Terminal: detaches on startup rejection and started:false failure
  await assert.rejects(
    desktopApi.process.terminalStart('term-reject', undefined, (event) => {
      delivered.push(`${event.sessionId}:${event.type}`)
    }),
    /terminal spawn failed/,
  )
  assert.equal(typeof captured[6].onmessage, 'function', 'terminalStart rejection must keep channel callable')
  emitChannel(captured[6], { sessionId: 'term-reject', windowLabel: 'main', type: 'output', text: 'late' })
  assert.equal(delivered.at(-1), 'term-exit:exit')
  const termFailResult = await desktopApi.process.terminalStart('term-fail', undefined, (event) => {
    delivered.push(`${event.sessionId}:${event.type}`)
  })
  assert.equal(termFailResult.started, false)
  assert.equal(typeof captured[7].onmessage, 'function', 'terminalStart started:false must keep channel callable')
  emitChannel(captured[7], { sessionId: 'term-fail', windowLabel: 'main', type: 'output', text: 'late' })
  assert.equal(delivered.at(-1), 'term-exit:exit')
}

async function testStrictTauriV2TrailingFrames(): Promise<void> {
  const captured: StrictTauriChannel<unknown>[] = []
  const delivered: string[] = []

  configureTauriBindings({
    channel: StrictTauriChannel,
    listen: async () => () => undefined,
    invoke: async <T>(command: string, args?: InvokeBody): Promise<T> => {
      const payload = args as Record<string, unknown> | undefined
      if (payload?.onEvent) captured.push(payload.onEvent as StrictTauriChannel<unknown>)
      if (command === 'agents_chat') return { success: true, runId: 'strict-chat' } as T
      if (command === 'agents_run_task') return [] as T
      if (command === 'process_debug_start') {
        const sessionId = (payload?.request as { sessionId: string }).sessionId
        return { ok: true, kind: 'node', sessionId } as T
      }
      if (command === 'process_debug_stop') return { success: true } as T
      if (command === 'process_terminal_start') {
        const sessionId = (payload?.request as { sessionId: string }).sessionId
        return { started: true, cwd: '.', sessionId } as T
      }
      if (command === 'process_terminal_kill') return { success: true } as T
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  desktopApi.files.registerGrant({ path: 'C:\\workspace\\example.ts', grantId: 'debug-grant' })

  // 1. agents.chat trailing frame after resolution
  await desktopApi.agents.chat({
    agentId: 'agent',
    messages: [],
    conversationId: undefined,
    runId: 'strict-chat',
    onEvent: (event) => delivered.push(`chat:${event.runId}`),
  })
  assert.doesNotThrow(() => captured[0].deliver({ runId: 'strict-chat' }))

  // 2. agents.runTask trailing frame after resolution
  await desktopApi.agents.runTask({
    agentIds: ['agent'],
    task: 'strict test',
    runId: 'strict-task',
    rootAgentId: 'agent',
    mode: 'directed',
    onEvent: (event) => delivered.push(`task:${event.runId}`),
  })
  assert.doesNotThrow(() => captured[1].deliver({ runId: 'strict-task' }))

  // 3. debugStop trailing frame
  await desktopApi.process.debugStart('strict-dbg-stop', 'C:\\workspace\\example.ts', [], (event) => {
    delivered.push(`dbg-stop:${event.event}`)
  })
  await desktopApi.process.debugStop('strict-dbg-stop')
  assert.doesNotThrow(() => captured[2].deliver({ sessionId: 'strict-dbg-stop', windowLabel: 'main', event: 'resumed' }))

  // 4. debug exit event trailing frame
  await desktopApi.process.debugStart('strict-dbg-exit', 'C:\\workspace\\example.ts', [], (event) => {
    delivered.push(`dbg-exit:${event.event}`)
  })
  captured[3].deliver({ sessionId: 'strict-dbg-exit', windowLabel: 'main', event: 'exit', code: 0 })
  assert.doesNotThrow(() => captured[3].deliver({ sessionId: 'strict-dbg-exit', windowLabel: 'main', event: 'resumed' }))

  // 5. terminalKill trailing frame
  await desktopApi.process.terminalStart('strict-term-kill', undefined, (event) => {
    delivered.push(`term-kill:${event.type}`)
  })
  await desktopApi.process.terminalKill('strict-term-kill')
  assert.doesNotThrow(() => captured[4].deliver({ sessionId: 'strict-term-kill', windowLabel: 'main', type: 'output', text: 'late' }))

  // 6. terminal exit event trailing frame
  await desktopApi.process.terminalStart('strict-term-exit', undefined, (event) => {
    delivered.push(`term-exit:${event.type}`)
  })
  captured[5].deliver({ sessionId: 'strict-term-exit', windowLabel: 'main', type: 'exit', code: 0 })
  assert.doesNotThrow(() => captured[5].deliver({ sessionId: 'strict-term-exit', windowLabel: 'main', type: 'output', text: 'late' }))

  assert.deepEqual(delivered, ['dbg-exit:exit', 'term-exit:exit'])

  // 7. Real TauriChannel adapter (SafeTauriChannel in transport.ts) guards external null/undefined writes
  const globalTarget = globalThis as unknown as { window?: unknown }
  const hadWindow = Object.prototype.hasOwnProperty.call(globalTarget, 'window')
  const previousWindow = globalTarget.window
  const registeredCallbacks = new Map<number, (message: unknown) => void>()
  let nextCbId = 100
  try {
    configureTauriBindings(undefined)
    globalTarget.window = {
      __TAURI_INTERNALS__: {
        transformCallback: (callback?: (message: unknown) => void) => {
          const id = nextCbId++
          if (callback) registeredCallbacks.set(id, callback)
          return id
        },
        unregisterCallback: (id: number) => {
          registeredCallbacks.delete(id)
        },
      },
    }
    const received: string[] = []
    const realChannel = desktopTransport.channel<string>((msg) => received.push(msg))
    assert.equal(realChannel.toJSON(), `__CHANNEL__:${realChannel.id}`)
    const tauriDispatch = registeredCallbacks.get(realChannel.id)
    assert.equal(typeof tauriDispatch, 'function')

    tauriDispatch!({ index: 0, message: 'live' })
    assert.deepEqual(received, ['live'])

    realChannel.onmessage = null
    assert.equal(typeof realChannel.onmessage, 'function', 'SafeTauriChannel must coerce null assignment to noop')
    assert.doesNotThrow(() => tauriDispatch!({ index: 1, message: 'after-null' }))

    realChannel.onmessage = undefined as unknown as null
    assert.equal(typeof realChannel.onmessage, 'function', 'SafeTauriChannel must coerce undefined assignment to noop')
    assert.doesNotThrow(() => tauriDispatch!({ index: 2, message: 'after-undefined' }))

    assert.deepEqual(received, ['live'])
  } finally {
    configureTauriBindings(undefined)
    if (hadWindow) {
      globalTarget.window = previousWindow
    } else {
      delete globalTarget.window
    }
  }
}

async function testStopRestartSameSessionIdRace(): Promise<void> {
  const captured: StrictTauriChannel<unknown>[] = []
  let pendingDebugStop: Deferred<{ success: boolean }> | undefined
  let pendingTerminalKill: Deferred<{ success: boolean }> | undefined

  configureTauriBindings({
    channel: StrictTauriChannel,
    listen: async () => () => undefined,
    invoke: async <T>(command: string, args?: InvokeBody): Promise<T> => {
      const payload = args as Record<string, unknown> | undefined
      if (payload?.onEvent) captured.push(payload.onEvent as StrictTauriChannel<unknown>)
      if (command === 'process_debug_start') {
        const sessionId = (payload?.request as { sessionId: string }).sessionId
        return { ok: true, kind: 'node', sessionId } as T
      }
      if (command === 'process_debug_stop') {
        pendingDebugStop = createDeferred<{ success: boolean }>()
        return pendingDebugStop.promise as Promise<T>
      }
      if (command === 'process_terminal_start') {
        const sessionId = (payload?.request as { sessionId: string }).sessionId
        return { started: true, cwd: '.', sessionId } as T
      }
      if (command === 'process_terminal_kill') {
        pendingTerminalKill = createDeferred<{ success: boolean }>()
        return pendingTerminalKill.promise as Promise<T>
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  desktopApi.files.registerGrant({ path: 'C:\\workspace\\example.ts', grantId: 'debug-grant' })

  // 1. Debug stop-restart race on the same sessionId
  const oldDbgEvents: string[] = []
  const newDbgEvents: string[] = []
  await desktopApi.process.debugStart('dbg-race', 'C:\\workspace\\example.ts', [], (event) => {
    oldDbgEvents.push(event.event)
  })
  const oldDbgChannel = captured[0]

  const oldDbgStopPromise = desktopApi.process.debugStop('dbg-race')
  const firstDebugStopDeferred = pendingDebugStop!

  await desktopApi.process.debugStart('dbg-race', 'C:\\workspace\\example.ts', [], (event) => {
    newDbgEvents.push(event.event)
  })
  const newDbgChannel = captured[1]

  firstDebugStopDeferred.resolve({ success: true })
  await oldDbgStopPromise

  // Old trailing frame must be ignored safely; new channel must keep receiving events
  assert.doesNotThrow(() => oldDbgChannel.deliver({ sessionId: 'dbg-race', windowLabel: 'main', event: 'resumed' }))
  newDbgChannel.deliver({ sessionId: 'dbg-race', windowLabel: 'main', event: 'resumed' })
  assert.deepEqual(oldDbgEvents, [])
  assert.deepEqual(newDbgEvents, ['resumed'])

  // Clean up new debug channel
  const cleanupDbgStop = desktopApi.process.debugStop('dbg-race')
  pendingDebugStop!.resolve({ success: true })
  await cleanupDbgStop
  assert.doesNotThrow(() => newDbgChannel.deliver({ sessionId: 'dbg-race', windowLabel: 'main', event: 'resumed' }))
  assert.deepEqual(newDbgEvents, ['resumed'])

  // 2. Terminal kill-restart race on the same sessionId
  const oldTermEvents: string[] = []
  const newTermEvents: string[] = []
  await desktopApi.process.terminalStart('term-race', undefined, (event) => {
    oldTermEvents.push(event.type)
  })
  const oldTermChannel = captured[2]

  const oldTermKillPromise = desktopApi.process.terminalKill('term-race')
  const firstTerminalKillDeferred = pendingTerminalKill!

  await desktopApi.process.terminalStart('term-race', undefined, (event) => {
    newTermEvents.push(event.type)
  })
  const newTermChannel = captured[3]

  firstTerminalKillDeferred.resolve({ success: true })
  await oldTermKillPromise

  assert.doesNotThrow(() => oldTermChannel.deliver({ sessionId: 'term-race', windowLabel: 'main', type: 'output', text: 'stale' }))
  newTermChannel.deliver({ sessionId: 'term-race', windowLabel: 'main', type: 'output', text: 'live' })
  assert.deepEqual(oldTermEvents, [])
  assert.deepEqual(newTermEvents, ['output'])

  // Clean up new terminal channel
  const cleanupTermKill = desktopApi.process.terminalKill('term-race')
  pendingTerminalKill!.resolve({ success: true })
  await cleanupTermKill
  assert.doesNotThrow(() => newTermChannel.deliver({ sessionId: 'term-race', windowLabel: 'main', type: 'output', text: 'late' }))
  assert.deepEqual(newTermEvents, ['output'])
}

async function testStopNonExistentSessionDoesNotDetachLaterStart(): Promise<void> {
  const captured: DesktopChannel<unknown>[] = []
  let pendingDebugStop: Deferred<{ success: boolean }> | undefined
  let pendingTerminalKill: Deferred<{ success: boolean }> | undefined

  configureTauriBindings({
    channel: MockChannel,
    listen: async () => () => undefined,
    invoke: async <T>(command: string, args?: InvokeBody): Promise<T> => {
      const payload = args as Record<string, unknown> | undefined
      if (payload?.onEvent) captured.push(payload.onEvent as DesktopChannel<unknown>)
      if (command === 'process_debug_start') {
        const sessionId = (payload?.request as { sessionId: string }).sessionId
        return { ok: true, kind: 'node', sessionId } as T
      }
      if (command === 'process_debug_stop') {
        pendingDebugStop = createDeferred<{ success: boolean }>()
        return pendingDebugStop.promise as Promise<T>
      }
      if (command === 'process_terminal_start') {
        const sessionId = (payload?.request as { sessionId: string }).sessionId
        return { started: true, cwd: '.', sessionId } as T
      }
      if (command === 'process_terminal_kill') {
        pendingTerminalKill = createDeferred<{ success: boolean }>()
        return pendingTerminalKill.promise as Promise<T>
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  desktopApi.files.registerGrant({ path: 'C:\\workspace\\example.ts', grantId: 'debug-grant' })

  // 1. Untracked debugStop in flight while new debug session starts with same sessionId
  const dbgEvents: string[] = []
  const staleDebugStopPromise = desktopApi.process.debugStop('dbg-untracked')
  const staleDebugStopDeferred = pendingDebugStop!

  await desktopApi.process.debugStart('dbg-untracked', 'C:\\workspace\\example.ts', [], (event) => {
    dbgEvents.push(event.event)
  })
  const dbgChannel = captured[0]

  staleDebugStopDeferred.resolve({ success: true })
  await staleDebugStopPromise

  emitChannel(dbgChannel, { sessionId: 'dbg-untracked', windowLabel: 'main', event: 'resumed' })
  assert.deepEqual(dbgEvents, ['resumed'], 'Untracked debugStop must not detach a session started while stop was in flight')

  const finalDebugStop = desktopApi.process.debugStop('dbg-untracked')
  pendingDebugStop!.resolve({ success: true })
  await finalDebugStop

  // 2. Untracked terminalKill in flight while new terminal session starts with same sessionId
  const termEvents: string[] = []
  const staleTerminalKillPromise = desktopApi.process.terminalKill('term-untracked')
  const staleTerminalKillDeferred = pendingTerminalKill!

  await desktopApi.process.terminalStart('term-untracked', undefined, (event) => {
    termEvents.push(event.type)
  })
  const termChannel = captured[1]

  staleTerminalKillDeferred.resolve({ success: true })
  await staleTerminalKillPromise

  emitChannel(termChannel, { sessionId: 'term-untracked', windowLabel: 'main', type: 'output', text: 'alive' })
  assert.deepEqual(termEvents, ['output'], 'Untracked terminalKill must not detach a session started while kill was in flight')

  const finalTerminalKill = desktopApi.process.terminalKill('term-untracked')
  pendingTerminalKill!.resolve({ success: true })
  await finalTerminalKill
}

async function testCallbackErrorIsolationAndRegistrationRaces(): Promise<void> {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason)
  }
  const loggedErrors: unknown[][] = []
  const originalConsoleError = console.error
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args)
  }
  process.on('unhandledRejection', onUnhandled)

  try {
    const capturedChannels: DesktopChannel<unknown>[] = []
    const eventHandlers = new Map<string, (event: { event: string; id: number; payload: unknown }) => void>()
    const listenDeferreds = new Map<string, Deferred<() => void>>()
    let failNextListen = false

    configureTauriBindings({
      channel: MockChannel,
      listen: async <T>(event: string, handler: (message: { event: string; id: number; payload: T }) => void) => {
        if (failNextListen) {
          failNextListen = false
          throw new Error(`listen rejected for ${event}`)
        }
        eventHandlers.set(event, handler as (message: { event: string; id: number; payload: unknown }) => void)
        const deferred = listenDeferreds.get(event)
        if (deferred) return deferred.promise
        return () => {
          eventHandlers.delete(event)
        }
      },
      invoke: async <T>(command: string, args?: InvokeBody): Promise<T> => {
        const payload = args as Record<string, unknown> | undefined
        if (payload?.onEvent) capturedChannels.push(payload.onEvent as DesktopChannel<unknown>)
        if (command === 'process_terminal_start') {
          return { started: true, cwd: '.', sessionId: (payload?.request as { sessionId: string }).sessionId } as T
        }
        if (command === 'process_terminal_kill') {
          return { success: true } as T
        }
        throw new Error(`Unexpected command: ${command}`)
      },
    })

    // 1. filteredChannel isolates predicate throws, sync handler throws, and async rejections
    const receivedOutputs: string[] = []
    await desktopApi.process.terminalStart('term-err', undefined, (event) => {
      if (event.text === 'sync-throw') throw new Error('sync channel error')
      if (event.text === 'async-reject') {
        return Promise.reject(new Error('async channel rejection')) as unknown as void
      }
      receivedOutputs.push(event.text ?? '')
    })
    const errChannel = capturedChannels[0]
    const hostileEvent = Object.defineProperty({}, 'sessionId', {
      get() {
        throw new Error('predicate getter exploded')
      },
    })
    errChannel.onmessage?.(hostileEvent)
    errChannel.onmessage?.({ sessionId: 'term-err', windowLabel: 'main', type: 'output', text: 'sync-throw' })
    errChannel.onmessage?.({ sessionId: 'term-err', windowLabel: 'main', type: 'output', text: 'async-reject' })
    errChannel.onmessage?.({ sessionId: 'term-err', windowLabel: 'main', type: 'output', text: 'healthy-after-errors' })
    await flushMicrotasks()
    assert.deepEqual(receivedOutputs, ['healthy-after-errors'])
    await desktopApi.process.terminalKill('term-err')

    // 2. subscribeDesktopEvent isolates sync throws & async rejections and forwards to options.onError
    const subscriptionErrors: Array<{ phase: string; message: string }> = []
    const disposeSub = subscribeDesktopEvent<string>(
      'menu:test',
      async (payload) => {
        if (payload === 'sync') throw new Error('sync sub error')
        if (payload === 'async') {
          await Promise.resolve()
          throw new Error('async sub error')
        }
      },
      {
        onError: (error, context) => {
          subscriptionErrors.push({ phase: context.phase, message: error.message })
        },
      },
    )
    await flushMicrotasks()
    eventHandlers.get('menu:test')?.({ event: 'menu:test', id: 1, payload: 'sync' })
    eventHandlers.get('menu:test')?.({ event: 'menu:test', id: 2, payload: 'async' })
    await flushMicrotasks()
    assert.equal(subscriptionErrors.length, 2)
    assert.deepEqual(subscriptionErrors.map((e) => e.phase), ['callback', 'callback'])
    disposeSub()

    // Also test a pure synchronous throw in subscribeDesktopEvent
    const syncSubErrors: string[] = []
    const disposeSyncSub = subscribeDesktopEvent<string>(
      'menu:sync-throw',
      () => {
        throw new Error('pure sync throw')
      },
      {
        onError: (error) => {
          syncSubErrors.push(error.message)
        },
      },
    )
    await flushMicrotasks()
    eventHandlers.get('menu:sync-throw')?.({ event: 'menu:sync-throw', id: 3, payload: 'boom' })
    assert.equal(syncSubErrors.length, 1)
    assert.match(syncSubErrors[0], /pure sync throw/)
    disposeSyncSub()

    // 3. subscribeDesktopEvent invokes options.onError when desktopTransport.listen rejects
    failNextListen = true
    const listenErrors: Array<{ channel: string; phase: string; message: string }> = []
    const disposeFailedSub = subscribeDesktopEvent<string>(
      'menu:listen-fail',
      () => undefined,
      {
        onError: (error, context) => {
          listenErrors.push({ channel: context.channel, phase: context.phase, message: error.message })
        },
      },
    )
    await flushMicrotasks()
    assert.equal(listenErrors.length, 1)
    assert.equal(listenErrors[0].channel, 'menu:listen-fail')
    assert.equal(listenErrors[0].phase, 'listen')
    assert.match(listenErrors[0].message, /listen rejected for menu:listen-fail/)
    disposeFailedSub()

    // 4. desktopApi.app.listen isolates sync throws and async rejections & makes unlisten idempotent
    let rawDisposeCalls = 0
    const deferredReady = createDeferred<() => void>()
    listenDeferreds.set('app:errors', deferredReady)
    const appPayloads: string[] = []
    const appListenPromise = desktopApi.app.listen<string>('app:errors', (payload) => {
      if (payload === 'sync') throw new Error('app sync throw')
      if (payload === 'async') return Promise.reject(new Error('app async reject')) as unknown as void
      appPayloads.push(payload)
    })
    deferredReady.resolve(() => {
      rawDisposeCalls += 1
    })
    const unlistenApp = await appListenPromise
    eventHandlers.get('app:errors')?.({ event: 'app:errors', id: 4, payload: 'sync' })
    eventHandlers.get('app:errors')?.({ event: 'app:errors', id: 5, payload: 'async' })
    eventHandlers.get('app:errors')?.({ event: 'app:errors', id: 6, payload: 'ok' })
    await flushMicrotasks()
    assert.deepEqual(appPayloads, ['ok'])

    unlistenApp()
    unlistenApp()
    assert.equal(rawDisposeCalls, 1, 'app.listen unlisten must be idempotent')
    // Late event after unlisten must be suppressed even if raw transport still fires
    eventHandlers.get('app:errors')?.({ event: 'app:errors', id: 7, payload: 'late' })
    assert.deepEqual(appPayloads, ['ok'])

    // 5. desktopApi.app.listen aborts while registration is pending -> suppresses callbacks & runs dispose immediately
    let pendingDisposeCalls = 0
    const pendingListenDeferred = createDeferred<() => void>()
    listenDeferreds.set('app:pending-abort', pendingListenDeferred)
    const abortController = new AbortController()
    const abortedDeliveries: string[] = []
    const pendingPromise = desktopApi.app.listen<string>(
      'app:pending-abort',
      (payload) => abortedDeliveries.push(payload),
      { signal: abortController.signal },
    )
    abortController.abort()
    // Event arriving before registration resolves must be suppressed
    eventHandlers.get('app:pending-abort')?.({ event: 'app:pending-abort', id: 8, payload: 'suppressed' })
    pendingListenDeferred.resolve(() => {
      pendingDisposeCalls += 1
    })
    const pendingUnlisten = await pendingPromise
    assert.equal(pendingDisposeCalls, 1, 'app.listen must invoke underlying dispose immediately when aborted while pending')
    pendingUnlisten()
    assert.equal(pendingDisposeCalls, 1, 'subsequent unlisten call after abort-while-pending must be a no-op')
    assert.deepEqual(abortedDeliveries, [])

    // 6. desktopApi.app.listen with already-aborted signal skips registration
    const preAborted = new AbortController()
    preAborted.abort()
    const preAbortedUnlisten = await desktopApi.app.listen<string>(
      'app:pre-aborted',
      () => {
        throw new Error('should never run')
      },
      { signal: preAborted.signal },
    )
    assert.equal(eventHandlers.has('app:pre-aborted'), false)
    preAbortedUnlisten()

    await flushMicrotasks()
    assert.deepEqual(unhandled, [], 'No unhandledRejection may be emitted by channel or event callbacks')
    assert.ok(loggedErrors.length >= 6, 'Caught errors must be logged via console.error')
  } finally {
    process.off('unhandledRejection', onUnhandled)
    console.error = originalConsoleError
  }
}

async function verifyWindowScopedTransportListen(): Promise<void> {
  const globalTarget = globalThis as unknown as { window?: unknown }
  const hadWindow = Object.prototype.hasOwnProperty.call(globalTarget, 'window')
  const previousWindow = globalTarget.window

  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = []
  const callbacks = new Map<number, (message: unknown) => void>()
  const unregistered: Array<{ event: string; eventId: number }> = []
  let nextCallbackId = 1

  try {
    configureTauriBindings(undefined)
    globalTarget.window = {
      __TAURI_INTERNALS__: {
        metadata: {
          currentWindow: { label: 'document-42' },
          currentWebview: { label: 'document-42' },
        },
        invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
          calls.push({ cmd, args })
          if (cmd === 'plugin:event|listen') return 77
          return undefined
        },
        transformCallback: (callback?: (message: unknown) => void) => {
          const id = nextCallbackId++
          if (callback) callbacks.set(id, callback)
          return id
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener: (event: string, eventId: number) => {
          unregistered.push({ event, eventId })
        },
      },
    }

    const received: Array<{ ok: boolean }> = []
    const unlisten = await desktopTransport.listen<{ ok: boolean }>(
      'app:close-requested',
      (payload) => received.push(payload),
    )
    assert.equal(calls[0]?.cmd, 'plugin:event|listen')
    assert.deepEqual(
      calls[0]?.args.target,
      { kind: 'WebviewWindow', label: 'document-42' },
      'Default Tauri transport listen must bind to the current WebviewWindow instead of global Any target',
    )
    const handlerId = calls[0]?.args.handler as number
    callbacks.get(handlerId)?.({ event: 'app:close-requested', id: 77, payload: { ok: true } })
    assert.deepEqual(received, [{ ok: true }])

    await unlisten()
    assert.deepEqual(unregistered, [{ event: 'app:close-requested', eventId: 77 }])
    assert.equal(calls[1]?.cmd, 'plugin:event|unlisten')

    // Lightweight E2E mocks stub __TAURI_INTERNALS__ without metadata; listen must
    // fall back to @tauri-apps/api/event without throwing on missing currentWindow.
    globalTarget.window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
          calls.push({ cmd, args })
          if (cmd === 'plugin:event|listen') return 88
          return undefined
        },
        transformCallback: (callback?: (message: unknown) => void) => {
          const id = nextCallbackId++
          if (callback) callbacks.set(id, callback)
          return id
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener: (event: string, eventId: number) => {
          unregistered.push({ event, eventId })
        },
      },
    }
    const fallbackReceived: string[] = []
    const fallbackUnlisten = await desktopTransport.listen<string>(
      'app:reload-request',
      (payload) => fallbackReceived.push(payload),
    )
    const fallbackCall = calls.at(-1)
    assert.equal(fallbackCall?.cmd, 'plugin:event|listen')
    assert.deepEqual(fallbackCall?.args.target, { kind: 'Any' })
    const fallbackHandlerId = fallbackCall?.args.handler as number
    callbacks.get(fallbackHandlerId)?.({ event: 'app:reload-request', id: 88, payload: 'fallback-ok' })
    assert.deepEqual(fallbackReceived, ['fallback-ok'])
    await fallbackUnlisten()
    assert.deepEqual(unregistered.at(-1), { event: 'app:reload-request', eventId: 88 })

    // Verify configureTauriBindings override still takes precedence over default bindings.
    const overrideEvents: string[] = []
    let overrideUnlistened = false
    configureTauriBindings({
      invoke: async () => undefined as never,
      listen: async <T>(event: string, handler: (message: { event: string; id: number; payload: T }) => void) => {
        overrideEvents.push(event)
        handler({ event, id: 1, payload: 'override-payload' as T })
        return () => {
          overrideUnlistened = true
        }
      },
    })
    const overrideReceived: string[] = []
    const overrideUnlisten = await desktopTransport.listen<string>('app:quit-requested', (payload) => {
      overrideReceived.push(payload)
    })
    assert.deepEqual(overrideEvents, ['app:quit-requested'])
    assert.deepEqual(overrideReceived, ['override-payload'])
    overrideUnlisten()
    assert.equal(overrideUnlistened, true)
  } finally {
    configureTauriBindings(undefined)
    if (hadWindow) {
      globalTarget.window = previousWindow
    } else {
      delete globalTarget.window
    }
  }
}

async function testConfirmReloadForwardsForceFlag(): Promise<void> {
  const calls: Array<{ command: string; args: InvokeBody | undefined }> = []
  configureTauriBindings({
    channel: MockChannel,
    listen: async () => () => undefined,
    invoke: async <T>(command: string, args?: InvokeBody): Promise<T> => {
      calls.push({ command, args })
      if (command === 'app_reload_confirmed') {
        return { success: true } as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  await desktopApi.app.confirmReload(true)
  await desktopApi.app.confirmReload(false)
  await desktopApi.app.confirmReload()

  assert.deepEqual(calls, [
    { command: 'app_reload_confirmed', args: { force: true } },
    { command: 'app_reload_confirmed', args: { force: false } },
    { command: 'app_reload_confirmed', args: { force: false } },
  ])
}

async function testSaveHistoryWarningContract(): Promise<void> {
  let textSaveCount = 0
  let binarySaveCount = 0

  configureTauriBindings({
    channel: MockChannel,
    listen: async () => () => undefined,
    invoke: async <T>(command: string): Promise<T> => {
      if (command === 'files_session_load') {
        return {
          mainDirectory: null,
          currentDirectory: null,
          recentDirectories: [],
          openFiles: [{ path: '/mock/warning-doc.txt', grantId: 'warning-doc-grant' }],
          activeFile: '/mock/warning-doc.txt',
        } as T
      }
      if (command === 'documents_save_text') {
        textSaveCount += 1
        if (textSaveCount === 1) {
          return {
            success: true,
            historyWarning: 'Local version history could not be saved: Permission denied',
          } as T
        }
        return { success: true } as T
      }
      if (command === 'documents_save_binary') {
        binarySaveCount += 1
        if (binarySaveCount === 1) {
          return {
            success: true,
            historyWarning: 'Local version history index was recovered: invalid json',
          } as T
        }
        return null as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  await desktopApi.files.loadSession()

  const degradedText = await desktopApi.documents.saveText('/mock/warning-doc.txt', 'hello', 'utf-8')
  assert.deepEqual(degradedText, {
    success: true,
    historyWarning: 'Local version history could not be saved: Permission denied',
  })
  assert.equal(
    useEditorStore.getState().saveWarning,
    'Local version history could not be saved: Permission denied',
  )

  const cleanText = await desktopApi.documents.saveText('/mock/warning-doc.txt', 'hello 2', 'utf-8')
  assert.deepEqual(cleanText, { success: true })
  assert.equal(useEditorStore.getState().saveWarning, null)

  const degradedBinary = await desktopApi.documents.saveBinary('/mock/warning-doc.txt', new Uint8Array([1, 2, 3]))
  assert.deepEqual(degradedBinary, {
    success: true,
    historyWarning: 'Local version history index was recovered: invalid json',
  })
  assert.equal(
    useEditorStore.getState().saveWarning,
    'Local version history index was recovered: invalid json',
  )

  const legacyNullBinary = await desktopApi.documents.saveBinary('/mock/warning-doc.txt', new Uint8Array([4, 5, 6]))
  assert.deepEqual(legacyNullBinary, { success: true })
  assert.equal(useEditorStore.getState().saveWarning, null)
}

async function main(): Promise<void> {
  const restored = await desktopApi.files.loadSession()
  assert.deepEqual(restored.openFiles, ['C:\\workspace\\restored.txt'])
  assert.equal(desktopApi.files.getGrantId('C:\\workspace\\restored.txt'), 'session-writable-grant')
  // A subsequent recent-files browse refresh must not downgrade a restored open tab's document grant.
  await desktopApi.files.getRecent()
  assert.equal(desktopApi.files.getGrantId('C:\\workspace\\restored.txt'), 'session-writable-grant')

  assert.deepEqual([...base64ToBytes('AQI=', 2)], [1, 2])
  assert.deepEqual([...base64ToBytes(' A Q\tI\r\n= ', 2)], [1, 2])
  assert.deepEqual([...base64ToBytes('AQ==\n', 1)], [1])
  assert.deepEqual([...base64ToBytes('AQI', 2)], [1, 2])
  assert.deepEqual([...base64ToBytes('AQ', 1)], [1])
  assert.deepEqual([...base64ToBytes('', 0)], [])
  assert.deepEqual([...base64ToBytes(' \t\r\n ', 0)], [])
  assert.throws(() => base64ToBytes('AAAAA', 2), { code: 'file-too-large' })
  assert.throws(() => base64ToBytes('AQID', 2), { code: 'file-too-large' })
  assert.throws(() => base64ToBytes('AQ ID\n', 2), { code: 'file-too-large' })
  assert.throws(() => base64ToBytes('AQ==', 0), { code: 'file-too-large' })
  assert.throws(() => base64ToBytes('AQI=', -1), { code: 'invalid-argument' })
  assert.throws(() => base64ToBytes('AQI=', 1.5), { code: 'invalid-argument' })
  for (const invalidBase64 of [
    'A',
    'AAAAA',
    'AQ!#',
    'A\u00a0QI=',
    'AQ\vI=',
    'AQ=',
    'A===',
    '====',
    'AA=A',
    'A=A=',
    '==',
    'AR==',
    'AQJ=',
    'AR',
    'AQJ',
  ]) {
    assert.throws(() => base64ToBytes(invalidBase64), { code: 'invalid-binary' }, `Expected invalid-binary for ${JSON.stringify(invalidBase64)}`)
  }

  // Verify the native Uint8Array.fromBase64 fast path when present on the runtime.
  const ctor = Uint8Array as Uint8ArrayConstructor & {
    fromBase64?: (input: string, options?: { alphabet?: string; lastChunkHandling?: string }) => Uint8Array
  }
  const originalFromBase64 = ctor.fromBase64
  try {
    let nativeCalls = 0
    ctor.fromBase64 = (input, options) => {
      nativeCalls += 1
      assert.equal(options?.alphabet, 'base64')
      assert.equal(options?.lastChunkHandling, 'strict')
      if (input === 'BAD!') throw new SyntaxError('bad base64')
      return new Uint8Array(Buffer.from(input, 'base64'))
    }
    assert.deepEqual([...base64ToBytes(' AQ I=\n', 2)], [1, 2])
    assert.deepEqual([...base64ToBytes('AQI', 2)], [1, 2])
    assert.equal(nativeCalls, 2)
    assert.throws(() => base64ToBytes('BAD!'), { code: 'invalid-binary' })
  } finally {
    if (originalFromBase64 === undefined) {
      delete ctor.fromBase64
    } else {
      ctor.fromBase64 = originalFromBase64
    }
  }

  // WAE1 decode must return a standalone payload buffer so toArrayBuffer is zero-copy.
  const wae1NonEmpty = decodeWae1<{ ok: boolean }>(encodeWae1({ ok: true }, new Uint8Array([0x50, 0x4b, 0x03, 0x04])))
  assert.equal(wae1NonEmpty.metadata.ok, true)
  assert.deepEqual([...wae1NonEmpty.payload], [0x50, 0x4b, 0x03, 0x04])
  assert.equal(wae1NonEmpty.payload.byteOffset, 0)
  assert.equal(wae1NonEmpty.payload.byteLength, wae1NonEmpty.payload.buffer.byteLength)
  assert.equal(wae1NonEmpty.payload.buffer instanceof ArrayBuffer, true)
  assert.equal(toArrayBuffer(wae1NonEmpty.payload), wae1NonEmpty.payload.buffer)

  const wae1Empty = decodeWae1<{ empty: boolean }>(encodeWae1({ empty: true }, new Uint8Array(0)))
  assert.equal(wae1Empty.metadata.empty, true)
  assert.equal(wae1Empty.payload.byteOffset, 0)
  assert.equal(wae1Empty.payload.byteLength, 0)
  assert.equal(wae1Empty.payload.buffer.byteLength, 0)
  assert.equal(toArrayBuffer(wae1Empty.payload), wae1Empty.payload.buffer)

  const shared = new SharedArrayBuffer(4)
  const sharedView = new Uint8Array(shared)
  sharedView.set([9, 8, 7, 6])
  const copiedFromShared = toArrayBuffer(sharedView)
  assert.equal(copiedFromShared instanceof ArrayBuffer, true)
  assert.deepEqual([...new Uint8Array(copiedFromShared)], [9, 8, 7, 6])

  const slicedView = new Uint8Array([0, 1, 2, 3]).subarray(1, 3)
  const copiedFromSubarray = toArrayBuffer(slicedView)
  assert.notEqual(copiedFromSubarray, slicedView.buffer)
  assert.deepEqual([...new Uint8Array(copiedFromSubarray)], [1, 2])

  desktopApi.files.registerGrant({ path: 'C:\\workspace\\example.ts', grantId: 'debug-grant' })
  desktopApi.files.registerGrant({ path: 'C:\\workspace\\example.docx', grantId: 'word-grant' })
  const preparedWord = await desktopApi.documents.prepareWord('C:\\workspace\\example.docx')
  assert.deepEqual([...preparedWord.data], [0x50, 0x4b])
  assert.equal(preparedWord.data.byteOffset, 0)
  assert.equal(preparedWord.data.byteLength, preparedWord.data.buffer.byteLength)
  assert.equal(preparedWord.normalizedLegacyImageCount, 2)
  assert.equal(preparedWord.normalizedTableCount, 3)
  assert.equal(preparedWord.removedUnderlineRunCount, 4)

  // Default readWordBuffer shares the cached buffer zero-copy; { clone: true }
  // preserves cache isolation for callers that mutate or transfer the buffer.
  invalidatePreparedFileCache()
  const sharedWordRead = await readWordBuffer('C:\\workspace\\example.docx')
  assert.deepEqual([...new Uint8Array(sharedWordRead.buffer)], [0x50, 0x4b])
  const secondSharedWordRead = await readWordBuffer('C:\\workspace\\example.docx')
  assert.equal(secondSharedWordRead.buffer, sharedWordRead.buffer)
  const clonedWordRead = await readWordBuffer('C:\\workspace\\example.docx', { clone: true })
  assert.notEqual(clonedWordRead.buffer, sharedWordRead.buffer)
  new Uint8Array(clonedWordRead.buffer)[0] = 0xff
  const verifiedWordRead = await readWordBuffer('C:\\workspace\\example.docx')
  assert.deepEqual([...new Uint8Array(verifiedWordRead.buffer)], [0x50, 0x4b])
  invalidatePreparedFileCache()

  const delivered: string[] = []
  await desktopApi.agents.chat({ agentId: 'agent', messages: [], conversationId: undefined, runId: 'agent-1', onEvent: (event) => delivered.push(event.runId) })
  await desktopApi.agents.chat({ agentId: 'agent', messages: [], conversationId: undefined, runId: 'agent-2', onEvent: (event) => delivered.push(event.runId) })
  await desktopApi.process.terminalStart('terminal-1', undefined, (event) => delivered.push(event.sessionId))
  await desktopApi.process.terminalStart('terminal-2', undefined, (event) => delivered.push(event.sessionId))
  await desktopApi.process.debugStart('debug-1', 'C:\\workspace\\example.ts', [], (event) => delivered.push(event.sessionId))
  await desktopApi.process.debugStart('debug-2', 'C:\\workspace\\example.ts', [], (event) => delivered.push(event.sessionId))

  const expectedTaskRequests = (['directed', 'parallel'] as const).map((mode) => ({
    agentIds: ['agent', 'peer'],
    task: `Run ${mode} collaboration`,
    runId: `collaboration-${mode}`,
    rootAgentId: 'agent',
    mode,
  }))
  for (const request of expectedTaskRequests) {
    const response = await desktopApi.agents.runTask({
      ...request,
      onEvent: (event) => delivered.push(event.runId),
    })
    assert.deepEqual(response, { runId: request.runId, result: [] })
  }
  assert.deepEqual(taskRequests, expectedTaskRequests, 'Both collaboration modes must reach the Rust request unchanged')

  assert.equal(channels.length, 8)
  assert.equal(new Set(channels).size, channels.length)
  assert.deepEqual(channels.map((channel) => channel.id), [1, 2, 3, 4, 5, 6, 7, 8])
  // Bounded channels (chat / runTask) are detached to a noop handler after settlement,
  // so late frames do not throw and are ignored.
  assert.equal(typeof channels[0].onmessage, 'function')
  assert.equal(typeof channels[1].onmessage, 'function')
  assert.equal(typeof channels[6].onmessage, 'function')
  assert.equal(typeof channels[7].onmessage, 'function')
  emitChannel(channels[0], { runId: 'agent-1' })
  emitChannel(channels[6], { runId: 'collaboration-directed' })
  emitChannel(channels[7], { runId: 'collaboration-parallel' })
  // Long-lived channels (terminalStart / debugStart) remain active after startup resolves.
  channels[2].onmessage?.({ sessionId: 'terminal-2' })
  channels[2].onmessage?.({ sessionId: 'terminal-1' })
  channels[4].onmessage?.({ sessionId: 'debug-2' })
  channels[4].onmessage?.({ sessionId: 'debug-1' })
  assert.deepEqual(delivered, ['agent-1', 'collaboration-directed', 'collaboration-parallel', 'terminal-1', 'debug-1'])

  await testBoundedChannelDetachment()
  await testLongLivedChannelCleanup()
  await testStrictTauriV2TrailingFrames()
  await testStopRestartSameSessionIdRace()
  await testStopNonExistentSessionDoesNotDetachLaterStart()
  await testCallbackErrorIsolationAndRegistrationRaces()
  await testConfirmReloadForwardsForceFlag()

  // Keep the UI subscribed to the exact native debug session even while the
  // start response is in flight.
  const debug = useDebugStore.getState()
  assert.equal(debug.beginSession('fast', '/workspace/first.js'), true)
  assert.equal(debug.beginSession('concurrent', '/workspace/other.js'), false)
  handleDebugEvent('fast', { event: 'output', kind: 'stdout', text: 'early output' })
  handleDebugEvent('fast', { event: 'paused', reason: 'breakpoint', frames: [], variables: [] })
  assert.equal(debug.finishStarting('fast', { ok: true, kind: 'node' }), true)
  assert.equal(useDebugStore.getState().status, 'paused')
  assert.equal(useDebugStore.getState().consoleLines[0]?.text, 'early output')
  handleDebugEvent('fast', { event: 'exit', code: 0 })
  assert.equal(debug.finishStarting('fast', { ok: true, kind: 'node' }), false)
  assert.equal(useDebugStore.getState().status, 'idle')

  assert.equal(debug.beginSession('replacement', '/workspace/second.py'), true)
  handleDebugEvent('fast', { event: 'exit', code: 0 })
  handleDebugEvent('fast', { event: 'output', kind: 'stdout', text: 'stale output' })
  assert.equal(useDebugStore.getState().sessionId, 'replacement')
  assert.deepEqual(useDebugStore.getState().consoleLines, [])
  assert.equal(debug.finishStarting('fast', { ok: false }), false)
  assert.equal(debug.finishStarting('replacement', { ok: true, kind: 'python' }), true)
  assert.equal(useDebugStore.getState().status, 'running')
  assert.equal(useDebugStore.getState().kind, 'python')
  debug.endSession()

  assert.equal(debug.beginSession('stopping', '/workspace/stop.js'), true)
  debug.endSession()
  assert.equal(debug.beginSession('blocked-until-ack', '/workspace/after.js'), false)
  assert.equal(debug.finishStarting('stopping', { ok: true }), false)
  assert.equal(debug.beginSession('after-ack', '/workspace/after.js'), true)
  handleDebugEvent('after-ack', { event: 'exit', code: 1 })
  assert.equal(debug.finishStarting('after-ack', { ok: true }), false)
  assert.equal(useDebugStore.getState().status, 'idle')
  // Equal text in adjacent channel frames is part of the response, and runner
  // cleanup must settle all same-agent invocations, not only the last one.
  const agent = useAgentStore.getState()
  const delta = {
    runId: 'run-with-peers',
    type: 'agent-stream' as const,
    windowLabel: 'main',
    operationId: 'stream:peer:one:0',
    timestamp: 10,
    content: '哈',
  }
  agent.addCollaborationEvent(delta)
  agent.addCollaborationEvent(delta)
  assert.equal(useAgentStore.getState().collaborationEvents[0]?.content, '哈哈')
  agent.appendAssistantStream('peer', 'inv:first', delta.runId, 'first')
  agent.appendAssistantStream('peer', 'inv:second', delta.runId, 'second')
  agent.appendAssistantStream('peer', 'inv:blank', delta.runId, '  ')
  agent.appendAssistantStream('peer', 'inv:untouched', 'a-different-run', 'ongoing')
  agent.clearCollaborationEvents()
  agent.settleStreamingMessages(delta.runId, 'cancelled')
  assert.deepEqual(useAgentStore.getState().messages.peer.map((message) => [message.content, message.streamingRunId]), [
    ['first', undefined],
    ['second', undefined],
    ['ongoing', 'inv:untouched'],
  ])
  agent.settleStreamingMessages(null, 'error')
  assert.equal(useAgentStore.getState().messages.peer[2]?.streamingRunId, undefined)

  await verifyWindowScopedTransportListen()
  await testSaveHistoryWarningContract()
  console.log('Desktop Channel lifecycle checks passed')
}

main()
  .finally(() => configureTauriBindings(undefined))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
