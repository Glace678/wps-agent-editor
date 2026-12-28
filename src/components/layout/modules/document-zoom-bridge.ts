/**
 * 命令式缩放桥：供顶层菜单与全局快捷键统一调用，不依赖 React/JSX 运行时。
 * - defaultZoomBridge：DocumentZoom provider 挂载时注册（默认文档缩放容器）
 * - overrideZoomBridge：自管缩放的编辑器（Excel/文本/代码/PDF/演示）注册的优先实现
 */
export type DocumentZoomCommand = 'zoomIn' | 'zoomOut' | 'zoomReset'

export interface DocumentZoomBridge {
  zoomIn: () => void
  zoomOut: () => void
  zoomReset: () => void
}

let defaultZoomBridge: DocumentZoomBridge | null = null
let overrideZoomBridge: DocumentZoomBridge | null = null

/** DocumentZoom provider 挂载时注册默认桥；返回注销函数（仅注销自身）。 */
export function registerDefaultDocumentZoomBridge(bridge: DocumentZoomBridge): () => void {
  defaultZoomBridge = bridge
  return () => {
    if (defaultZoomBridge === bridge) defaultZoomBridge = null
  }
}

/** 自管缩放的编辑器注册覆盖桥；返回注销函数（仅注销自身，避免新旧实例互踩）。 */
export function registerDocumentZoomOverride(bridge: DocumentZoomBridge): () => void {
  overrideZoomBridge = bridge
  return () => {
    if (overrideZoomBridge === bridge) overrideZoomBridge = null
  }
}

/** 当前是否存在自管缩放编辑器注册的覆盖桥。 */
export function hasDocumentZoomOverride(): boolean {
  return overrideZoomBridge !== null
}

/** 菜单与全局快捷键显式调用缩放命令；返回是否被消费。 */
export function invokeDocumentZoomCommand(command: DocumentZoomCommand): boolean {
  const bridge = overrideZoomBridge ?? defaultZoomBridge
  if (!bridge) return false
  bridge[command]()
  return true
}
