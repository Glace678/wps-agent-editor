// Pure-Node regression verifier for shared DOM MutationObserver multiplexing
// and early-disposal DOMContentLoaded listener cleanup.
// Run: node --import tsx scripts/verify-dom-observer-multiplexing.mjs
import assert from 'node:assert/strict'
import { observeDocumentMutations } from '../src/lightweight-office/dom-observer.ts'

function createDomEnv({ hasBody = true, hasRaf = true } = {}) {
  const observers = []
  const rafQueue = new Map()
  const timeoutQueue = new Map()
  const domListeners = new Set()
  let nextTimerId = 1
  let rafScheduledCount = 0
  let rafCanceledCount = 0
  let timeoutScheduledCount = 0
  let timeoutCanceledCount = 0
  let addListenerCalls = 0
  let removeListenerCalls = 0

  class MockMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.observed = []
      this.disconnected = false
      observers.push(this)
    }

    observe(target, options) {
      this.observed.push({ target, options })
    }

    disconnect() {
      this.disconnected = true
    }

    trigger(records = [{}]) {
      if (this.disconnected) return
      this.callback(records, this)
    }
  }

  const documentMock = {
    body: hasBody ? {} : null,
    addEventListener(type, listener) {
      if (type === 'DOMContentLoaded') {
        addListenerCalls += 1
        domListeners.add(listener)
      }
    },
    removeEventListener(type, listener) {
      if (type === 'DOMContentLoaded') {
        removeListenerCalls += 1
        domListeners.delete(listener)
      }
    },
  }

  const windowMock = {
    setTimeout(fn) {
      timeoutScheduledCount += 1
      const id = nextTimerId++
      timeoutQueue.set(id, fn)
      return id
    },
    clearTimeout(id) {
      if (timeoutQueue.delete(id)) {
        timeoutCanceledCount += 1
      }
    },
  }

  if (hasRaf) {
    windowMock.requestAnimationFrame = (fn) => {
      rafScheduledCount += 1
      const id = nextTimerId++
      rafQueue.set(id, fn)
      return id
    }
    windowMock.cancelAnimationFrame = (id) => {
      if (rafQueue.delete(id)) {
        rafCanceledCount += 1
      }
    }
  }

  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  }

  globalThis.document = documentMock
  globalThis.window = windowMock
  globalThis.MutationObserver = MockMutationObserver
  globalThis.requestAnimationFrame = windowMock.requestAnimationFrame
  globalThis.cancelAnimationFrame = windowMock.cancelAnimationFrame

  return {
    document: documentMock,
    window: windowMock,
    observers,
    domListeners,
    rafQueue,
    timeoutQueue,
    stats() {
      return {
        observerCount: observers.length,
        activeObserverCount: observers.filter((obs) => !obs.disconnected).length,
        rafScheduledCount,
        rafCanceledCount,
        timeoutScheduledCount,
        timeoutCanceledCount,
        addListenerCalls,
        removeListenerCalls,
        activeDomListenerCount: domListeners.size,
      }
    },
    triggerAllActiveObservers(burstSize = 1) {
      const active = observers.filter((obs) => !obs.disconnected)
      for (let i = 0; i < burstSize; i += 1) {
        for (const obs of active) {
          obs.trigger()
        }
      }
    },
    flushRaf() {
      const callbacks = [...rafQueue.values()]
      rafQueue.clear()
      for (const cb of callbacks) cb(0)
    },
    flushTimeouts() {
      const callbacks = [...timeoutQueue.values()]
      timeoutQueue.clear()
      for (const cb of callbacks) cb()
    },
    fireDomContentLoaded() {
      documentMock.body = {}
      const listeners = [...domListeners]
      domListeners.clear()
      for (const listener of listeners) listener()
    },
    restore() {
      globalThis.document = prev.document
      globalThis.window = prev.window
      globalThis.MutationObserver = prev.MutationObserver
      globalThis.requestAnimationFrame = prev.requestAnimationFrame
      globalThis.cancelAnimationFrame = prev.cancelAnimationFrame
    },
  }
}

const failures = []
function runCase(name, fn) {
  try {
    fn()
    console.log(`PASS: ${name}`)
  } catch (err) {
    failures.push({ name, err })
    console.error(`FAIL: ${name}`)
    console.error(`  ${err instanceof Error ? err.message : String(err)}`)
  }
}

runCase('3 concurrent callers share 1 MutationObserver and 1 rAF per mutation burst', () => {
  const env = createDomEnv({ hasBody: true, hasRaf: true })
  try {
    let scansA = 0
    let scansB = 0
    let scansC = 0

    const disposeA = observeDocumentMutations(() => { scansA += 1 })
    const disposeB = observeDocumentMutations(() => { scansB += 1 })
    const disposeC = observeDocumentMutations(() => { scansC += 1 })

    assert.equal(env.stats().observerCount, 1, 'should allocate exactly 1 MutationObserver for 3 callers')
    assert.equal(env.observers[0].observed.length, 1, 'should call observer.observe once')
    assert.equal(env.observers[0].observed[0].target, env.document, 'should observe document')
    assert.deepEqual(
      env.observers[0].observed[0].options,
      { childList: true, subtree: true },
      'should observe childList and subtree',
    )
    assert.deepEqual([scansA, scansB, scansC], [1, 1, 1], 'each caller should get 1 synchronous initial scan')

    // Simulate a burst of 5 mutations in the same frame.
    env.triggerAllActiveObservers(5)
    assert.equal(env.stats().rafScheduledCount, 1, 'mutation burst should schedule exactly 1 animation frame')
    assert.equal(env.rafQueue.size, 1, 'exactly 1 pending rAF callback should be queued')

    env.flushRaf()
    assert.deepEqual([scansA, scansB, scansC], [2, 2, 2], 'all 3 scans should run once on frame flush')

    disposeA()
    disposeB()
    assert.equal(env.stats().activeObserverCount, 1, 'observer must remain active while 1 subscriber remains')

    disposeC()
    assert.equal(env.stats().activeObserverCount, 0, 'observer must disconnect when last subscriber disposes')
  } finally {
    env.restore()
  }
})

runCase('duplicate function references dispose independently and disposers are idempotent', () => {
  const env = createDomEnv({ hasBody: true, hasRaf: true })
  try {
    let calls = 0
    const sharedScan = () => { calls += 1 }

    const dispose1 = observeDocumentMutations(sharedScan)
    const dispose2 = observeDocumentMutations(sharedScan)

    assert.equal(env.stats().observerCount, 1, 'should share 1 MutationObserver')
    assert.equal(calls, 2, 'each registration should run initial synchronous scan')

    dispose1()
    dispose1() // idempotent second call must not affect dispose2
    assert.equal(env.stats().activeObserverCount, 1, 'second subscriber must keep observer active')

    env.triggerAllActiveObservers(1)
    env.flushRaf()
    assert.equal(calls, 3, 'only the remaining subscriber should run')

    dispose2()
    dispose2()
    assert.equal(env.stats().activeObserverCount, 0, 'observer should disconnect after second subscriber disposes')
  } finally {
    env.restore()
  }
})

runCase('flush isolates errors and handles re-entrant disposal safely', () => {
  const env = createDomEnv({ hasBody: true, hasRaf: true })
  try {
    let calls1 = 0
    let calls2 = 0
    let calls3 = 0
    let shouldThrow = false
    let dispose3 = () => {}

    const dispose1 = observeDocumentMutations(() => {
      calls1 += 1
      if (shouldThrow) throw new Error('boom')
    })
    const dispose2 = observeDocumentMutations(() => {
      calls2 += 1
      if (shouldThrow) dispose3()
    })
    dispose3 = observeDocumentMutations(() => {
      calls3 += 1
    })

    shouldThrow = true
    env.triggerAllActiveObservers(1)
    env.flushRaf()

    assert.equal(calls1, 2, 'throwing subscriber ran')
    assert.equal(calls2, 2, 'subsequent subscriber still ran after earlier throw')
    assert.equal(calls3, 1, 'subscriber disposed re-entrantly during flush must be skipped')

    dispose1()
    dispose2()
    assert.equal(env.stats().activeObserverCount, 0, 'observer disconnected after remaining subscribers disposed')
  } finally {
    env.restore()
  }
})

runCase('disposing before DOMContentLoaded removes the listener with 0 leaked listeners', () => {
  const env = createDomEnv({ hasBody: false, hasRaf: true })
  try {
    let scans = 0
    const dispose1 = observeDocumentMutations(() => { scans += 1 })
    const dispose2 = observeDocumentMutations(() => { scans += 1 })
    const dispose3 = observeDocumentMutations(() => { scans += 1 })

    assert.equal(env.stats().observerCount, 0, 'should not create observer before document.body exists')
    assert.equal(env.stats().addListenerCalls, 1, 'should attach only 1 shared DOMContentLoaded listener')
    assert.equal(env.stats().activeDomListenerCount, 1, '1 DOMContentLoaded listener should be active')

    dispose1()
    dispose2()
    assert.equal(env.stats().activeDomListenerCount, 1, 'listener should remain while 1 subscriber waits')

    dispose3()
    assert.equal(env.stats().removeListenerCalls, 1, 'should call removeEventListener on last early dispose')
    assert.equal(env.stats().activeDomListenerCount, 0, '0 DOMContentLoaded listeners should remain leaked')

    env.fireDomContentLoaded()
    assert.equal(env.stats().observerCount, 0, 'no observer should start after all early subscribers disposed')
    assert.equal(scans, 0, 'no scans should run after all early subscribers disposed')
  } finally {
    env.restore()
  }
})

runCase('DOMContentLoaded starts 1 shared observer and scans all waiting subscribers', () => {
  const env = createDomEnv({ hasBody: false, hasRaf: true })
  try {
    let scansA = 0
    let scansB = 0
    const disposeA = observeDocumentMutations(() => { scansA += 1 })
    const disposeB = observeDocumentMutations(() => { scansB += 1 })

    assert.equal(env.stats().observerCount, 0)
    assert.equal(env.stats().activeDomListenerCount, 1)

    env.fireDomContentLoaded()
    assert.equal(env.stats().observerCount, 1, 'DOMContentLoaded should start 1 shared observer')
    assert.deepEqual([scansA, scansB], [1, 1], 'both waiting subscribers should scan on DOMContentLoaded')

    env.triggerAllActiveObservers(2)
    assert.equal(env.stats().rafScheduledCount, 1)
    env.flushRaf()
    assert.deepEqual([scansA, scansB], [2, 2])

    disposeA()
    disposeB()
    assert.equal(env.stats().activeObserverCount, 0)
  } finally {
    env.restore()
  }
})

runCase('re-registering after full teardown creates a fresh observer cleanly', () => {
  const env = createDomEnv({ hasBody: true, hasRaf: true })
  try {
    let scansFirst = 0
    const disposeFirst = observeDocumentMutations(() => { scansFirst += 1 })
    env.triggerAllActiveObservers(1)
    disposeFirst() // cancels pending frame and disconnects observer

    assert.equal(env.stats().observerCount, 1)
    assert.equal(env.stats().activeObserverCount, 0)
    assert.equal(env.stats().rafCanceledCount, 1, 'pending rAF should be canceled on teardown')
    assert.equal(env.rafQueue.size, 0)

    let scansSecond = 0
    const disposeSecond = observeDocumentMutations(() => { scansSecond += 1 })
    assert.equal(env.stats().observerCount, 2, 're-registering after teardown should create a fresh observer')
    assert.equal(env.stats().activeObserverCount, 1)
    assert.equal(scansSecond, 1)

    env.triggerAllActiveObservers(1)
    env.flushRaf()
    assert.equal(scansFirst, 1, 'previous disposed subscriber must not run')
    assert.equal(scansSecond, 2, 'new subscriber must receive mutations')

    disposeSecond()
    assert.equal(env.stats().activeObserverCount, 0)
  } finally {
    env.restore()
  }
})

runCase('setTimeout fallback coalesces mutations and clears timer on teardown when rAF is absent', () => {
  const env = createDomEnv({ hasBody: true, hasRaf: false })
  try {
    let scansA = 0
    let scansB = 0
    const disposeA = observeDocumentMutations(() => { scansA += 1 })
    const disposeB = observeDocumentMutations(() => { scansB += 1 })

    env.triggerAllActiveObservers(3)
    assert.equal(env.stats().timeoutScheduledCount, 1, 'should schedule 1 setTimeout fallback')
    env.flushTimeouts()
    assert.deepEqual([scansA, scansB], [2, 2], 'both subscribers should run when timeout flushes')

    env.triggerAllActiveObservers(1)
    assert.equal(env.timeoutQueue.size, 1)
    disposeA()
    disposeB()
    assert.equal(env.stats().timeoutCanceledCount, 1, 'teardown should clear pending setTimeout')
    assert.equal(env.timeoutQueue.size, 0)
  } finally {
    env.restore()
  }
})

if (failures.length > 0) {
  console.error(`\n${failures.length} case(s) failed`)
  process.exit(1)
}

console.log('\nAll DOM observer multiplexing checks passed')
