import assert from 'node:assert/strict'
import { invalidatePreparedFileCache, readWordBuffer, toArrayBuffer } from '../src/lightweight-office/utils/file-io'
import { base64ToBytes, decodeWae1, encodeWae1 } from '../src/platform/binary'
import { desktopApi } from '../src/platform/desktop'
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

  // readWordBuffer must preserve cache isolation even though toArrayBuffer is zero-copy.
  invalidatePreparedFileCache()
  const firstWordRead = await readWordBuffer('C:\\workspace\\example.docx')
  assert.deepEqual([...new Uint8Array(firstWordRead.buffer)], [0x50, 0x4b])
  new Uint8Array(firstWordRead.buffer)[0] = 0xff
  const secondWordRead = await readWordBuffer('C:\\workspace\\example.docx')
  assert.deepEqual([...new Uint8Array(secondWordRead.buffer)], [0x50, 0x4b])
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
  console.log('Desktop Channel lifecycle checks passed')
}

main()
  .finally(() => configureTauriBindings(undefined))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
