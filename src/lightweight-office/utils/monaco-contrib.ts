// Explicit Monaco Editor UI contributions required by CodeEditor.
// Loaded alongside `use-monaco-document.tsx` before `monaco.editor.create(...)`
// so `ProblemsView` and `LightweightDocumentEditor` never pull in editor UI
// widgets when only reading markers or models via `./monaco-core`.

import 'monaco-editor/features/bracketMatching/register'
import 'monaco-editor/features/clipboard/register'
import 'monaco-editor/features/comment/register'
import 'monaco-editor/features/find/register'
import 'monaco-editor/features/folding/register'
import 'monaco-editor/features/format/register'
import 'monaco-editor/features/hover/register'
import 'monaco-editor/features/indentation/register'
import 'monaco-editor/features/lineSelection/register'
import 'monaco-editor/features/linesOperations/register'
import 'monaco-editor/features/multicursor/register'
import 'monaco-editor/features/stickyScroll/register'
import 'monaco-editor/editor/contrib/suggest/browser/suggestController'
import 'monaco-editor/features/wordHighlighter/register'
import 'monaco-editor/features/wordOperations/register'

// Pre-register singleton DI services that Monaco 0.56's lazy worker modes
// (`tsMode`/`jsonMode`/`cssMode`/`htmlMode` -> `internal/common/workers.js`)
// expect in `StandaloneServices` once the first editor is created.
import 'monaco-editor/editor/common/services/treeViewsDndService'
import 'monaco-editor/editor/contrib/codelens/browser/codeLensCache'
import 'monaco-editor/editor/contrib/editorState/browser/keybindingCancellation'
import 'monaco-editor/editor/contrib/gotoError/browser/markerNavigationService'
import 'monaco-editor/editor/contrib/gotoSymbol/browser/symbolNavigation'
import 'monaco-editor/editor/contrib/inlayHints/browser/inlayHintsController'
