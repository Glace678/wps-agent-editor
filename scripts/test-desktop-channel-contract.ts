import assert from 'node:assert/strict'
import { base64ToBytes, encodeWae1 } from '../src/platform/binary'
import { desktopApi } from '../src/platform/desktop'
import { configureTauriBindings, desktopTransport } from '../src/platform/transport'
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

const channels: DesktopChannel<unknown>[] = []
const taskRequests: unknown[] = []
configureTauriBindings({
  channel: MockChannel,
  listen: async () => () => undefined,
  invoke: async <T>(command: string, args?: InvokeBody): Promise<T> => {
    const payload = args as Record<string, unknown> | undefined
    if (payload?.onEvent) channels.push(payload.onEvent as DesktopChannel<unknown>)
    if (command === 'process_terminal_start') {
      return { started: true, cwd: '.', sessionId: (payload?.request as { sessionId: string }).sessionId } as T
    }
    if (command === 'process_debug_start') {
      return { ok: true, kind: 'node', sessionId: `debug-${channels.length}` } as T
    }
    if (command === 'agents_chat') {
      return { success: true, runId: `agent-${channels.length}` } as T
    }
    if (command === 'agents_run_task') {
      taskRequests.push(payload?.request)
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
  channels[0].onmessage?.({ runId: 'agent-2' })
  channels[0].onmessage?.({ runId: 'agent-1' })
  channels[2].onmessage?.({ sessionId: 'terminal-2' })
  channels[2].onmessage?.({ sessionId: 'terminal-1' })
  channels[4].onmessage?.({ sessionId: 'debug-2' })
  channels[4].onmessage?.({ sessionId: 'debug-1' })
  channels[6].onmessage?.({ runId: 'collaboration-parallel' })
  channels[6].onmessage?.({ runId: 'collaboration-directed' })
  channels[7].onmessage?.({ runId: 'collaboration-directed' })
  channels[7].onmessage?.({ runId: 'collaboration-parallel' })
  assert.deepEqual(delivered, ['agent-1', 'terminal-1', 'debug-1', 'collaboration-directed', 'collaboration-parallel'])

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
  console.log('Desktop Channel lifecycle checks passed')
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

main()
  .finally(() => configureTauriBindings(undefined))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
