// Pure createWebWorker adapter replacing `monaco-editor/esm/vs/internal/common/workers.js`.
// Upstream `workers.js` in monaco-editor@0.56.0 has 73 top-level side-effect imports
// (including diffEditor, inlineCompletions, gpuActions, and quickAccess) before
// exporting `createWebWorker`. Aliasing it to this module keeps all 4 language
// workers (`css`, `html`, `json`, `typescript`) functional without pulling excluded
// editor contributions back into the main-thread bundle.

import { editor } from 'monaco-editor/editor/editor.api'

interface TrustedTypesPolicy {
  createScriptURL(value: string): string
}

interface TrustedTypesPolicyOptions {
  createScriptURL: (value: string) => string
}

interface TrustedTypesFactory {
  createPolicy(
    policyName: string,
    policyOptions: TrustedTypesPolicyOptions,
  ): TrustedTypesPolicy
}

interface MonacoEnvironmentWithWorkers {
  getWorker?: (moduleId: string, label: string) => Worker | Promise<Worker>
  getWorkerUrl?: (moduleId: string, label: string) => string
  createTrustedTypesPolicy?: (
    policyName: string,
    policyOptions: TrustedTypesPolicyOptions,
  ) => TrustedTypesPolicy | undefined
}

type MonacoWorkerGlobal = typeof globalThis & {
  MonacoEnvironment?: MonacoEnvironmentWithWorkers
  trustedTypes?: TrustedTypesFactory
  workerttPolicy?: TrustedTypesPolicy
}

interface WorkerDescriptor {
  label: string
  moduleId?: string
  createWorker?: () => Worker | Promise<Worker>
}

export interface MonacoWebWorkerCreateOptions {
  label?: string
  moduleId?: string
  createWorker?: () => Worker | Promise<Worker>
  createData?: unknown
  host?: editor.IInternalWebWorkerOptions['host']
  keepIdleModels?: boolean
}

function getWorkerGlobal(): MonacoWorkerGlobal {
  return globalThis as MonacoWorkerGlobal
}

function createTrustedTypesPolicy(
  policyName: string,
  policyOptions: TrustedTypesPolicyOptions,
): TrustedTypesPolicy | undefined {
  const workerGlobal = getWorkerGlobal()
  const monacoEnvironment = workerGlobal.MonacoEnvironment
  if (monacoEnvironment?.createTrustedTypesPolicy) {
    try {
      return monacoEnvironment.createTrustedTypesPolicy(policyName, policyOptions)
    } catch (err) {
      console.error(err)
      return undefined
    }
  }
  try {
    return workerGlobal.trustedTypes?.createPolicy(policyName, policyOptions)
  } catch (err) {
    console.error(err)
    return undefined
  }
}

let ttPolicy: TrustedTypesPolicy | undefined
const initialGlobal = getWorkerGlobal()
if (
  typeof self === 'object'
  && self.constructor
  && self.constructor.name === 'DedicatedWorkerGlobalScope'
  && initialGlobal.workerttPolicy !== undefined
) {
  ttPolicy = initialGlobal.workerttPolicy
} else {
  ttPolicy = createTrustedTypesPolicy('defaultWorkerFactory', {
    createScriptURL: (value: string) => value,
  })
}

function getWorker(descriptor: WorkerDescriptor): Worker | Promise<Worker> {
  const { label } = descriptor
  const monacoEnvironment = getWorkerGlobal().MonacoEnvironment
  if (monacoEnvironment) {
    if (typeof monacoEnvironment.getWorker === 'function') {
      return monacoEnvironment.getWorker('workerMain.js', label)
    }
    if (typeof monacoEnvironment.getWorkerUrl === 'function') {
      const workerUrl = monacoEnvironment.getWorkerUrl('workerMain.js', label)
      const scriptUrl = ttPolicy ? ttPolicy.createScriptURL(workerUrl) : workerUrl
      return new Worker(scriptUrl, { name: label, type: 'module' })
    }
  }
  if (descriptor.createWorker) {
    return descriptor.createWorker()
  }
  throw new Error(
    'You must define a function MonacoEnvironment.getWorkerUrl or MonacoEnvironment.getWorker',
  )
}

export function createWebWorker<T extends object>(
  opts: MonacoWebWorkerCreateOptions,
): editor.MonacoWebWorker<T> {
  const worker = Promise.resolve(
    getWorker({
      label: opts.label ?? 'monaco-editor-worker',
      moduleId: opts.moduleId,
      createWorker: opts.createWorker,
    }),
  ).then((w) => {
    w.postMessage('ignore')
    w.postMessage(opts.createData)
    return w
  })
  return editor.createWebWorker<T>({
    worker,
    host: opts.host,
    keepIdleModels: opts.keepIdleModels,
  })
}
