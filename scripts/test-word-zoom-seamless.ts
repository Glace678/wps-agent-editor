import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function read(rel: string) {
  return fs.readFileSync(path.join(root, rel), 'utf8')
}

function exists(rel: string) {
  return fs.existsSync(path.join(root, rel))
}

// 1. 测试焦点锚定算法（Focal-Point Anchoring）
function calculateAnchoredScroll(params: {
  currentScroll: { left: number; top: number }
  anchor: { x: number; y: number }
  oldZoom: number
  newZoom: number
}) {
  const { currentScroll, anchor, oldZoom, newZoom } = params
  const logicalX = (currentScroll.left + anchor.x) / oldZoom
  const logicalY = (currentScroll.top + anchor.y) / oldZoom

  const targetLeft = Math.max(0, Math.round(logicalX * newZoom - anchor.x))
  const targetTop = Math.max(0, Math.round(logicalY * newZoom - anchor.y))

  return { targetLeft, targetTop }
}

// 场景 A: 鼠标位于视口中心 (400, 300)，从 100% 放大到 125%
{
  const res = calculateAnchoredScroll({
    currentScroll: { left: 100, top: 200 },
    anchor: { x: 400, y: 300 },
    oldZoom: 1.0,
    newZoom: 1.25,
  })
  // logicalX = 500, logicalY = 500
  // targetLeft = 500 * 1.25 - 400 = 225
  // targetTop = 500 * 1.25 - 300 = 325
  assert.equal(res.targetLeft, 225)
  assert.equal(res.targetTop, 325)
}

// 场景 B: 鼠标位于文档左上角 (0, 0)，缩放时 (0, 0) 依然保持在原位
{
  const res = calculateAnchoredScroll({
    currentScroll: { left: 0, top: 0 },
    anchor: { x: 0, y: 0 },
    oldZoom: 1.0,
    newZoom: 2.0,
  })
  assert.equal(res.targetLeft, 0)
  assert.equal(res.targetTop, 0)
}

// 2. 结构性断言：word-editor.css 中已移除 transform 动画过渡与强制 height: 0
{
  const css = read('src/lightweight-office/word-editor.css')
  assert.doesNotMatch(
    css,
    /transition:\s*transform\s+100ms/,
    'word-editor.css must not have transform transition on pages or selection overlay',
  )
  assert.doesNotMatch(
    css,
    /data-word-zooming/,
    'word-editor.css must not have dynamic will-change zooming toggles',
  )
  assert.doesNotMatch(
    css,
    /\.presentation-editor__viewport\s*\{\s*height:\s*0\s*!important;?\s*\}/,
    'word-editor.css must not force height: 0 on .presentation-editor__viewport',
  )
  // spread 样式不得依赖 data-word-layout-mode：属性切换与引擎异步重绘之间
  // 存在时间差，限定到属性会在模式切换空档造成间距闪变。
  assert.match(
    css,
    /\.word-document-layout\s+\.superdoc-spread\s*\{/,
    'word-editor.css must style .superdoc-spread without mode attribute qualifier',
  )
  assert.doesNotMatch(
    css,
    /data-word-layout-mode='book'[\s\S]{0,160}superdoc-spread/,
    'spread styles must not be scoped by data-word-layout-mode',
  )
}

// 3. 结构性断言：WordEditor.tsx 挂载 data-manages-document-zoom 并支持平滑焦点缩放
{
  const wordEditor = read('src/lightweight-office/editors/WordEditor.tsx')
  assert.match(wordEditor, /data-manages-document-zoom/, 'WordEditor must manage document zoom')
  assert.match(wordEditor, /applyZoomWithAnchor/, 'WordEditor must provide applyZoomWithAnchor')
  assert.match(wordEditor, /normalizeWheelZoomDelta/, 'WordEditor must normalize wheel zoom delta')
  assert.doesNotMatch(wordEditor, /setIsZooming/, 'WordEditor must not toggle isZooming')
}

// 4. 结构性断言：提交的 patch-package 补丁包含全部 book/zoom 关键改动，
//    Vite 缓存失效逻辑迁到 clear-vite-cache.mjs。
{
  const patchContent = read('patches/superdoc+1.44.0.patch')
  // Keep only added lines (minus the '+++' file header): unchanged context and
  // removed lines would otherwise break sequence matching across the diff.
  const added = patchContent
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1))
    .join('\n')
  assert.match(
    added,
    /layoutMode === "book"/,
    'committed superdoc patch must change book mode in #applyZoom',
  )
  // setZoom 尾部：补丁后仅 semantic flow 才挂全量重绘；两条新增语句相邻。
  assert.match(
    added,
    /this\.#pendingDocChange = true;\s+this\.#scheduleRerender\(\);/,
    'setZoom patch must gate pendingDocChange/scheduleRerender behind semantic flow mode',
  )
  // renderBookMode：从第 0 页开始两页一排（Word 多页排法）
  assert.match(
    added,
    /for \(let i = 0; i < pages\.length; i \+= 2\)/,
    'renderBookMode patch must iterate spreads from page 0',
  )
  // #applyZoom 视口高度：必须显式设置为缩放后高度（负 margin 补偿在本
  // 应用 DOM 链中不收缩滚动区，留空 height 会导致缩小后页面下方出现
  // 数千 px 可滚动空白）。新增行保留原始模板字面量。
  assert.match(
    added,
    /viewportHost\.style\.height = `\$\{scaledHeight\}px`;/,
    'patch must set explicit scaled height on the book/vertical viewport host',
  )
  assert.match(
    added,
    /viewportHost\.style\.height = `\$\{scaledHeight\$1\}px`;/,
    'patch must set explicit scaled height on the horizontal viewport host',
  )
  // 缓存失效脚本必须仍清理 Vite 依赖预打包缓存，否则 dev server 重启跑旧引擎
  const cacheScript = read('scripts/clear-vite-cache.mjs')
  assert.match(
    cacheScript,
    /'\.vite'/,
    'clear-vite-cache must invalidate the Vite dependency prebundle cache',
  )
}

// 5. 结构性断言：引擎产物（node_modules）确实已打上缩放补丁，
//    防止 npm install 后漏跑 patch:superdoc 导致闪烁回归。
{
  // SuperDoc 的 chunk 文件名带内容哈希（src-<hash>.es.js），每个版本都变，
  // 按 pattern 解析实际文件并断言数量，避免硬编码哈希随版本失效。
  const chunksDir = 'node_modules/superdoc/dist/chunks'
  if (exists(chunksDir)) {
    const layoutChunks = fs
      .readdirSync(chunksDir)
      .filter((name) => /^src-.*\.(?:es\.js|cjs)$/.test(name))
      .sort()
    assert.equal(
      layoutChunks.length,
      2,
      `expected one ESM and one CJS superdoc layout chunk under ${chunksDir}, found ${layoutChunks.length}`,
    )
    for (const chunk of layoutChunks.map((name) => `${chunksDir}/${name}`)) {
      const code = read(chunk)
    assert.match(
      code,
      /if \(this\.#isSemanticFlowMode\(\)\) \{\s*\n\s*this\.#pendingDocChange = true;\s*\n\s*this\.#scheduleRerender\(\);/,
      `${chunk}: setZoom must skip the full rerender in paginated modes`,
    )
    assert.match(
      code,
      /mount\.style\.gap = `\$\{this\.pageGap\}px`;\s*\n\s*for \(let i = 0; i < pages\.length; i \+= 2\)/,
      `${chunk}: renderBookMode must pair pages two-up from page 0 with vertical gaps`,
    )
    // #applyZoom 的 horizontal/book/vertical 三个分支都必须显式设置
    // viewportHost 高度为缩放后高度（留空会在缩小时留下可滚动空白）。
    assert.match(
      code,
      /this\.#viewportHost\.style\.height = `\$\{scaledHeight\$1\}px`;/,
      `${chunk}: horizontal #applyZoom branch must set explicit viewport height`,
    )
    const explicitHeightCount = code
      .split(/this\.#viewportHost\.style\.height = `\$\{scaledHeight\}px`;/)
      .length - 1
    assert.equal(
      explicitHeightCount,
      2,
      `${chunk}: book and vertical #applyZoom branches must set explicit viewport height (found ${explicitHeightCount})`,
    )
    assert.doesNotMatch(
      code,
      /this\.#viewportHost\.style\.height = "";/,
      `${chunk}: no paginated #applyZoom branch may leave viewport height auto`,
    )
    assert.match(
      code,
      /setLayoutMode\(mode(?:,\s*options\s*=\s*\{\})?\)\s*\{[\s\S]{0,600}if \(this\.#repaintCurrentLayout\(\)\)/,
      `${chunk}: setLayoutMode must repaint existing layout synchronously via #repaintCurrentLayout()`,
    )
    assert.match(
      code,
      /#virtualizationSuspendedByLayoutMode = false;/,
      `${chunk}: PresentationEditor must track virtualization suspended by non-vertical layout mode`,
    )
    assert.match(
      code,
      /#syncVirtualizationForMode\(mode, options\)[\s\S]{0,500}options\?\.restoreVirtualization !== false/,
      `${chunk}: setLayoutMode must restore suspended virtualization on return to vertical unless opted out`,
    )
    assert.doesNotMatch(
      code,
      /setZoom\(zoom\)\s*\{[\s\S]{0,600}this\.#shouldScrollSelectionIntoView = true/,
      `${chunk}: setZoom must not force #shouldScrollSelectionIntoView = true`,
    )
    }
  }
}

// 6. 结构性断言：WordDocumentLayout 不再搬运/修补引擎 DOM，
//    改为同步模式切换 + 真实滚动容器锚定（无感切换）。
{
  const layout = read('src/lightweight-office/components/WordDocumentLayout.tsx')
  assert.doesNotMatch(
    layout,
    /pairBookPages|patchBookHostGeometry|resetBookHostGeometry/,
    'WordDocumentLayout must not move pages or patch host geometry (engine handles it natively)',
  )
  assert.doesNotMatch(
    layout,
    /pagesHost\.style\.minHeight\s*=\s*'0px'/,
    'WordDocumentLayout must not reset minHeight to 0px',
  )
  assert.doesNotMatch(
    layout,
    /ZOOM_SETTLE_MS/,
    'WordDocumentLayout must not delay fitsTwoPages evaluation with ZOOM_SETTLE_MS',
  )
  assert.doesNotMatch(
    layout,
    /coverWithPagesClone/,
    'WordDocumentLayout must not clone pages into a dead opacity: 0 cover overlay',
  )
  assert.doesNotMatch(
    layout,
    /cloneNode\(true\)/,
    'WordDocumentLayout must not deep-clone the pages host on mode switches',
  )
  assert.doesNotMatch(
    layout,
    /data-word-mode-swap-cover|wordModeSwapCover/,
    'WordDocumentLayout must not create data-word-mode-swap-cover nodes',
  )
  assert.doesNotMatch(
    layout,
    /containerRef\.current\?\.clientWidth/,
    'WordDocumentLayout must not read containerRef.current?.clientWidth synchronously during render',
  )
  assert.match(
    layout,
    /savedVirtualizationEnabledRef/,
    'WordDocumentLayout must save and restore virtualization.enabled across book <-> vertical mode swaps',
  )
  assert.match(layout, /captureScrollAnchor/, 'WordDocumentLayout must capture a scroll anchor before switching')
  assert.match(layout, /restoreScrollAnchor/, 'WordDocumentLayout must restore the scroll anchor after switching')
  assert.match(layout, /syncWordLayoutWithZoom/, 'WordDocumentLayout must export syncWordLayoutWithZoom for atomic threshold transitions')
  assert.match(layout, /\.super-editor-container\.contained/, 'WordDocumentLayout must target the real scroll container .super-editor-container.contained')
  assert.match(
    layout,
    /if \(next !== 'vertical'\)[\s\S]{0,200}stitchResetRef\.current\?\.\(\)/,
    'WordDocumentLayout must synchronously reset stitch gap before leaving vertical mode',
  )
  const css = read('src/lightweight-office/word-editor.css')
  assert.doesNotMatch(
    css,
    /data-word-mode-swap-cover/,
    'word-editor.css must not retain unused data-word-mode-swap-cover print rules',
  )
}

console.log('PASS  Word seamless zoom and anti-jitter / anti-blackscreen assertions passed')
