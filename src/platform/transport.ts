import { Channel as TauriChannel, invoke as tauriInvoke } from '@tauri-apps/api/core'
import { listen as tauriListen } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import type {
  DesktopChannel,
  DesktopRuntime,
  DesktopTransport,
  InvokeBody,
  InvokeOptions,
} from '@/types/desktop-api'
import { AppError, unavailableError } from './app-error'

interface TauriEvent<T> {
  event: string
  id: number
  payload: T
}

interface TauriBindings {
  invoke: <T>(command: string, args?: InvokeBody, options?: InvokeOptions) => Promise<T>
  listen?: <T>(event: string, handler: (event: TauriEvent<T>) => void) => Promise<() => void>
  channel?: new <T>(handler?: (message: T) => void) => DesktopChannel<T>
}

interface TauriInternalsMetadata {
  currentWindow?: { label?: unknown }
  currentWebview?: { label?: unknown }
}

interface TauriInternals {
  metadata?: TauriInternalsMetadata
}

interface DesktopGlobal {
  __TAURI_INTERNALS__?: TauriInternals
}

function hasCurrentWebviewWindowMetadata(internals: TauriInternals | undefined): boolean {
  return typeof internals?.metadata?.currentWindow?.label === 'string'
    && typeof internals?.metadata?.currentWebview?.label === 'string'
}

const NOOP_CHANNEL_HANDLER = (): void => undefined

class SafeTauriChannel<T> extends TauriChannel<T> {
  constructor(handler?: (message: T) => void) {
    super(typeof handler === 'function' ? handler : NOOP_CHANNEL_HANDLER)
  }

  override get onmessage(): (response: T) => void {
    return super.onmessage
  }

  override set onmessage(handler: ((response: T) => void) | null | undefined) {
    super.onmessage = typeof handler === 'function' ? handler : NOOP_CHANNEL_HANDLER
  }
}

let configuredBindings: TauriBindings | undefined

function desktopGlobal(): DesktopGlobal | undefined {
  return typeof window === 'undefined' ? undefined : window as unknown as DesktopGlobal
}

function bindings(): TauriBindings | undefined {
  if (configuredBindings) return configuredBindings
  const internals = desktopGlobal()?.__TAURI_INTERNALS__
  if (!internals) return undefined
  return {
    invoke: <T>(command: string, args?: InvokeBody, options?: InvokeOptions) =>
      tauriInvoke<T>(
        command,
        // Tauri's InvokeArgs is a plain Record<string, unknown>; InvokeBody
        // widens it with binary/channel branches. At the boundary the channel
        // is serialized via its toJSON, so the cast is type-only, runtime-equal.
        args as Record<string, unknown>,
        options ? { headers: options.headers ?? {} } : undefined,
      ),
    listen: <T>(event: string, handler: (message: TauriEvent<T>) => void) =>
      hasCurrentWebviewWindowMetadata(internals)
        ? getCurrentWebviewWindow().listen<T>(event, handler)
        : tauriListen<T>(event, handler),
    channel: SafeTauriChannel as unknown as TauriBindings['channel'],
  }
}

export function configureTauriBindings(value: TauriBindings | undefined): void {
  configuredBindings = value
}

export function isTauriAvailable(): boolean {
  return Boolean(bindings())
}

export function detectDesktopRuntime(): DesktopRuntime {
  return isTauriAvailable() ? 'tauri' : 'web'
}

function createChannel<T>(handler?: (message: T) => void): DesktopChannel<T> {
  const Channel = bindings()?.channel
  if (!Channel) throw unavailableError('Tauri channel transport')
  return new Channel(typeof handler === 'function' ? handler : NOOP_CHANNEL_HANDLER)
}

async function invoke<T>(command: string, args?: InvokeBody, options?: InvokeOptions): Promise<T> {
  const current = bindings()
  if (!current) throw unavailableError(`Desktop command ${command}`)
  try {
    return await current.invoke<T>(command, args, options)
  } catch (error) {
    throw AppError.from(error, command)
  }
}

async function listen<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  const current = bindings()
  if (!current?.listen) throw unavailableError(`Desktop event ${event}`)
  return current.listen<T>(event, (message) => handler(message.payload))
}

export const desktopTransport: DesktopTransport = {
  get runtime() {
    return detectDesktopRuntime()
  },
  invoke,
  listen,
  channel: createChannel,
}
