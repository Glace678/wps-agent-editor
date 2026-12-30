// Single-source ESM -> CJS synchronizer and normalized parity gate for
// @fortune-sheet/react@1.0.4 (MIT).
//
// Usage:
//   node scripts/sync-fortune-react-cjs.mjs --check
//   node scripts/sync-fortune-react-cjs.mjs --write
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFortuneRollupCjsSync } from './lib/fortune-rollup-cjs-sync.mjs'

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_PATCH_REL = path.join('patches', '@fortune-sheet+react+1.0.4.patch')
const DEFAULT_ESM_REL = path.join('node_modules', '@fortune-sheet', 'react', 'dist', 'index.esm.js')
const DEFAULT_CJS_REL = path.join('node_modules', '@fortune-sheet', 'react', 'dist', 'index.js')

const PATCH_ESM_PATH = 'node_modules/@fortune-sheet/react/dist/index.esm.js'
const PATCH_CJS_PATH = 'node_modules/@fortune-sheet/react/dist/index.js'

const BODY_START_ANCHOR = 'function _arrayLikeToArray(r, a) {'

const CORE_NAMED_IMPORTS = Object.freeze([
  'defaultContext',
  'defaultSettings',
  'getSheetIndex',
  'colLocationByIndex',
  'fixPositionOnFrozenCells',
  'colLocation',
  'getFlowdata',
  'isAllowEdit',
  'handleColumnHeaderMouseDown',
  'handleColSizeHandleMouseDown',
  'handleColFreezeHandleMouseDown',
  'handleContextMenu',
  'selectTitlesMap',
  'selectTitlesRange',
  'fixColumnStyleOverflowInFreeze',
  'rowLocationByIndex',
  'rowLocation',
  'handleRowHeaderMouseDown',
  'handleRowSizeHandleMouseDown',
  'handleRowFreezeHandleMouseDown',
  'fixRowStyleOverflowInFreeze',
  'locale',
  'getStyleByCell',
  'getCellValue',
  'createRangeHightlight',
  'isInlineStringCell',
  'getInlineStringHTML',
  'valueShowEs',
  'escapeHTMLTag',
  'escapeScriptTag',
  'moveToEnd',
  'isShowHidenCR',
  'getrangeseleciton',
  'cancelNormalSelected',
  'moveHighlightCell',
  'israngeseleciton',
  'handleFormulaInput',
  'onSearchDialogMoveStart',
  'replaceAll',
  'replace',
  'searchAll',
  'searchNext',
  'normalizeSelection',
  'scrollToHighlightCell',
  'isLinkValid',
  'getRangetxt',
  'goToLink',
  'replaceHtml',
  'removeHyperlink',
  'onRangeSelectionModalMoveStart',
  'saveHyperlink',
  'createFilterOptions',
  'onImageMoveStart',
  'onImageResizeStart',
  'showComments',
  'setEditingComment',
  'onCommentBoxMoveStart',
  'onCommentBoxResizeStart',
  'confirmMessage',
  'getRangeByTxt',
  'getDropdownList',
  'setCellValue',
  'setConditionRules',
  'mergeBorder',
  'setDropcownValue',
  'handleCellAreaMouseDown',
  'handleCellAreaDoubleClick',
  'selectAll',
  'showLinkCard',
  'getCellRowColumn',
  'getCellHyperlink',
  'handleOverlayMouseMove',
  'handleOverlayMouseUp',
  'handleKeydownForZoom',
  'handleOverlayTouchStart',
  'handleOverlayTouchMove',
  'handleOverlayTouchEnd',
  'insertRowCol',
  'api',
  'drawArrow',
  'onCellsMoveStart',
  'createDropCellRange',
  'updateContextWithSheetData',
  'updateContextWithCanvas',
  'initFreeze',
  'Canvas',
  'handleGlobalWheel',
  'setCaretPosition',
  'getDataArr',
  'updateMoreCell',
  'getRegStr',
  'getOptionValue',
  'getSelectRange',
  'applyLocation',
  'updateItem',
  'update',
  'normalizedCellAttr',
  'updateFormat',
  'handleTextSize',
  'handleHorizontalAlign',
  'handleVerticalAlign',
  'handleScreenShot',
  'showImgChooser',
  'insertImage',
  'editComment',
  'deleteComment',
  'showHideComment',
  'showHideAllComments',
  'newComment',
  'handleSum',
  'autoSelectionFormula',
  'handleMerge',
  'handleBorder',
  'handleFreeze',
  'handleSort',
  'createFilter',
  'clearFilter',
  'toolbarItemSelectedFunc',
  'toolbarItemClickHandler',
  'handleTextColor',
  'handleTextBackground',
  'getInlineStringNoStyle',
  'rangeHightlightselected',
  'updateCell',
  'editSheetName',
  'cancelActiveImgItem',
  'MAX_ZOOM_RATIO',
  'MIN_ZOOM_RATIO',
  'addSheet',
  'indexToColumnChar',
  'sortSelection',
  'handleCopy',
  'deleteRowCol',
  'hideSelected',
  'showSelected',
  'removeActiveImage',
  'deleteSelectedCellText',
  'jfrefreshgrid',
  'handleLink',
  'handlePasteByClick',
  'deleteSheet',
  'opToPatch',
  'orderbydatafiler',
  'getFilterColumnValues',
  'getFilterColumnColors',
  'saveFilter',
  'calcSelectionInfo',
  'patchToOp',
  'filterPatch',
  'inverseRowColOptions',
  'ensureSheetIndex',
  'setFormulaCellInfoMap',
  'initSheetIndex',
  'handleGlobalKeyDown',
  'handlePaste',
  'groupValuesRefresh',
])

const REACT_NAMED_IMPORTS = Object.freeze([
  'useContext',
  'useRef',
  'useState',
  'useMemo',
  'useCallback',
  'useEffect',
  'useLayoutEffect',
  'useImperativeHandle',
])

const IMMER_NAMED_IMPORTS = Object.freeze([
  'applyPatches',
  'enablePatches',
  'produceWithPatches',
])

// Explicit Rollup ESM <-> CJS interop mapping for @fortune-sheet/react@1.0.4.
export const ROLLUP_INTEROP_MAP = Object.freeze([
  Object.freeze({ esm: 'React', cjs: "React__default['default']" }),
  Object.freeze({ esm: 'produce', cjs: "produce__default['default']" }),
  Object.freeze({ esm: '_', cjs: "___default['default']" }),
  Object.freeze({ esm: 'regeneratorRuntime', cjs: "regeneratorRuntime__default['default']" }),
  ...CORE_NAMED_IMPORTS.map((name) => Object.freeze({ esm: name, cjs: `core.${name}` })),
  ...REACT_NAMED_IMPORTS.map((name) => Object.freeze({ esm: name, cjs: `React.${name}` })),
  ...IMMER_NAMED_IMPORTS.map((name) => Object.freeze({ esm: name, cjs: `produce.${name}` })),
])

const EXPECTED_ESM_IMPORTS = Object.freeze([
  `import { ${CORE_NAMED_IMPORTS.join(', ')} } from '@fortune-sheet/core';`,
  `import React, { ${REACT_NAMED_IMPORTS.join(', ')} } from 'react';`,
  `import produce, { ${IMMER_NAMED_IMPORTS.join(', ')} } from 'immer';`,
  "import _ from 'lodash';",
  "import regeneratorRuntime from 'regenerator-runtime';",
])

const REQUIRED_CJS_PREAMBLE_LINES = Object.freeze([
  "'use strict';",
  "Object.defineProperty(exports, '__esModule', { value: true });",
  "var core = require('@fortune-sheet/core');",
  "var React = require('react');",
  "var produce = require('immer');",
  "var _ = require('lodash');",
  "var regeneratorRuntime = require('regenerator-runtime');",
  'var React__default = /*#__PURE__*/_interopDefaultLegacy(React);',
  'var produce__default = /*#__PURE__*/_interopDefaultLegacy(produce);',
  'var ___default = /*#__PURE__*/_interopDefaultLegacy(_);',
  'var regeneratorRuntime__default = /*#__PURE__*/_interopDefaultLegacy(regeneratorRuntime);',
])

const syncEngine = createFortuneRollupCjsSync({
  packageName: '@fortune-sheet/react',
  scriptName: 'sync-fortune-react-cjs.mjs',
  defaultRoot: DEFAULT_ROOT,
  defaultPatchRel: DEFAULT_PATCH_REL,
  defaultEsmRel: DEFAULT_ESM_REL,
  defaultCjsRel: DEFAULT_CJS_REL,
  patchEsmPath: PATCH_ESM_PATH,
  patchCjsPath: PATCH_CJS_PATH,
  bodyStartAnchor: BODY_START_ANCHOR,
  rollupInteropMap: ROLLUP_INTEROP_MAP,
  expectedEsmImports: EXPECTED_ESM_IMPORTS,
  requiredCjsPreambleLines: REQUIRED_CJS_PREAMBLE_LINES,
})

export const normalizeCjsToEsm = syncEngine.normalizeCjsToEsm
export const transformEsmBodyToCjs = syncEngine.transformEsmBodyToCjs
export const parseEsmExports = syncEngine.parseEsmExports
export const parseCjsExports = syncEngine.parseCjsExports
export const parsePatchFileSections = syncEngine.parsePatchFileSections
export const verifyPatchParity = syncEngine.verifyPatchParity
export const verifyInstalledParity = syncEngine.verifyInstalledParity
export const generateCjsFromEsm = syncEngine.generateCjsFromEsm
export const runFortuneReactParityCheck = syncEngine.runParityCheck
export const runFortuneReactSyncWrite = syncEngine.runSyncWrite

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  syncEngine.runSyncCli(process.argv, DEFAULT_ROOT)
}
