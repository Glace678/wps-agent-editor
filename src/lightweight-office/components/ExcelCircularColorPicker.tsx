import { normalizeExcelToolbarColor } from '../utils/excel-color'
import {
  createLatestFrameCoalescer,
  getCappedExcelDevicePixelRatio,
} from '../utils/excel-viewport-lifecycle'
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { isImeComposing } from '@/lib/ime'
import { hasOpenModalDialog } from '@/lib/use-modal-dialog'

export interface RGB {
  r: number
  g: number
  b: number
}

export interface HSV {
  h: number // 0 - 360
  s: number // 0 - 1
  v: number // 0 - 1
}

export function hsvToRgb(h: number, s: number, v: number): RGB {
  const normH = ((h % 360) + 360) % 360
  const normS = Math.max(0, Math.min(1, s))
  const normV = Math.max(0, Math.min(1, v))

  const c = normV * normS
  const x = c * (1 - Math.abs(((normH / 60) % 2) - 1))
  const m = normV - c

  let rPrime = 0
  let gPrime = 0
  let bPrime = 0

  if (normH < 60) {
    rPrime = c
    gPrime = x
    bPrime = 0
  } else if (normH < 120) {
    rPrime = x
    gPrime = c
    bPrime = 0
  } else if (normH < 180) {
    rPrime = 0
    gPrime = c
    bPrime = x
  } else if (normH < 240) {
    rPrime = 0
    gPrime = x
    bPrime = c
  } else if (normH < 300) {
    rPrime = x
    gPrime = 0
    bPrime = c
  } else {
    rPrime = c
    gPrime = 0
    bPrime = x
  }

  return {
    r: Math.round((rPrime + m) * 255),
    g: Math.round((gPrime + m) * 255),
    b: Math.round((bPrime + m) * 255),
  }
}

export function rgbToHsv(r: number, g: number, b: number): HSV {
  const normR = Math.max(0, Math.min(255, r)) / 255
  const normG = Math.max(0, Math.min(255, g)) / 255
  const normB = Math.max(0, Math.min(255, b)) / 255

  const max = Math.max(normR, normG, normB)
  const min = Math.min(normR, normG, normB)
  const delta = max - min

  let h = 0
  if (delta > 0) {
    if (max === normR) {
      h = 60 * (((normG - normB) / delta) % 6)
    } else if (max === normG) {
      h = 60 * ((normB - normR) / delta + 2)
    } else {
      h = 60 * ((normR - normG) / delta + 4)
    }
  }
  if (h < 0) h += 360

  const s = max === 0 ? 0 : delta / max
  const v = max

  return { h, s, v }
}

export function rgbToHex(rgb: RGB): string {
  const toHex = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, '0')
      .toUpperCase()
  return `#${toHex(rgb.r)}${toHex(rgb.g)}${toHex(rgb.b)}`
}

export function hexToRgb(hex: string): RGB | null {
  const value = hex.trim()
  const color = normalizeExcelToolbarColor(/^[a-f\d]{3,8}$/i.test(value) ? '#' + value : value)
  if (!color) return null
  return {
    r: Number.parseInt(color.slice(1, 3), 16),
    g: Number.parseInt(color.slice(3, 5), 16),
    b: Number.parseInt(color.slice(5, 7), 16),
  }
}

const WHEEL_SIZE = 148
const WHEEL_RADIUS = WHEEL_SIZE / 2 - 4
const DEFAULT_INITIAL_COLOR = '#7092BE'

interface ColorPickerLabels {
  region: string
  reset: string
  confirm: string
  hexCode: string
  colorMode: string
  colorWheel: string
  colorWheelRoleDescription: string
  brightnessSlider: string
  wheelValueText: (hue: number, saturation: number, hex: string) => string
  red: string
  redAria: string
  green: string
  greenAria: string
  blue: string
  blueAria: string
}

const COLOR_PICKER_LABELS: Record<string, ColorPickerLabels> = {
  'zh-CN': {
    region: '颜色选择器',
    reset: '重置颜色',
    confirm: '确定',
    hexCode: 'Hex 颜色代码',
    colorMode: '颜色模式',
    colorWheel: '色轮（色相与饱和度）',
    colorWheelRoleDescription: '二维颜色滑块',
    brightnessSlider: '亮度',
    wheelValueText: (hue, saturation, hex) => `色相 ${hue}°，饱和度 ${saturation}%，${hex}`,
    red: '红色',
    redAria: '红色通道',
    green: '绿色',
    greenAria: '绿色通道',
    blue: '蓝色',
    blueAria: '蓝色通道',
  },
  en: {
    region: 'Color Picker',
    reset: 'Reset color',
    confirm: 'OK',
    hexCode: 'Hex color code',
    colorMode: 'Color mode',
    colorWheel: 'Color wheel (hue and saturation)',
    colorWheelRoleDescription: '2D color slider',
    brightnessSlider: 'Brightness',
    wheelValueText: (hue, saturation, hex) => `Hue ${hue}°, saturation ${saturation}%, ${hex}`,
    red: 'Red',
    redAria: 'Red channel',
    green: 'Green',
    greenAria: 'Green channel',
    blue: 'Blue',
    blueAria: 'Blue channel',
  },
  ja: {
    region: 'カラーピッカー',
    reset: '色をリセット',
    confirm: '確定',
    hexCode: 'Hex カラーコード',
    colorMode: 'カラーモード',
    colorWheel: 'カラーホイール（色相と彩度）',
    colorWheelRoleDescription: '2D カラースライダー',
    brightnessSlider: '明度',
    wheelValueText: (hue, saturation, hex) => `色相 ${hue}°、彩度 ${saturation}%、${hex}`,
    red: '赤',
    redAria: '赤チャンネル',
    green: '緑',
    greenAria: '緑チャンネル',
    blue: '青',
    blueAria: '青チャンネル',
  },
  es: {
    region: 'Selector de color',
    reset: 'Restablecer color',
    confirm: 'Aceptar',
    hexCode: 'Código de color Hex',
    colorMode: 'Modo de color',
    colorWheel: 'Rueda de color (tono y saturación)',
    colorWheelRoleDescription: 'Control deslizante de color 2D',
    brightnessSlider: 'Brillo',
    wheelValueText: (hue, saturation, hex) => `Tono ${hue}°, saturación ${saturation}%, ${hex}`,
    red: 'Rojo',
    redAria: 'Canal rojo',
    green: 'Verde',
    greenAria: 'Canal verde',
    blue: 'Azul',
    blueAria: 'Canal azul',
  },
  pt: {
    region: 'Seletor de cores',
    reset: 'Redefinir cor',
    confirm: 'OK',
    hexCode: 'Código de cor Hex',
    colorMode: 'Modo de cor',
    colorWheel: 'Roda de cores (matiz e saturação)',
    colorWheelRoleDescription: 'Controle deslizante de cor 2D',
    brightnessSlider: 'Brilho',
    wheelValueText: (hue, saturation, hex) => `Matiz ${hue}°, saturação ${saturation}%, ${hex}`,
    red: 'Vermelho',
    redAria: 'Canal vermelho',
    green: 'Verde',
    greenAria: 'Canal verde',
    blue: 'Azul',
    blueAria: 'Canal azul',
  },
  de: {
    region: 'Farbwähler',
    reset: 'Farbe zurücksetzen',
    confirm: 'OK',
    hexCode: 'Hex-Farbcode',
    colorMode: 'Farbmodus',
    colorWheel: 'Farbrad (Farbton und Sättigung)',
    colorWheelRoleDescription: '2D-Farbregler',
    brightnessSlider: 'Helligkeit',
    wheelValueText: (hue, saturation, hex) => `Farbton ${hue}°, Sättigung ${saturation} %, ${hex}`,
    red: 'Rot',
    redAria: 'Rotkanal',
    green: 'Grün',
    greenAria: 'Grünkanal',
    blue: 'Blau',
    blueAria: 'Blaukanal',
  },
  fr: {
    region: 'Sélecteur de couleur',
    reset: 'Réinitialiser',
    confirm: 'OK',
    hexCode: 'Code couleur Hex',
    colorMode: 'Mode de couleur',
    colorWheel: 'Roue chromatique (teinte et saturation)',
    colorWheelRoleDescription: 'Curseur de couleur 2D',
    brightnessSlider: 'Luminosité',
    wheelValueText: (hue, saturation, hex) => `Teinte ${hue}°, saturation ${saturation} %, ${hex}`,
    red: 'Rouge',
    redAria: 'Canal rouge',
    green: 'Vert',
    greenAria: 'Canal vert',
    blue: 'Bleu',
    blueAria: 'Canal bleu',
  },
  ru: {
    region: 'Выбор цвета',
    reset: 'Сбросить цвет',
    confirm: 'ОК',
    hexCode: 'Hex-код цвета',
    colorMode: 'Цветовой режим',
    colorWheel: 'Цветовой круг (оттенок и насыщенность)',
    colorWheelRoleDescription: '2D-ползунок цвета',
    brightnessSlider: 'Яркость',
    wheelValueText: (hue, saturation, hex) => `Оттенок ${hue}°, насыщенность ${saturation}%, ${hex}`,
    red: 'Красный',
    redAria: 'Красный канал',
    green: 'Зелёный',
    greenAria: 'Зелёный канал',
    blue: 'Синий',
    blueAria: 'Синий канал',
  },
  ar: {
    region: 'منتقي الألوان',
    reset: 'إعادة تعيين اللون',
    confirm: 'موافق',
    hexCode: 'رمز اللون Hex',
    colorMode: 'وضع اللون',
    colorWheel: 'عجلة الألوان (درجة اللون والتشبع)',
    colorWheelRoleDescription: 'شريط تمرير ألوان ثنائي الأبعاد',
    brightnessSlider: 'السطوع',
    wheelValueText: (hue, saturation, hex) => `درجة اللون ${hue}°، التشبع ${saturation}%، ${hex}`,
    red: 'أحمر',
    redAria: 'قناة الأحمر',
    green: 'أخضر',
    greenAria: 'قناة الأخضر',
    blue: 'أزرق',
    blueAria: 'قناة الأزرق',
  },
}

function resolveColorPickerLabels(language?: string): ColorPickerLabels {
  const raw = language || (typeof document !== 'undefined' ? document.documentElement.lang : '') || 'zh-CN'
  if (raw in COLOR_PICKER_LABELS) return COLOR_PICKER_LABELS[raw]
  const base = raw.split('-')[0]
  if (base === 'zh') return COLOR_PICKER_LABELS['zh-CN']
  return COLOR_PICKER_LABELS[base] ?? COLOR_PICKER_LABELS.en
}

export interface ExcelCircularColorPickerProps {
  initialColor?: string
  language?: string
  autoFocus?: boolean
  onSelectColor?: (color: string) => void
  onConfirm?: (color: string) => void
  onReset?: () => void
  onClose?: () => void
}

export function ExcelCircularColorPicker({
  initialColor = DEFAULT_INITIAL_COLOR,
  language,
  autoFocus = true,
  onSelectColor,
  onConfirm,
  onReset,
  onClose,
}: ExcelCircularColorPickerProps) {
  const labels = useMemo(() => resolveColorPickerLabels(language), [language])
  const initialRgb = useMemo(() => {
    return hexToRgb(initialColor) || { r: 112, g: 146, b: 190 }
  }, [initialColor])

  const initialHsv = useMemo(() => {
    return rgbToHsv(initialRgb.r, initialRgb.g, initialRgb.b)
  }, [initialRgb])

  const [hsv, setHsv] = useState<HSV>(initialHsv)
  const [hexInput, setHexInput] = useState<string>(() => rgbToHex(initialRgb))
  const [rgbState, setRgbState] = useState<RGB>(initialRgb)

  const wheelRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const sliderRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const isDraggingWheel = useRef(false)
  const isDraggingSlider = useRef(false)
  // Pointers attached to window during a drag; removed on pointerup and on
  // unmount so a torn-down component never receives stale pointer updates.
  const wheelDetachRef = useRef<(() => void) | null>(null)
  const sliderDetachRef = useRef<(() => void) | null>(null)

  const redInputId = useId()
  const greenInputId = useId()
  const blueInputId = useId()

  const currentRgb = useMemo(() => hsvToRgb(hsv.h, hsv.s, hsv.v), [hsv])
  const currentHex = useMemo(() => rgbToHex(currentRgb), [currentRgb])

  // Sync internal RGB state and Hex input when HSV changes
  useEffect(() => {
    setRgbState(currentRgb)
    setHexInput(currentHex)
    onSelectColor?.(currentHex)
  }, [currentRgb, currentHex, onSelectColor])

  // Render the circular color wheel canvas
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = getCappedExcelDevicePixelRatio()
    // Round to an integer backing size: a fractional dpr would otherwise make
    // canvas.width / createImageData / loop bounds / pixel index disagree.
    const pixelSize = Math.round(WHEEL_SIZE * dpr)
    canvas.width = pixelSize
    canvas.height = pixelSize

    const imgData = ctx.createImageData(pixelSize, pixelSize)
    const data = imgData.data
    const cx = pixelSize / 2
    const cy = pixelSize / 2
    const rMax = WHEEL_RADIUS * dpr

    for (let y = 0; y < pixelSize; y++) {
      for (let x = 0; x < pixelSize; x++) {
        const dx = x - cx
        const dy = y - cy
        const dist = Math.sqrt(dx * dx + dy * dy)
        const index = (y * pixelSize + x) * 4

        if (dist <= rMax) {
          let angle = Math.atan2(dy, dx) * (180 / Math.PI)
          if (angle < 0) angle += 360
          const sat = dist / rMax
          const rgb = hsvToRgb(angle, sat, 1)

          let alpha = 255
          if (dist > rMax - 1) {
            alpha = Math.max(0, Math.min(255, Math.round((rMax - dist) * 255)))
          }

          data[index] = rgb.r
          data[index + 1] = rgb.g
          data[index + 2] = rgb.b
          data[index + 3] = alpha
        } else {
          data[index + 3] = 0
        }
      }
    }

    ctx.putImageData(imgData, 0, 0)

    return () => {
      canvas.width = 0
      canvas.height = 0
    }
  }, [])

  // Detach any in-flight window pointer listeners on unmount.
  useEffect(() => () => {
    wheelDetachRef.current?.()
    sliderDetachRef.current?.()
    wheelDetachRef.current = null
    sliderDetachRef.current = null
  }, [])

  // Move focus into the color wheel on mount so keyboard users can immediately
  // adjust colors or press Escape without first clicking inside the popup.
  useEffect(() => {
    if (!autoFocus) {
      return
    }
    let rafId: number | null = null
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => {
        rafId = null
        wheelRef.current?.focus({ preventScroll: true })
      })
    } else {
      wheelRef.current?.focus({ preventScroll: true })
    }
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
    }
  }, [autoFocus])

  // Capture-phase Escape fallback so dismissing still works if focus was not
  // moved yet or landed on a non-focusable area such as the preview bar.
  useEffect(() => {
    if (typeof window === 'undefined') {
      return
    }
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event) || event.key !== 'Escape') {
        return
      }
      if (hasOpenModalDialog() || !onCloseRef.current) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      onCloseRef.current()
    }
    window.addEventListener('keydown', handleWindowKeyDown, true)
    return () => {
      window.removeEventListener('keydown', handleWindowKeyDown, true)
    }
  }, [])

  // Handle color selection on the wheel
  const handleWheelCoord = useCallback((clientX: number, clientY: number, cachedRect?: DOMRect | null) => {
    const rect = cachedRect ?? canvasRef.current?.getBoundingClientRect()
    if (!rect) return
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const dx = clientX - cx
    const dy = clientY - cy
    const dist = Math.sqrt(dx * dx + dy * dy)
    const clampedDist = Math.min(dist, WHEEL_RADIUS)

    let angle = Math.atan2(dy, dx) * (180 / Math.PI)
    if (angle < 0) angle += 360
    const sat = clampedDist / WHEEL_RADIUS

    setHsv((prev) => ({
      ...prev,
      h: angle,
      s: sat,
      // If brightness was 0 (pure black), boost to 0.85 when picking a new hue on the wheel
      v: prev.v < 0.1 ? 0.85 : prev.v,
    }))
  }, [])

  // Handle brightness slider interaction
  const handleSliderCoord = useCallback((clientY: number, cachedRect?: DOMRect | null) => {
    const rect = cachedRect ?? sliderRef.current?.getBoundingClientRect()
    if (!rect || rect.height <= 0) return
    const y = clientY - rect.top
    const ratio = Math.max(0, Math.min(1, y / rect.height))
    const v = 1 - ratio

    setHsv((prev) => ({
      ...prev,
      v,
    }))
  }, [])

  // Wheel pointer events
  const onWheelPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    event.preventDefault()
    event.stopPropagation()
    wheelRef.current?.focus({ preventScroll: true })
    wheelDetachRef.current?.()
    wheelDetachRef.current = null
    const rect = canvasRef.current?.getBoundingClientRect()
    if (!rect) return

    isDraggingWheel.current = true
    handleWheelCoord(event.clientX, event.clientY, rect)

    const coalescer = createLatestFrameCoalescer<{ x: number; y: number }>({
      commit: ({ x, y }) => {
        handleWheelCoord(x, y, rect)
      },
    })

    const onPointerMove = (e: PointerEvent) => {
      if (!isDraggingWheel.current) return
      e.preventDefault()
      e.stopPropagation()
      coalescer.schedule({ x: e.clientX, y: e.clientY })
    }

    const onPointerUp = (e: PointerEvent) => {
      if (!isDraggingWheel.current) return
      e.preventDefault()
      e.stopPropagation()
      const detach = wheelDetachRef.current
      wheelDetachRef.current = null
      try {
        coalescer.flush()
      } finally {
        detach?.()
      }
    }

    const onPointerCancel = (e: PointerEvent) => {
      if (!isDraggingWheel.current) return
      e.preventDefault()
      e.stopPropagation()
      wheelDetachRef.current?.()
      wheelDetachRef.current = null
    }

    window.addEventListener('pointermove', onPointerMove, true)
    window.addEventListener('pointerup', onPointerUp, true)
    window.addEventListener('pointercancel', onPointerCancel, true)
    wheelDetachRef.current = () => {
      isDraggingWheel.current = false
      coalescer.cancel()
      window.removeEventListener('pointermove', onPointerMove, true)
      window.removeEventListener('pointerup', onPointerUp, true)
      window.removeEventListener('pointercancel', onPointerCancel, true)
    }
  }

  // Slider pointer events
  const onSliderPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    sliderRef.current?.focus({ preventScroll: true })
    sliderDetachRef.current?.()
    sliderDetachRef.current = null
    const rect = sliderRef.current?.getBoundingClientRect()
    if (!rect || rect.height <= 0) return

    isDraggingSlider.current = true
    handleSliderCoord(event.clientY, rect)

    const coalescer = createLatestFrameCoalescer<number>({
      commit: (clientY) => {
        handleSliderCoord(clientY, rect)
      },
    })

    const onPointerMove = (e: PointerEvent) => {
      if (!isDraggingSlider.current) return
      e.preventDefault()
      e.stopPropagation()
      coalescer.schedule(e.clientY)
    }

    const onPointerUp = (e: PointerEvent) => {
      if (!isDraggingSlider.current) return
      e.preventDefault()
      e.stopPropagation()
      const detach = sliderDetachRef.current
      sliderDetachRef.current = null
      try {
        coalescer.flush()
      } finally {
        detach?.()
      }
    }

    const onPointerCancel = (e: PointerEvent) => {
      if (!isDraggingSlider.current) return
      e.preventDefault()
      e.stopPropagation()
      sliderDetachRef.current?.()
      sliderDetachRef.current = null
    }

    window.addEventListener('pointermove', onPointerMove, true)
    window.addEventListener('pointerup', onPointerUp, true)
    window.addEventListener('pointercancel', onPointerCancel, true)
    sliderDetachRef.current = () => {
      isDraggingSlider.current = false
      coalescer.cancel()
      window.removeEventListener('pointermove', onPointerMove, true)
      window.removeEventListener('pointerup', onPointerUp, true)
      window.removeEventListener('pointercancel', onPointerCancel, true)
    }
  }

  const onWheelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) {
      return
    }
    const hueStep = event.shiftKey ? 15 : 5
    const satStep = event.shiftKey ? 0.15 : 0.05
    let deltaH = 0
    let deltaS = 0
    if (event.key === 'ArrowLeft') {
      deltaH = -hueStep
    } else if (event.key === 'ArrowRight') {
      deltaH = hueStep
    } else if (event.key === 'ArrowUp') {
      deltaS = satStep
    } else if (event.key === 'ArrowDown') {
      deltaS = -satStep
    } else {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    setHsv((prev) => ({
      ...prev,
      h: (((prev.h + deltaH) % 360) + 360) % 360,
      s: Math.max(0, Math.min(1, prev.s + deltaS)),
      v: prev.v < 0.1 ? 0.85 : prev.v,
    }))
  }

  const onSliderKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) {
      return
    }
    const step = event.shiftKey ? 0.1 : 0.05
    let nextV: number | null = null
    if (event.key === 'ArrowUp' || event.key === 'ArrowRight') {
      nextV = Math.min(1, hsv.v + step)
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') {
      nextV = Math.max(0, hsv.v - step)
    } else if (event.key === 'PageUp') {
      nextV = Math.min(1, hsv.v + 0.1)
    } else if (event.key === 'PageDown') {
      nextV = Math.max(0, hsv.v - 0.1)
    } else if (event.key === 'Home') {
      nextV = 0
    } else if (event.key === 'End') {
      nextV = 1
    } else {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    setHsv((prev) => ({
      ...prev,
      v: nextV,
    }))
  }

  // Handle Hex input change
  const handleHexChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value
    setHexInput(val)
    const rgb = hexToRgb(val)
    if (rgb) {
      setRgbState(rgb)
      setHsv(rgbToHsv(rgb.r, rgb.g, rgb.b))
    }
  }

  const handleHexBlur = () => {
    setHexInput(currentHex)
  }

  // Handle Channel input changes (R, G, B)
  const handleChannelChange = (channel: 'r' | 'g' | 'b', rawVal: string) => {
    const num = Number.parseInt(rawVal, 10)
    const clamped = Number.isNaN(num) ? 0 : Math.max(0, Math.min(255, num))
    const nextRgb = {
      ...rgbState,
      [channel]: clamped,
    }
    setRgbState(nextRgb)
    setHsv(rgbToHsv(nextRgb.r, nextRgb.g, nextRgb.b))
  }

  // Calculate wheel handle indicator coordinates
  const wheelHandlePos = useMemo(() => {
    const cx = WHEEL_SIZE / 2
    const cy = WHEEL_SIZE / 2
    const r = hsv.s * WHEEL_RADIUS
    const rad = (hsv.h * Math.PI) / 180
    return {
      x: cx + r * Math.cos(rad),
      y: cy + r * Math.sin(rad),
    }
  }, [hsv.h, hsv.s])

  // Pure hue RGB for the brightness slider top gradient
  const pureRgb = useMemo(() => hsvToRgb(hsv.h, hsv.s, 1), [hsv.h, hsv.s])

  // Slider thumb position (0 at top = 1.0, height at bottom = 0.0)
  const sliderThumbY = useMemo(() => {
    return (1 - hsv.v) * WHEEL_SIZE
  }, [hsv.v])

  const hueRounded = Math.round(((hsv.h % 360) + 360) % 360)
  const satPercent = Math.round(hsv.s * 100)
  const brightnessPercent = Math.round(hsv.v * 100)

  return (
    <div
      className="excel-circular-color-picker"
      data-selected-color={currentHex}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (!isImeComposing(e) && e.key === 'Escape') {
          if (hasOpenModalDialog()) {
            return
          }
          e.preventDefault()
          e.stopPropagation()
          onClose?.()
          return
        }
        e.stopPropagation()
      }}
      role="region"
      aria-label={labels.region}
    >
      {/* Top action bar with Reset and Confirm buttons */}
      <div className="excel-color-header">
        <button
          type="button"
          className="excel-color-reset-btn"
          onClick={() => onReset?.()}
          tabIndex={0}
        >
          {labels.reset}
        </button>
        <button
          type="button"
          className="excel-color-confirm-btn"
          onClick={() => onConfirm?.(currentHex)}
          tabIndex={0}
        >
          {labels.confirm}
        </button>
      </div>

      {/* Main color picker body: Circular Wheel | Preview Bar | Brightness Slider | Values Panel */}
      <div className="excel-color-body">
        {/* 1. Circular Color Wheel */}
        <div
          ref={wheelRef}
          className="excel-color-wheel-wrap"
          tabIndex={0}
          role="slider"
          aria-roledescription={labels.colorWheelRoleDescription}
          aria-label={labels.colorWheel}
          aria-valuemin={0}
          aria-valuemax={360}
          aria-valuenow={hueRounded}
          aria-valuetext={labels.wheelValueText(hueRounded, satPercent, currentHex)}
          onPointerDown={onWheelPointerDown}
          onKeyDown={onWheelKeyDown}
        >
          <div className="excel-color-wheel-disk" />
          <canvas
            ref={canvasRef}
            className="excel-color-wheel-canvas"
            style={{ width: WHEEL_SIZE, height: WHEEL_SIZE }}
          />
          {/* Wheel Selector Ring */}
          <div
            className="excel-color-wheel-handle"
            style={{
              left: `${wheelHandlePos.x}px`,
              top: `${wheelHandlePos.y}px`,
            }}
          />
        </div>

        {/* 2. Color Preview Bar */}
        <div
          className="excel-color-preview-bar"
          style={{
            height: WHEEL_SIZE,
            backgroundColor: currentHex,
          }}
          title={currentHex}
        />

        {/* 3. Brightness Slider */}
        <div
          ref={sliderRef}
          className="excel-color-slider"
          tabIndex={0}
          role="slider"
          aria-orientation="vertical"
          aria-label={labels.brightnessSlider}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={brightnessPercent}
          aria-valuetext={`${brightnessPercent}%`}
          style={{
            height: WHEEL_SIZE,
            background: `linear-gradient(to bottom, rgb(${pureRgb.r}, ${pureRgb.g}, ${pureRgb.b}), #000000)`,
          }}
          onPointerDown={onSliderPointerDown}
          onKeyDown={onSliderKeyDown}
        >
          {/* Slider Thumb */}
          <div
            className="excel-color-slider-thumb"
            style={{
              top: `${sliderThumbY}px`,
            }}
          />
        </div>

        {/* 4. Values & Inputs Panel */}
        <div className="excel-color-values-panel" style={{ height: WHEEL_SIZE }}>
          {/* Hex Input */}
          <div className="excel-color-row">
            <input
              type="text"
              className="excel-color-hex-input"
              value={hexInput}
              onChange={handleHexChange}
              onBlur={handleHexBlur}
              aria-label={labels.hexCode}
              spellCheck={false}
            />
          </div>

          {/* Static Color Mode Label */}
          <div className="excel-color-mode-select" title={labels.colorMode}>
            <span>RGB</span>
          </div>

          {/* Red Channel */}
          <div className="excel-color-channel-row">
            <input
              id={redInputId}
              type="number"
              min={0}
              max={255}
              className="excel-color-channel-input"
              value={rgbState.r}
              onChange={(e) => handleChannelChange('r', e.target.value)}
              aria-label={labels.redAria}
            />
            <label htmlFor={redInputId} className="excel-color-channel-label">{labels.red}</label>
          </div>

          {/* Green Channel */}
          <div className="excel-color-channel-row">
            <input
              id={greenInputId}
              type="number"
              min={0}
              max={255}
              className="excel-color-channel-input"
              value={rgbState.g}
              onChange={(e) => handleChannelChange('g', e.target.value)}
              aria-label={labels.greenAria}
            />
            <label htmlFor={greenInputId} className="excel-color-channel-label">{labels.green}</label>
          </div>

          {/* Blue Channel */}
          <div className="excel-color-channel-row">
            <input
              id={blueInputId}
              type="number"
              min={0}
              max={255}
              className="excel-color-channel-input"
              value={rgbState.b}
              onChange={(e) => handleChannelChange('b', e.target.value)}
              aria-label={labels.blueAria}
            />
            <label htmlFor={blueInputId} className="excel-color-channel-label">{labels.blue}</label>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Mount root registry so roots can be properly cleaned up */
const activeRoots = new WeakMap<HTMLElement, Root>()

function disposeActiveRoot(container: HTMLElement) {
  const root = activeRoots.get(container)
  if (!root) return
  try {
    root.unmount()
  } catch {
    // FortuneSheet can remove the popup children before our decorator re-runs.
  }
  activeRoots.delete(container)
}

function getLegacyColorPickerElements(container: HTMLElement) {
  return {
    nativeInput: container.querySelector<HTMLInputElement>('input[type="color"]'),
    oldCustomColor: container.querySelector<HTMLElement>('.custom-color'),
    oldColorPicker: container.querySelector<HTMLElement>('.fortune-toolbar-color-picker'),
    oldReset: container.querySelector<HTMLElement>('.color-reset'),
    oldConfirm: container.querySelector<HTMLElement>('.button-primary'),
  }
}

function hideLegacyColorPicker(container: HTMLElement) {
  const { oldCustomColor, oldColorPicker, oldReset } = getLegacyColorPickerElements(container)
  if (oldCustomColor) oldCustomColor.style.display = 'none'
  if (oldColorPicker) oldColorPicker.style.display = 'none'
  if (oldReset) oldReset.style.display = 'none'
}

/**
 * Decorate a FortuneSheet custom color popup container with the ExcelCircularColorPicker.
 */
export function mountExcelCircularColorPicker(
  container: HTMLElement,
  options?: {
    initialColor?: string
    language?: string
    onSelectColor?: (color: string) => void
    onConfirm?: (color: string) => void
    onReset?: () => void
    onClose?: () => void
  },
): void {
  if (container.dataset.excelCircularColorPickerMounted === 'true') {
    hideLegacyColorPicker(container)
    if (container.querySelector('.excel-circular-color-picker-mount') && activeRoots.has(container)) {
      return
    }
    disposeActiveRoot(container)
    delete container.dataset.excelCircularColorPickerMounted
  }
  container.dataset.excelCircularColorPickerMounted = 'true'

  // Look for native input[type="color"] to get the initial color
  const { nativeInput } = getLegacyColorPickerElements(container)
  let initialColor = options?.initialColor
  if (!initialColor) {
    const comboContainer = container.closest('.fortune-toobar-combo-container')
    const underlineBar = comboContainer?.parentElement?.querySelector<HTMLElement>(
      ':scope > div[style*="background-color"], :scope > div[style*="backgroundColor"]',
    ) || (comboContainer?.previousElementSibling as HTMLElement | null)
    if (underlineBar && underlineBar.style.backgroundColor) {
      initialColor = underlineBar.style.backgroundColor
    }
  }
  if (!initialColor && nativeInput?.value && nativeInput.value !== '#000000') {
    initialColor = nativeInput.value
  }
  if (!initialColor) {
    initialColor = DEFAULT_INITIAL_COLOR
  }

  // Hide the old FortuneSheet custom-color UI and palette without removing DOM nodes
  hideLegacyColorPicker(container)

  // Create a mount point
  let mountPoint = container.querySelector<HTMLElement>('.excel-circular-color-picker-mount')
  if (!mountPoint) {
    mountPoint = document.createElement('div')
    mountPoint.className = 'excel-circular-color-picker-mount'
    container.appendChild(mountPoint)
  }

  const handleSelect = (color: string) => {
    const { nativeInput } = getLegacyColorPickerElements(container)
    if (nativeInput) {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )?.set
      nativeSetter?.call(nativeInput, color)
      nativeInput.dispatchEvent(new Event('input', { bubbles: true }))
      nativeInput.dispatchEvent(new Event('change', { bubbles: true }))
    }
    options?.onSelectColor?.(color)
  }

  const scheduleWorksheetFocus = (scope: ParentNode | null) => {
    const restore = () => {
      if (hasOpenModalDialog()) return
      const overlay = (scope && (!(scope instanceof Node) || scope.isConnected) ? scope : document)
        .querySelector<HTMLElement>('.fortune-sheet-overlay')
        ?? document.querySelector<HTMLElement>('.fortune-sheet-overlay')
      if (overlay?.isConnected) {
        overlay.focus({ preventScroll: true })
      }
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(restore)
    } else {
      queueMicrotask(restore)
    }
  }

  const resolveScope = (): ParentNode =>
    container.closest<HTMLElement>('[data-testid="excel-editor-shell"], .excel-editor-shell')
    ?? container.closest<HTMLElement>('.fortune-container')?.parentElement
    ?? document

  const handleConfirm = (color: string) => {
    const scope = resolveScope()
    handleSelect(color)
    if (options?.onConfirm) {
      options.onConfirm(color)
    } else {
      const { oldConfirm } = getLegacyColorPickerElements(container)
      oldConfirm?.click()
    }
    scheduleWorksheetFocus(scope)
  }

  const handleReset = () => {
    const scope = resolveScope()
    if (options?.onReset) {
      options.onReset()
    } else {
      const { oldReset } = getLegacyColorPickerElements(container)
      oldReset?.click()
    }
    scheduleWorksheetFocus(scope)
  }

  const handleClose = () => {
    const scope = resolveScope()
    if (options?.onClose) {
      options.onClose()
    } else {
      const combo = container.closest<HTMLElement>('.fortune-toobar-combo-container')
      const arrow = combo?.querySelector<HTMLElement>('.fortune-toolbar-combo-arrow')
      if (arrow) {
        arrow.click()
      } else {
        const closeBtn = container.closest<HTMLElement>('.fortune-dialog, .fortune-modal-container')
          ?.querySelector<HTMLElement>('.fortune-modal-dialog-icon-close, .close-button')
        if (closeBtn) {
          closeBtn.click()
        } else {
          document.body?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
        }
      }
    }
    scheduleWorksheetFocus(scope)
  }

  const root = createRoot(mountPoint)
  activeRoots.set(container, root)

  root.render(
    <ExcelCircularColorPicker
      initialColor={initialColor}
      language={options?.language}
      onSelectColor={handleSelect}
      onConfirm={handleConfirm}
      onReset={handleReset}
      onClose={handleClose}
    />,
  )
}

/**
 * Unmount ExcelCircularColorPicker if the container is removed.
 */
export function unmountExcelCircularColorPicker(container: HTMLElement): void {
  const root = activeRoots.get(container)
  if (root) {
    root.unmount()
    activeRoots.delete(container)
    delete container.dataset.excelCircularColorPickerMounted
  }
}
