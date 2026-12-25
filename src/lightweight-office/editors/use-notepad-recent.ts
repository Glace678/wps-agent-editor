import { useCallback, useEffect, useRef, useState } from 'react'
import { desktopApi } from '@/platform'
import { releaseDocumentGrant } from '@/platform/grants'
import { isSamePath } from '@/lib/path'
import { useEditorStore } from '@/stores/editor.store'
import { useFileSessionStore } from '@/stores/file-session.store'

type RecentFile = { path: string; name: string }

/** Ignore expired refreshes, including a slow save echo after Recent files was hidden. */
export function useNotepadRecent(filePath: string, enabled: boolean) {
  const [recentFiles, setRecentFiles] = useState<RecentFile[]>([])
  const revision = useRef(0)
  const current = useRef(false)
  const mountedRef = useRef(true)
  const filePathRef = useRef(filePath)
  filePathRef.current = filePath

  useEffect(() => {
    mountedRef.current = true
    const request = ++revision.current
    current.current = enabled
    if (!enabled) setRecentFiles([])
    else void desktopApi.files.getRecent().then(files => {
      if (revision.current === request) setRecentFiles(files)
    }, cause => {
      if (revision.current === request) console.warn('[TextEditor] Recent files unavailable:', cause)
    })
    return () => {
      mountedRef.current = false
      current.current = false
      revision.current++
    }
  }, [filePath, enabled])

  const rememberSavedFile = useCallback((path: string) => {
    const request = ++revision.current
    // Opening after a durable save still updates the backend's record as before.
    void desktopApi.files.open(path).then(opened => {
      const activeFile = useEditorStore.getState().currentFile
      const openFiles = useFileSessionStore.getState().openFiles
      const stillOpen = (mountedRef.current && isSamePath(filePathRef.current, path))
        || Boolean(activeFile && isSamePath(activeFile, path))
        || openFiles.some((open) => isSamePath(open, path))
      if (!stillOpen) releaseDocumentGrant(path)
      if (current.current && revision.current === request) setRecentFiles(opened.recent)
    }, cause => {
      if (current.current && revision.current === request) console.warn('[TextEditor] recent-file update failed:', cause)
    })
  }, [])
  return { recentFiles, rememberSavedFile }
}
