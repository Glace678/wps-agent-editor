/** Place the editor caret at the physical click; never select adjacent PDF chrome. */
export function placeCaretAtPoint(element: HTMLElement, x: number, clientY?: number): void {
  const doc = element.ownerDocument
  const selection = doc.getSelection()
  if (!selection) return
  const box = element.getBoundingClientRect()
  const y = clientY ?? box.top + box.height / 2
  const hit = doc.caretPositionFromPoint?.(x, y)
  if (hit && element.contains(hit.offsetNode)) {
    selection.collapse(hit.offsetNode, hit.offset)
    return
  }
  const legacy = doc.caretRangeFromPoint?.(x, y)
  if (legacy && element.contains(legacy.startContainer)) {
    selection.collapse(legacy.startContainer, legacy.startOffset)
    return
  }

  // Old engines: a collapsed caret normally has width 0 but a valid left and
  // height. Reuse one Range and compare those positions, not the box's left.
  const probe = doc.createRange()
  const walker = doc.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  let nearestNode: Node | null = null
  let nearestOffset = 0
  let nearestDistance = Infinity
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0
    for (let offset = 0; offset <= length; offset++) {
      probe.setStart(node, offset)
      probe.collapse(true)
      const rect = probe.getBoundingClientRect()
      if (rect.height === 0) continue
      const dy = clientY === undefined ? 0 : Math.abs(rect.top + rect.height / 2 - y) * 10
      const distance = dy + Math.abs(rect.left - x)
      if (distance >= nearestDistance) continue
      nearestDistance = distance
      nearestNode = node
      nearestOffset = offset
    }
  }
  if (nearestNode) selection.collapse(nearestNode, nearestOffset)
}
