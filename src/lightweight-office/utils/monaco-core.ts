// Unified Monaco Editor facade built on `editor.api` + lightweight language
// feature defaults (`css`, `html`, `json`, `typescript`).
// Editor UI contributions live in `./monaco-contrib` (loaded by CodeEditor),
// and Monarch grammars live in `./monaco-languages` (loaded lazily per file).
// Excluded intentionally: monaco-lsp-client, diffEditor, inlineCompletions,
// gpuActions, quickAccess, and the 84 eager Monarch grammar registrations.

import 'monaco-editor/features/codicon/register'

import * as css from 'monaco-editor/languages/features/css/register'
import * as html from 'monaco-editor/languages/features/html/register'
import * as json from 'monaco-editor/languages/features/json/register'
import * as typescript from 'monaco-editor/languages/features/typescript/register'

export * from 'monaco-editor/editor/editor.api'
export { css, html, json, typescript }
