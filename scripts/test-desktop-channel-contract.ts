import assert from 'node:assert/strict'
import { base64ToBytes, encodeWae1 } from '../src/platform/binary'
import { desktopApi } from '../src/platform/desktop'
import { subscribeDesktopEvent } from '../src/platform/subscription'
import { configureTauriBindings } from '../src/platform/transport'
import { useAgentStore } from '../src/stores/agent.store'
import { handleDebugEvent, useDebugStore } from '../src/stores/debug.store'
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
  channel.onmessage?.(payload)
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
  assert.notEqual(chatResolveChannel.onmessage, null)
  chatResolveChannel.onmessage?.({ runId: 'chat-other' })
  chatResolveChannel.onmessage?.({ runId: 'chat-ok' })
  assert.deepEqual(delivered, ['chat-ok'])
  pendingChat!.resolve({ success: true, runId: 'chat-ok' })
  await chatResolvePromise
  assert.equal(chatResolveChannel.onmessage, null, 'agents.chat must detach onmessage on resolution')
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
  assert.notEqual(chatRejectChannel.onmessage, null)
  pendingChat!.reject(new Error('chat failed'))
  await assert.rejects(chatRejectPromise, /chat failed/)
  assert.equal(chatRejectChannel.onmessage, null, 'agents.chat must detach onmessage on rejection')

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
  assert.notEqual(taskResolveChannel.onmessage, null)
  taskResolveChannel.onmessage?.({ runId: 'task-other' })
  taskResolveChannel.onmessage?.({ runId: 'task-ok' })
  assert.deepEqual(delivered, ['chat-ok', 'task-ok'])
  pendingTask!.resolve([])
  await taskResolvePromise
  assert.equal(taskResolveChannel.onmessage, null, 'agents.runTask must detach onmessage on resolution')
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
  assert.notEqual(taskRejectChannel.onmessage, null)
  pendingTask!.reject(new Error('task failed'))
  await assert.rejects(taskRejectPromise, /task failed/)
  assert.equal(taskRejectChannel.onmessage, null, 'agents.runTask must detach onmessage on rejection')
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
  assert.notEqual(dbgStopChannel.onmessage, null, 'debugStart must keep channel active on success')
  dbgStopChannel.onmessage?.({ sessionId: 'dbg-stop', windowLabel: 'main', event: 'resumed' })
  assert.deepEqual(delivered, ['dbg-stop:resumed'])
  await desktopApi.process.debugStop('dbg-stop')
  assert.equal(dbgStopChannel.onmessage, null, 'debugStop must detach session channel')

  // Debug: detaches after exit event (delivering exit first)
  await desktopApi.process.debugStart('dbg-exit', 'C:\\workspace\\example.ts', [], (event) => {
    delivered.push(`${event.sessionId}:${event.event}`)
  })
  const dbgExitChannel = captured[1]
  dbgExitChannel.onmessage?.({ sessionId: 'dbg-exit', windowLabel: 'main', event: 'exit', code: 0 })
  assert.deepEqual(delivered, ['dbg-stop:resumed', 'dbg-exit:exit'])
  assert.equal(dbgExitChannel.onmessage, null, 'debug exit event must detach session channel')

  // Debug: detaches on startup rejection and ok:false failure
  await assert.rejects(
    desktopApi.process.debugStart('dbg-reject', 'C:\\workspace\\example.ts', [], () => undefined),
    /debug spawn failed/,
  )
  assert.equal(captured[2].onmessage, null, 'debugStart rejection must detach channel')
  const dbgFailResult = await desktopApi.process.debugStart('dbg-fail', 'C:\\workspace\\example.ts', [], () => undefined)
  assert.equal(dbgFailResult.ok, false)
  assert.equal(captured[3].onmessage, null, 'debugStart ok:false must detach channel')

  // Terminal: stays active after started:true, detaches on terminalKill
  await desktopApi.process.terminalStart('term-kill', undefined, (event) => {
    delivered.push(`${event.sessionId}:${event.type}`)
  })
  const termKillChannel = captured[4]
  assert.notEqual(termKillChannel.onmessage, null, 'terminalStart must keep channel active on success')
  termKillChannel.onmessage?.({ sessionId: 'term-kill', windowLabel: 'main', type: 'output', text: 'hi' })
  assert.equal(delivered.at(-1), 'term-kill:output')
  await desktopApi.process.terminalKill('term-kill')
  assert.equal(termKillChannel.onmessage, null, 'terminalKill must detach session channel')

  // Terminal: detaches after exit event (delivering exit first)
  await desktopApi.process.terminalStart('term-exit', undefined, (event) => {
    delivered.push(`${event.sessionId}:${event.type}`)
  })
  const termExitChannel = captured[5]
  termExitChannel.onmessage?.({ sessionId: 'term-exit', windowLabel: 'main', type: 'exit', code: 0 })
  assert.equal(delivered.at(-1), 'term-exit:exit')
  assert.equal(termExitChannel.onmessage, null, 'terminal exit event must detach session channel')

  // Terminal: detaches on startup rejection and started:false failure
  await assert.rejects(
    desktopApi.process.terminalStart('term-reject', undefined, () => undefined),
    /terminal spawn failed/,
  )
  assert.equal(captured[6].onmessage, null, 'terminalStart rejection must detach channel')
  const termFailResult = await desktopApi.process.terminalStart('term-fail', undefined, () => undefined)
  assert.equal(termFailResult.started, false)
  assert.equal(captured[7].onmessage, null, 'terminalStart started:false must detach channel')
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

async function main(): Promise<void> {
  const restored = await desktopApi.files.loadSession()
  assert.deepEqual(restored.openFiles, ['C:\\workspace\\restored.txt'])
  assert.equal(desktopApi.files.getGrantId('C:\\workspace\\restored.txt'), 'session-writable-grant')
  // A subsequent recent-files browse refresh must not downgrade a restored open tab's document grant.
  await desktopApi.files.getRecent()
  assert.equal(desktopApi.files.getGrantId('C:\\workspace\\restored.txt'), 'session-writable-grant')

  assert.deepEqual([...base64ToBytes('AQI=', 2)], [1, 2])
  assert.throws(() => base64ToBytes('AAAAA', 2), { code: 'file-too-large' })
  assert.throws(() => base64ToBytes('AQID', 2), { code: 'file-too-large' })

  desktopApi.files.registerGrant({ path: 'C:\\workspace\\example.ts', grantId: 'debug-grant' })
  desktopApi.files.registerGrant({ path: 'C:\\workspace\\example.docx', grantId: 'word-grant' })
  const preparedWord = await desktopApi.documents.prepareWord('C:\\workspace\\example.docx')
  assert.deepEqual([...preparedWord.data], [0x50, 0x4b])
  assert.equal(preparedWord.normalizedLegacyImageCount, 2)
  assert.equal(preparedWord.normalizedTableCount, 3)
  assert.equal(preparedWord.removedUnderlineRunCount, 4)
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
  // Bounded channels (chat / runTask) are detached after settlement, so late frames are ignored.
  assert.equal(channels[0].onmessage, null)
  assert.equal(channels[1].onmessage, null)
  assert.equal(channels[6].onmessage, null)
  assert.equal(channels[7].onmessage, null)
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
  await testCallbackErrorIsolationAndRegistrationRaces()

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
  console.log('Desktop Channel lifecycle checks passed')
}

main()
  .finally(() => configureTauriBindings(undefined))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
