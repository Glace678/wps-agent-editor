import { useEffect } from 'react'
import * as monaco from '../utils/monaco-core'
import { isSamePath } from '@/lib/path'

interface CodeBreakpointDecorationsOptions {
  editorRef: React.MutableRefObject<monaco.editor.IStandaloneCodeEditor | null>
  loadState: 'loading' | 'ready' | 'error'
  debugBreakpoints: number[]
  debugCurrentFile: string|null
  filePath: string
  debugCurrentLine: number|null
  decorationsRef: React.MutableRefObject<monaco.editor.IEditorDecorationsCollection | null>
}

export function useCodeBreakpointDecorations({
    editorRef, loadState, debugBreakpoints, debugCurrentFile, filePath, debugCurrentLine, decorationsRef
}: CodeBreakpointDecorationsOptions) {
  useEffect(() => {
    if (loadState !== 'ready') return
    const editor = editorRef.current
    if (!editor) return
    const decorations: monaco.editor.IModelDeltaDecoration[] = []
    for (const line of debugBreakpoints) {
      decorations.push({
        range: new monaco.Range(line, 1, line, 1),
        options: {
          isWholeLine: false,
          glyphMarginClassName: 'officeagentic-debug-breakpoint-glyph',
          stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        },
      })
    }
    const isCurrentFile = debugCurrentFile !== null && isSamePath(debugCurrentFile, filePath)
    if (isCurrentFile && debugCurrentLine !== null) {
      decorations.push({
        range: new monaco.Range(debugCurrentLine, 1, debugCurrentLine, 1),
        options: {
          isWholeLine: true,
          className: 'officeagentic-debug-current-line',
          glyphMarginClassName: 'officeagentic-debug-current-glyph',
          stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        },
      })
    }
    decorationsRef.current?.set(decorations)
  }, [debugBreakpoints, debugCurrentFile, debugCurrentLine, filePath, loadState])
}
