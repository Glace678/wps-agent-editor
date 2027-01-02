import { useCallback, useEffect, useRef, useState } from 'react'
import { desktopApi } from '@/platform'
import { releaseUnusedDocumentGrant } from '../utils/save-as-guard'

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
      releaseUnusedDocumentGrant(path, mountedRef.current ? filePathRef.current : null)
      if (current.current && revision.current === request) setRecentFiles(opened.recent)
    }, cause => {
      if (current.current && revision.current === request) console.warn('[TextEditor] recent-file update failed:', cause)
    })
  }, [])
  return { recentFiles, rememberSavedFile }
}
