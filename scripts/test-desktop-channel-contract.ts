import assert from 'node:assert/strict'
import { Channel as TauriChannel } from '@tauri-apps/api/core'
import {
  invalidatePreparedFileCache,
  readFileBytes,
  readWordBuffer,
  readWordBytes,
  toArrayBuffer,
} from '../src/lightweight-office/utils/file-io'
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
  onmessage: (message: T) => void

  constructor(handler?: (message: T) => void) {
    this.onmessage = handler ?? (() => {})
  }

  toJSON(): string {
    return `mock-channel:${this.id}`
  }
}

class StrictTauriChannel<T> implements DesktopChannel<T> {
  readonly id = ++nextChannelId
  private __onmessage: (message: T) => void

  constructor(handler?: (message: T) => void) {
    this.__onmessage = handler ?? (() => undefined)
  }

  get onmessage(): (message: T) => void {
    return this.__onmessage
  }

  set onmessage(handler: ((message: T) => void) | null | undefined) {
    this.__onmessage = typeof handler === 'function' ? handler : (() => undefined)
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
  channel.onmessage(payload)
}

function assertChannelDetached(
  channel: DesktopChannel<unknown>,
  latePayload: unknown,
  delivered: unknown[],
  message: string,
  previousHandler?: (payload: unknown) => void,
): void {
  assert.equal(typeof channel.onmessage, 'function', `${message}: onmessage must remain a callable noop`)
  if (previousHandler) {
    assert.notEqual(channel.onmessage, previousHandler, `${message}: onmessage must release previous handler closure`)
  }
  const beforeCount = delivered.length
  assert.doesNotThrow(() => emitChannel(channel, latePayload), `${message}: in-flight event must not throw after detach`)
  assert.equal(delivered.length, beforeCount, `${message}: in-flight event must not invoke detached handler`)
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
  const chatResolveHandler = chatResolveChannel.onmessage
  assert.equal(typeof chatResolveHandler, 'function')
  chatResolveChannel.onmessage({ runId: 'chat-other' })
  chatResolveChannel.onmessage({ runId: 'chat-ok' })
  assert.deepEqual(delivered, ['chat-ok'])
  pendingChat!.resolve({ success: true, runId: 'chat-ok' })
  await chatResolvePromise
  assertChannelDetached(
    chatResolveChannel,
    { runId: 'chat-ok' },
    delivered,
    'agents.chat must detach onmessage on resolution',
    chatResolveHandler,
  )

  // 2. agents.chat rejects -> detaches in finally
  const chatRejectPromise = desktopApi.agents.chat({
    agentId: 'agent',
    messages: [],
    conversationId: undefined,
    runId: 'chat-fail',
    onEvent: (event) => delivered.push(event.runId),
  })
  const chatRejectChannel = captured[1]
  const chatRejectHandler = chatRejectChannel.onmessage
  assert.equal(typeof chatRejectHandler, 'function')
  pendingChat!.reject(new Error('chat failed'))
  await assert.rejects(chatRejectPromise, /chat failed/)
  assertChannelDetached(
    chatRejectChannel,
    { runId: 'chat-fail' },
    delivered,
    'agents.chat must detach onmessage on rejection',
    chatRejectHandler,
  )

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
  const taskResolveHandler = taskResolveChannel.onmessage
  assert.equal(typeof taskResolveHandler, 'function')
  taskResolveChannel.onmessage({ runId: 'task-other' })
  taskResolveChannel.onmessage({ runId: 'task-ok' })
  assert.deepEqual(delivered, ['chat-ok', 'task-ok'])
  pendingTask!.resolve([])
  await taskResolvePromise
  assertChannelDetached(
    taskResolveChannel,
    { runId: 'task-ok' },
    delivered,
    'agents.runTask must detach onmessage on resolution',
    taskResolveHandler,
  )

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
  const taskRejectHandler = taskRejectChannel.onmessage
  assert.equal(typeof taskRejectHandler, 'function')
  pendingTask!.reject(new Error('task failed'))
  await assert.rejects(taskRejectPromise, /task failed/)
  assertChannelDetached(
    taskRejectChannel,
    { runId: 'task-fail' },
    delivered,
    'agents.runTask must detach onmessage on rejection',
    taskRejectHandler,
  )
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
  const dbgStopHandler = dbgStopChannel.onmessage
  assert.equal(typeof dbgStopHandler, 'function', 'debugStart must keep channel active on success')
  dbgStopChannel.onmessage({ sessionId: 'dbg-stop', windowLabel: 'main', event: 'resumed' })
  assert.deepEqual(delivered, ['dbg-stop:resumed'])
  await desktopApi.process.debugStop('dbg-stop')
  assertChannelDetached(
    dbgStopChannel,
    { sessionId: 'dbg-stop', windowLabel: 'main', event: 'resumed' },
    delivered,
    'debugStop must detach session channel',
    dbgStopHandler,
  )

  // Debug: detaches after exit event (delivering exit first)
  await desktopApi.process.debugStart('dbg-exit', 'C:\\workspace\\example.ts', [], (event) => {
    delivered.push(`${event.sessionId}:${event.event}`)
  })
  const dbgExitChannel = captured[1]
  const dbgExitHandler = dbgExitChannel.onmessage
  dbgExitChannel.onmessage({ sessionId: 'dbg-exit', windowLabel: 'main', event: 'exit', code: 0 })
  assert.deepEqual(delivered, ['dbg-stop:resumed', 'dbg-exit:exit'])
  assertChannelDetached(
    dbgExitChannel,
    { sessionId: 'dbg-exit', windowLabel: 'main', event: 'resumed' },
    delivered,
    'debug exit event must detach session channel',
    dbgExitHandler,
  )

  // Debug: detaches on startup rejection and ok:false failure
  await assert.rejects(
    desktopApi.process.debugStart('dbg-reject', 'C:\\workspace\\example.ts', [], (event) => {
      delivered.push(`${event.sessionId}:${event.event}`)
    }),
    /debug spawn failed/,
  )
  assertChannelDetached(
    captured[2],
    { sessionId: 'dbg-reject', windowLabel: 'main', event: 'resumed' },
    delivered,
    'debugStart rejection must detach channel',
  )
  const dbgFailResult = await desktopApi.process.debugStart('dbg-fail', 'C:\\workspace\\example.ts', [], (event) => {
    delivered.push(`${event.sessionId}:${event.event}`)
  })
  assert.equal(dbgFailResult.ok, false)
  assertChannelDetached(
    captured[3],
    { sessionId: 'dbg-fail', windowLabel: 'main', event: 'resumed' },
    delivered,
    'debugStart ok:false must detach channel',
  )

  // Terminal: stays active after started:true, detaches on terminalKill
  await desktopApi.process.terminalStart('term-kill', undefined, (event) => {
    delivered.push(`${event.sessionId}:${event.type}`)
  })
  const termKillChannel = captured[4]
  const termKillHandler = termKillChannel.onmessage
  assert.equal(typeof termKillHandler, 'function', 'terminalStart must keep channel active on success')
  termKillChannel.onmessage({ sessionId: 'term-kill', windowLabel: 'main', type: 'output', text: 'hi' })
  assert.equal(delivered.at(-1), 'term-kill:output')
  await desktopApi.process.terminalKill('term-kill')
  assertChannelDetached(
    termKillChannel,
    { sessionId: 'term-kill', windowLabel: 'main', type: 'output', text: 'after-kill' },
    delivered,
    'terminalKill must detach session channel',
    termKillHandler,
  )

  // Terminal: detaches after exit event (delivering exit first)
  await desktopApi.process.terminalStart('term-exit', undefined, (event) => {
    delivered.push(`${event.sessionId}:${event.type}`)
  })
  const termExitChannel = captured[5]
  const termExitHandler = termExitChannel.onmessage
  termExitChannel.onmessage({ sessionId: 'term-exit', windowLabel: 'main', type: 'exit', code: 0 })
  assert.equal(delivered.at(-1), 'term-exit:exit')
  assertChannelDetached(
    termExitChannel,
    { sessionId: 'term-exit', windowLabel: 'main', type: 'output', text: 'after-exit' },
    delivered,
    'terminal exit event must detach session channel',
    termExitHandler,
  )

  // Terminal: detaches on startup rejection and started:false failure
  await assert.rejects(
    desktopApi.process.terminalStart('term-reject', undefined, (event) => {
      delivered.push(`${event.sessionId}:${event.type}`)
    }),
    /terminal spawn failed/,
  )
  assertChannelDetached(
    captured[6],
    { sessionId: 'term-reject', windowLabel: 'main', type: 'output', text: 'after-reject' },
    delivered,
    'terminalStart rejection must detach channel',
  )
  const termFailResult = await desktopApi.process.terminalStart('term-fail', undefined, (event) => {
    delivered.push(`${event.sessionId}:${event.type}`)
  })
  assert.equal(termFailResult.started, false)
  assertChannelDetached(
    captured[7],
    { sessionId: 'term-fail', windowLabel: 'main', type: 'output', text: 'after-fail' },
    delivered,
    'terminalStart started:false must detach channel',
  )
}

async function testRealTauriChannelDetachmentAndCleanup(): Promise<void> {
  const globalWindowRef = globalThis as unknown as { window?: unknown }
  const previousWindow = globalWindowRef.window
  const hasOwnWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')

  let nextCallbackId = 1000
  const callbacks = new Map<number, (payload: unknown) => void>()
  const unregisteredIds: number[] = []
  let uncaughtErrors = 0

  const dispatchRawFrame = (channelId: number, frame: unknown): void => {
    const callback = callbacks.get(channelId)
    assert.ok(callback, `Expected registered callback for channel ${channelId}`)
    try {
      callback(frame)
    } catch {
      uncaughtErrors += 1
    }
  }

  globalWindowRef.window = {
    __TAURI_INTERNALS__: {
      transformCallback(callback: (payload: unknown) => void) {
        const id = ++nextCallbackId
        callbacks.set(id, callback)
        return id
      },
      unregisterCallback(id: number) {
        unregisteredIds.push(id)
        callbacks.delete(id)
      },
    },
  }

  try {
    const captured: DesktopChannel<unknown>[] = []
    let pendingChat: Deferred<{ success: boolean; runId: string }> | undefined

    configureTauriBindings({
      channel: TauriChannel as unknown as new <T>(handler?: (message: T) => void) => DesktopChannel<T>,
      listen: async () => () => undefined,
      invoke: async <T>(command: string, args?: InvokeBody): Promise<T> => {
        const payload = args as Record<string, unknown> | undefined
        if (payload?.onEvent) captured.push(payload.onEvent as DesktopChannel<unknown>)
        if (command === 'agents_chat') {
          pendingChat = createDeferred<{ success: boolean; runId: string }>()
          return pendingChat.promise as Promise<T>
        }
        if (command === 'process_debug_start') {
          const sessionId = (payload?.request as { sessionId: string }).sessionId
          return { ok: true, kind: 'node', sessionId } as T
        }
        if (command === 'process_debug_stop' || command === 'process_terminal_kill') {
          return { success: true } as T
        }
        if (command === 'process_terminal_start') {
          const sessionId = (payload?.request as { sessionId: string }).sessionId
          return { started: true, cwd: '.', sessionId } as T
        }
        throw new Error(`Unexpected command in real Tauri Channel test: ${command}`)
      },
    })

    // Sequence 1 (in-order): frame 0 -> detach -> in-flight frame 1 -> end frame 2
    const chatDelivered: string[] = []
    const chatPromise = desktopApi.agents.chat({
      agentId: 'agent',
      messages: [],
      conversationId: undefined,
      runId: 'real-chat',
      onEvent: (event) => chatDelivered.push(event.runId),
    })
    const chatChannel = captured[0]
    assert.ok(callbacks.has(chatChannel.id), 'Tauri Channel must register callback on creation')
    dispatchRawFrame(chatChannel.id, { index: 0, message: { runId: 'real-chat' } })
    assert.deepEqual(chatDelivered, ['real-chat'])
    pendingChat!.resolve({ success: true, runId: 'real-chat' })
    await chatPromise
    // In-flight frame 1 arrives after detach, followed by Rust end frame 2.
    dispatchRawFrame(chatChannel.id, { index: 1, message: { runId: 'real-chat' } })
    dispatchRawFrame(chatChannel.id, { index: 2, end: true })
    assert.equal(uncaughtErrors, 0, 'Detached Tauri Channel must consume in-flight frame without throwing')
    assert.deepEqual(chatDelivered, ['real-chat'], 'Detached Tauri Channel must not invoke old business callback')
    assert.equal(callbacks.has(chatChannel.id), false, 'Rust end frame must unregister Tauri Channel callback')
    assert.ok(unregisteredIds.includes(chatChannel.id), 'window.__TAURI_INTERNALS__.unregisterCallback must be called')

    // Sequence 2 (out-of-order drain): frame 0 -> debugStop -> frame 2 -> end frame 3 -> frame 1
    desktopApi.files.registerGrant({ path: 'C:\\workspace\\example.ts', grantId: 'debug-grant-real' })
    const debugDelivered: string[] = []
    await desktopApi.process.debugStart('real-dbg', 'C:\\workspace\\example.ts', [], (event) => {
      debugDelivered.push(`${event.sessionId}:${event.event}`)
    })
    const debugChannel = captured[1]
    dispatchRawFrame(debugChannel.id, {
      index: 0,
      message: { sessionId: 'real-dbg', windowLabel: 'main', event: 'resumed' },
    })
    assert.deepEqual(debugDelivered, ['real-dbg:resumed'])
    await desktopApi.process.debugStop('real-dbg')
    dispatchRawFrame(debugChannel.id, {
      index: 2,
      message: { sessionId: 'real-dbg', windowLabel: 'main', event: 'output' },
    })
    dispatchRawFrame(debugChannel.id, { index: 3, end: true })
    assert.equal(callbacks.has(debugChannel.id), true, 'Callback stays registered until missing frame 1 arrives')
    dispatchRawFrame(debugChannel.id, {
      index: 1,
      message: { sessionId: 'real-dbg', windowLabel: 'main', event: 'output' },
    })
    assert.equal(uncaughtErrors, 0, 'Out-of-order drain after detach must not throw')
    assert.deepEqual(debugDelivered, ['real-dbg:resumed'])
    assert.equal(callbacks.has(debugChannel.id), false, 'Out-of-order drain must reach end index and unregister callback')

    // Sequence 3 (idempotent double detach): exit event -> terminalKill -> late frame 1 -> end frame 2
    const terminalDelivered: string[] = []
    await desktopApi.process.terminalStart('real-term', undefined, (event) => {
      terminalDelivered.push(`${event.sessionId}:${event.type}`)
    })
    const terminalChannel = captured[2]
    dispatchRawFrame(terminalChannel.id, {
      index: 0,
      message: { sessionId: 'real-term', windowLabel: 'main', type: 'exit', code: 0 },
    })
    await desktopApi.process.terminalKill('real-term')
    dispatchRawFrame(terminalChannel.id, {
      index: 1,
      message: { sessionId: 'real-term', windowLabel: 'main', type: 'output', text: 'late' },
    })
    dispatchRawFrame(terminalChannel.id, { index: 2, end: true })
    assert.equal(uncaughtErrors, 0, 'Repeated detach must remain idempotent without throwing')
    assert.deepEqual(terminalDelivered, ['real-term:exit'])
    assert.equal(callbacks.has(terminalChannel.id), false)
    assert.equal(callbacks.size, 0, 'No Tauri callbacks may leak after end frames')
  } finally {
    if (hasOwnWindow) {
      globalWindowRef.window = previousWindow
    } else {
      delete globalWindowRef.window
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
  const oldDbgEvents: string[] = []
  const newDbgEvents: string[] = []
  await desktopApi.process.debugStart('dbg-race', 'C:\\workspace\\example.ts', [], (e) => oldDbgEvents.push(e.event))
  const oldDbgChannel = captured[0]
  const oldDbgStopPromise = desktopApi.process.debugStop('dbg-race')
  const firstDebugStopDeferred = pendingDebugStop!
  await desktopApi.process.debugStart('dbg-race', 'C:\\workspace\\example.ts', [], (e) => newDbgEvents.push(e.event))
  const newDbgChannel = captured[1]
  firstDebugStopDeferred.resolve({ success: true })
  await oldDbgStopPromise
  assert.doesNotThrow(() => oldDbgChannel.deliver({ sessionId: 'dbg-race', windowLabel: 'main', event: 'resumed' }))
  newDbgChannel.deliver({ sessionId: 'dbg-race', windowLabel: 'main', event: 'resumed' })
  assert.deepEqual(oldDbgEvents, [])
  assert.deepEqual(newDbgEvents, ['resumed'])
  const cleanupDbgStop = desktopApi.process.debugStop('dbg-race')
  pendingDebugStop!.resolve({ success: true })
  await cleanupDbgStop

  const oldTermEvents: string[] = []
  const newTermEvents: string[] = []
  await desktopApi.process.terminalStart('term-race', undefined, (e) => oldTermEvents.push(e.type))
  const oldTermChannel = captured[2]
  const oldTermKillPromise = desktopApi.process.terminalKill('term-race')
  const firstTerminalKillDeferred = pendingTerminalKill!
  await desktopApi.process.terminalStart('term-race', undefined, (e) => newTermEvents.push(e.type))
  const newTermChannel = captured[3]
  firstTerminalKillDeferred.resolve({ success: true })
  await oldTermKillPromise
  assert.doesNotThrow(() => oldTermChannel.deliver({ sessionId: 'term-race', windowLabel: 'main', type: 'output', text: 'stale' }))
  newTermChannel.deliver({ sessionId: 'term-race', windowLabel: 'main', type: 'output', text: 'live' })
  assert.deepEqual(oldTermEvents, [])
  assert.deepEqual(newTermEvents, ['output'])
  const cleanupTermKill = desktopApi.process.terminalKill('term-race')
  pendingTerminalKill!.resolve({ success: true })
  await cleanupTermKill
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
        return { ok: true, kind: 'node', sessionId: (payload?.request as { sessionId: string }).sessionId } as T
      }
      if (command === 'process_debug_stop') {
        pendingDebugStop = createDeferred<{ success: boolean }>()
        return pendingDebugStop.promise as Promise<T>
      }
      if (command === 'process_terminal_start') {
        return { started: true, cwd: '.', sessionId: (payload?.request as { sessionId: string }).sessionId } as T
      }
      if (command === 'process_terminal_kill') {
        pendingTerminalKill = createDeferred<{ success: boolean }>()
        return pendingTerminalKill.promise as Promise<T>
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })
  desktopApi.files.registerGrant({ path: 'C:\\workspace\\example.ts', grantId: 'debug-grant' })
  const dbgEvents: string[] = []
  const staleDbgStop = desktopApi.process.debugStop('dbg-untracked')
  const staleDbgDef = pendingDebugStop!
  await desktopApi.process.debugStart('dbg-untracked', 'C:\\workspace\\example.ts', [], (e) => dbgEvents.push(e.event))
  staleDbgDef.resolve({ success: true })
  await staleDbgStop
  captured[0].onmessage({ sessionId: 'dbg-untracked', windowLabel: 'main', event: 'resumed' })
  assert.deepEqual(dbgEvents, ['resumed'])
  const finalDbgStop = desktopApi.process.debugStop('dbg-untracked')
  pendingDebugStop!.resolve({ success: true })
  await finalDbgStop

  const termEvents: string[] = []
  const staleTermKill = desktopApi.process.terminalKill('term-untracked')
  const staleTermDef = pendingTerminalKill!
  await desktopApi.process.terminalStart('term-untracked', undefined, (e) => termEvents.push(e.type))
  staleTermDef.resolve({ success: true })
  await staleTermKill
  captured[1].onmessage({ sessionId: 'term-untracked', windowLabel: 'main', type: 'output', text: 'alive' })
  assert.deepEqual(termEvents, ['output'])
  const finalTermKill = desktopApi.process.terminalKill('term-untracked')
  pendingTerminalKill!.resolve({ success: true })
  await finalTermKill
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

    // When currentWindow.label and currentWebview.label differ, bind using
    // currentWebview.label (matching Tauri's WebviewWindow target semantics).
    globalTarget.window = {
      __TAURI_INTERNALS__: {
        metadata: {
          currentWindow: { label: 'host-window-1' },
          currentWebview: { label: 'embedded-webview-7' },
        },
        invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
          calls.push({ cmd, args })
          if (cmd === 'plugin:event|listen') {
            return 89
          }
          return undefined
        },
        transformCallback: (callback?: (message: unknown) => void) => {
          const id = nextCallbackId++
          if (callback) {
            callbacks.set(id, callback)
          }
          return id
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener: (event: string, eventId: number) => {
          unregistered.push({ event, eventId })
        },
      },
    }
    const distinctUnlisten = await desktopTransport.listen<string>('menu:test', () => undefined)
    const distinctCall = calls.at(-1)
    assert.equal(distinctCall?.cmd, 'plugin:event|listen')
    assert.deepEqual(
      distinctCall?.args.target,
      { kind: 'WebviewWindow', label: 'embedded-webview-7' },
      'Tauri transport listen must target currentWebview.label when metadata is present',
    )
    await distinctUnlisten()
    assert.deepEqual(unregistered.at(-1), { event: 'menu:test', eventId: 89 })

    // Empty label strings in metadata must fall back to global Any target.
    globalTarget.window = {
      __TAURI_INTERNALS__: {
        metadata: {
          currentWindow: { label: 'main' },
          currentWebview: { label: '' },
        },
        invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
          calls.push({ cmd, args })
          if (cmd === 'plugin:event|listen') {
            return 90
          }
          return undefined
        },
        transformCallback: (callback?: (message: unknown) => void) => {
          const id = nextCallbackId++
          if (callback) {
            callbacks.set(id, callback)
          }
          return id
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener: (event: string, eventId: number) => {
          unregistered.push({ event, eventId })
        },
      },
    }
    const emptyLabelUnlisten = await desktopTransport.listen<string>('file:changed', () => undefined)
    const emptyLabelCall = calls.at(-1)
    assert.equal(emptyLabelCall?.cmd, 'plugin:event|listen')
    assert.deepEqual(emptyLabelCall?.args.target, { kind: 'Any' })
    await emptyLabelUnlisten()
    assert.deepEqual(unregistered.at(-1), { event: 'file:changed', eventId: 90 })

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

async function testSelectSaveFileFilterContract(): Promise<void> {
  const capturedCalls: Array<{ command: string; args: InvokeBody | undefined }> = []
  configureTauriBindings({
    channel: MockChannel,
    listen: async () => () => undefined,
    invoke: async <T>(command: string, args?: InvokeBody): Promise<T> => {
      capturedCalls.push({ command, args })
      if (command === 'files_select_save_file') {
        return { path: '/mock/export.pdf', grantId: 'save-target-grant' } as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  await desktopApi.files.selectSaveFile()
  await desktopApi.files.selectSaveFile('report.docx')
  await desktopApi.files.selectSaveFile('report.pdf', [
    { name: 'PDF Document', extensions: ['pdf'] },
  ])
  await desktopApi.files.selectSaveFile(undefined, [
    { name: 'CSV', extensions: ['csv'] },
  ])
  await desktopApi.files.selectSaveFile('notes.txt', [])

  assert.deepEqual(capturedCalls, [
    { command: 'files_select_save_file', args: undefined },
    { command: 'files_select_save_file', args: { defaultName: 'report.docx' } },
    {
      command: 'files_select_save_file',
      args: {
        defaultName: 'report.pdf',
        filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
      },
    },
    {
      command: 'files_select_save_file',
      args: {
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      },
    },
    { command: 'files_select_save_file', args: { defaultName: 'notes.txt' } },
  ])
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

  // WAE1 decode returns a zero-copy subarray view by default, and supports opt-in copy.
  const rawWae1NonEmpty = encodeWae1({ ok: true }, new Uint8Array([0x50, 0x4b, 0x03, 0x04]))
  const nonEmptyMetaLen = new DataView(
    rawWae1NonEmpty.buffer,
    rawWae1NonEmpty.byteOffset,
    rawWae1NonEmpty.byteLength,
  ).getUint32(4, true)
  const wae1NonEmpty = decodeWae1<{ ok: boolean }>(rawWae1NonEmpty)
  assert.equal(wae1NonEmpty.metadata.ok, true)
  assert.deepEqual([...wae1NonEmpty.payload], [0x50, 0x4b, 0x03, 0x04])
  assert.equal(wae1NonEmpty.payload.buffer, rawWae1NonEmpty.buffer)
  assert.equal(wae1NonEmpty.payload.byteOffset, 8 + nonEmptyMetaLen)
  assert.equal(wae1NonEmpty.payload.byteLength, 4)
  assert.equal(wae1NonEmpty.payload.buffer instanceof ArrayBuffer, true)
  const nonEmptyStandalone = toArrayBuffer(wae1NonEmpty.payload)
  assert.notEqual(nonEmptyStandalone, rawWae1NonEmpty.buffer)
  assert.deepEqual([...new Uint8Array(nonEmptyStandalone)], [0x50, 0x4b, 0x03, 0x04])

  const wae1Copied = decodeWae1<{ ok: boolean }>(rawWae1NonEmpty, { copy: true })
  assert.equal(wae1Copied.metadata.ok, true)
  assert.deepEqual([...wae1Copied.payload], [0x50, 0x4b, 0x03, 0x04])
  assert.notEqual(wae1Copied.payload.buffer, rawWae1NonEmpty.buffer)
  assert.equal(wae1Copied.payload.byteOffset, 0)
  assert.equal(wae1Copied.payload.byteLength, wae1Copied.payload.buffer.byteLength)
  assert.equal(toArrayBuffer(wae1Copied.payload), wae1Copied.payload.buffer)
  wae1Copied.payload[0] = 0xff
  assert.equal(wae1NonEmpty.payload[0], 0x50)
  assert.equal(rawWae1NonEmpty[8 + nonEmptyMetaLen], 0x50)

  const rawWae1Empty = encodeWae1({ empty: true }, new Uint8Array(0))
  const emptyMetaLen = new DataView(
    rawWae1Empty.buffer,
    rawWae1Empty.byteOffset,
    rawWae1Empty.byteLength,
  ).getUint32(4, true)
  const wae1Empty = decodeWae1<{ empty: boolean }>(rawWae1Empty)
  assert.equal(wae1Empty.metadata.empty, true)
  assert.equal(wae1Empty.payload.buffer, rawWae1Empty.buffer)
  assert.equal(wae1Empty.payload.byteOffset, 8 + emptyMetaLen)
  assert.equal(wae1Empty.payload.byteLength, 0)
  const emptyStandalone = toArrayBuffer(wae1Empty.payload)
  assert.equal(emptyStandalone instanceof ArrayBuffer, true)
  assert.equal(emptyStandalone.byteLength, 0)
  assert.notEqual(emptyStandalone, rawWae1Empty.buffer)

  const wae1EmptyCopied = decodeWae1<{ empty: boolean }>(rawWae1Empty, { copy: true })
  assert.equal(wae1EmptyCopied.payload.byteOffset, 0)
  assert.equal(wae1EmptyCopied.payload.byteLength, 0)
  assert.equal(wae1EmptyCopied.payload.buffer.byteLength, 0)
  assert.equal(toArrayBuffer(wae1EmptyCopied.payload), wae1EmptyCopied.payload.buffer)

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
  assert.ok(preparedWord.data.byteOffset > 8, 'prepareWord payload must be a zero-copy WAE1 subarray')
  assert.equal(preparedWord.data.byteLength, 2)
  assert.equal(
    preparedWord.data.byteOffset + preparedWord.data.byteLength,
    preparedWord.data.buffer.byteLength,
  )
  assert.equal(preparedWord.normalizedLegacyImageCount, 2)
  assert.equal(preparedWord.normalizedTableCount, 3)
  assert.equal(preparedWord.removedUnderlineRunCount, 4)

  // Default readWordBuffer / readWordBytes share the cached zero-copy WAE1 view;
  // { clone: true } preserves cache and WAE1 header isolation for mutating callers.
  invalidatePreparedFileCache()
  const sharedWordRead = await readWordBuffer('C:\\workspace\\example.docx')
  assert.deepEqual([...sharedWordRead.bytes], [0x50, 0x4b])
  assert.ok(sharedWordRead.bytes.byteOffset > 8)
  const sharedWordHeaderBefore = [...new Uint8Array(sharedWordRead.bytes.buffer, 0, 4)]
  assert.deepEqual(sharedWordHeaderBefore, [0x57, 0x41, 0x45, 0x31])
  const secondSharedWordRead = await readWordBuffer('C:\\workspace\\example.docx')
  assert.equal(secondSharedWordRead.bytes.buffer, sharedWordRead.bytes.buffer)
  assert.equal(secondSharedWordRead.bytes.byteOffset, sharedWordRead.bytes.byteOffset)
  const sharedWordBytes = await readWordBytes('C:\\workspace\\example.docx')
  assert.equal(sharedWordBytes.buffer, sharedWordRead.bytes.buffer)
  assert.equal(sharedWordBytes.byteOffset, sharedWordRead.bytes.byteOffset)

  // Clone before touching lazy .buffer to verify clone path isolates without copying cached buffer.
  const clonedWordRead = await readWordBuffer('C:\\workspace\\example.docx', { clone: true })
  assert.equal(clonedWordRead.bytes.byteOffset, 0)
  assert.notEqual(clonedWordRead.bytes.buffer, sharedWordRead.bytes.buffer)
  assert.equal(clonedWordRead.buffer, clonedWordRead.bytes.buffer)
  new Uint8Array(clonedWordRead.buffer)[0] = 0xff
  assert.deepEqual([...sharedWordRead.bytes], [0x50, 0x4b])
  assert.deepEqual([...new Uint8Array(sharedWordRead.bytes.buffer, 0, 4)], [0x57, 0x41, 0x45, 0x31])

  // Lazy .buffer compatibility property materializes once and shares across cache hits.
  assert.deepEqual([...new Uint8Array(sharedWordRead.buffer)], [0x50, 0x4b])
  assert.equal(secondSharedWordRead.buffer, sharedWordRead.buffer)
  assert.notEqual(clonedWordRead.buffer, sharedWordRead.buffer)
  const verifiedWordRead = await readWordBuffer('C:\\workspace\\example.docx')
  assert.deepEqual([...new Uint8Array(verifiedWordRead.buffer)], [0x50, 0x4b])

  // Verify readFileBytes caches zero-copy subarray views without copying and isolates { clone: true }.
  const prevReadFile = desktopApi.documents.readFile
  try {
    const rawFileEnvelope = encodeWae1({ kind: 'raw' }, new Uint8Array([0x25, 0x50]))
    const rawFileView = decodeWae1<{ kind: string }>(rawFileEnvelope).payload
    let rawFileReads = 0
    desktopApi.documents.readFile = async () => {
      rawFileReads += 1
      return rawFileView
    }
    const firstFileBytes = await readFileBytes('C:\\workspace\\example.docx')
    const secondFileBytes = await readFileBytes('C:\\workspace\\example.docx')
    assert.equal(rawFileReads, 1)
    assert.equal(firstFileBytes.buffer, rawFileEnvelope.buffer)
    assert.equal(firstFileBytes.byteOffset, rawFileView.byteOffset)
    assert.equal(secondFileBytes.buffer, rawFileEnvelope.buffer)
    assert.equal(secondFileBytes.byteOffset, rawFileView.byteOffset)
    const clonedFileBytes = await readFileBytes('C:\\workspace\\example.docx', { clone: true })
    assert.equal(clonedFileBytes.byteOffset, 0)
    assert.notEqual(clonedFileBytes.buffer, rawFileEnvelope.buffer)
    clonedFileBytes[0] = 0x00
    assert.equal(firstFileBytes[0], 0x25)
    assert.deepEqual([...rawFileEnvelope.subarray(0, 4)], [0x57, 0x41, 0x45, 0x31])
  } finally {
    desktopApi.documents.readFile = prevReadFile
  }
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
  // Bounded channels (chat / runTask) are detached to a shared noop after settlement, so late frames are ignored without throwing.
  assertChannelDetached(channels[0], { runId: 'agent-1' }, delivered, 'channels[0] (agents.chat) must be detached')
  assertChannelDetached(channels[1], { runId: 'agent-2' }, delivered, 'channels[1] (agents.chat) must be detached')
  assertChannelDetached(channels[6], { runId: 'collaboration-directed' }, delivered, 'channels[6] (agents.runTask) must be detached')
  assertChannelDetached(channels[7], { runId: 'collaboration-parallel' }, delivered, 'channels[7] (agents.runTask) must be detached')
  // Long-lived channels (terminalStart / debugStart) remain active after startup resolves.
  channels[2].onmessage({ sessionId: 'terminal-2' })
  channels[2].onmessage({ sessionId: 'terminal-1' })
  channels[4].onmessage({ sessionId: 'debug-2' })
  channels[4].onmessage({ sessionId: 'debug-1' })
  assert.deepEqual(delivered, ['agent-1', 'collaboration-directed', 'collaboration-parallel', 'terminal-1', 'debug-1'])

  await testBoundedChannelDetachment()
  await testLongLivedChannelCleanup()
  await testRealTauriChannelDetachmentAndCleanup()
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
  const singleRunId = 'single-run-with-peers'
  agent.appendAssistantStream('peer', 'inv:first', singleRunId, 'first')
  agent.appendAssistantStream('peer', 'inv:second', singleRunId, 'second')
  agent.appendAssistantStream('peer', 'inv:blank', singleRunId, '  ')
  agent.appendAssistantStream('peer', 'inv:untouched', 'a-different-run', 'ongoing')
  agent.clearCollaborationEvents()
  agent.settleStreamingMessages(singleRunId, 'cancelled')
  assert.deepEqual(useAgentStore.getState().messages.peer.map((message) => [message.content, message.streamingRunId]), [
    ['first', undefined],
    ['second', undefined],
    ['ongoing', 'inv:untouched'],
  ])
  agent.settleStreamingMessages(null, 'error')
  assert.equal(useAgentStore.getState().messages.peer[2]?.streamingRunId, undefined)

async function testOpenFilesSyncMonotonicSeqContract(): Promise<void> {
  const calls: Array<{ command: string; payload: Record<string, unknown> }> = []
  configureTauriBindings({
    channel: MockChannel,
    listen: async () => () => undefined,
    invoke: async <T>(command: string, args?: InvokeBody): Promise<T> => {
      if (command === 'files_open') {
        const path = (args as Record<string, unknown> | undefined)?.path
        return { path, grantId: `grant:${String(path)}`, writable: true } as T
      }
      if (command === 'documents_set_current_file' || command === 'documents_set_open_files') {
        calls.push({ command, payload: { ...(args as Record<string, unknown>) } })
        return { success: true } as T
      }
      return { success: true } as T
    },
  })

  await desktopApi.documents.setCurrentFile(null)
  await desktopApi.documents.setOpenFiles([])
  await desktopApi.documents.setCurrentFile(null)
  await desktopApi.documents.setOpenFiles([], 100)
  await desktopApi.documents.setCurrentFile(null)

  assert.equal(calls.length, 5)
  const seqs = calls.map((entry) => entry.payload.seq)
  for (const value of seqs) {
    assert.equal(typeof value, 'number')
  }
  assert.ok((seqs[0] as number) < (seqs[1] as number))
  assert.ok((seqs[1] as number) < (seqs[2] as number))
  assert.equal(seqs[3], 100)
  assert.equal(seqs[4], 101)
}

  await verifyWindowScopedTransportListen()
  await testSaveHistoryWarningContract()
  await testSelectSaveFileFilterContract()
  await testOpenFilesSyncMonotonicSeqContract()
  console.log('Desktop Channel lifecycle checks passed')
}

main()
  .finally(() => configureTauriBindings(undefined))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
