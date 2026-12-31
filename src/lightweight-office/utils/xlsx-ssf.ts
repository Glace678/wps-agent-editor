/*
 * Standalone Excel number/date formatter derived from SheetJS SSF v0.11.2 (Apache-2.0)
 * as embedded in @fortune-sheet/core, with zero external runtime dependencies.
 */

export interface SsfFormatOptions {
  date1904?: boolean
  dateNF?: string
  table?: Record<number, string>
}

interface ParsedDateCode {
  D: number
  T: number
  u: number
  y: number
  m: number
  d: number
  H: number
  M: number
  S: number
  q: number
}

interface FormatToken {
  t: string
  v: string
}

const DEC_31_9999 = 2958465
const POW_2_32 = 4294967296

const DAYS: readonly (readonly [string, string])[] = [
  ['Sun', 'Sunday'],
  ['Mon', 'Monday'],
  ['Tue', 'Tuesday'],
  ['Wed', 'Wednesday'],
  ['Thu', 'Thursday'],
  ['Fri', 'Friday'],
  ['Sat', 'Saturday'],
]

const MONTHS: readonly (readonly [string, string, string])[] = [
  ['J', 'Jan', 'January'],
  ['F', 'Feb', 'February'],
  ['M', 'Mar', 'March'],
  ['A', 'Apr', 'April'],
  ['M', 'May', 'May'],
  ['J', 'Jun', 'June'],
  ['J', 'Jul', 'July'],
  ['A', 'Aug', 'August'],
  ['S', 'Sep', 'September'],
  ['O', 'Oct', 'October'],
  ['N', 'Nov', 'November'],
  ['D', 'Dec', 'December'],
]

const TABLE_FMT: Record<number, string> = {
  0: 'General',
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  9: '0%',
  10: '0.00%',
  11: '0.00E+00',
  12: '# ?/?',
  13: '# ??/??',
  14: 'm/d/yy',
  15: 'd-mmm-yy',
  16: 'd-mmm',
  17: 'mmm-yy',
  18: 'h:mm AM/PM',
  19: 'h:mm:ss AM/PM',
  20: 'h:mm',
  21: 'h:mm:ss',
  22: 'm/d/yy h:mm',
  37: '#,##0 ;(#,##0)',
  38: '#,##0 ;[Red](#,##0)',
  39: '#,##0.00;(#,##0.00)',
  40: '#,##0.00;[Red](#,##0.00)',
  45: 'mm:ss',
  46: '[h]:mm:ss',
  47: 'mmss.0',
  48: '##0.0E+0',
  49: '@',
  56: '"上午/下午 "hh"時"mm"分"ss"秒 "',
  65535: 'General',
}

const DEFAULT_MAP: Record<number, number> = {
  5: 37,
  6: 38,
  7: 39,
  8: 40,
  23: 0,
  24: 0,
  25: 0,
  26: 0,
  27: 14,
  28: 14,
  29: 14,
  30: 14,
  31: 14,
  50: 14,
  51: 14,
  52: 14,
  53: 14,
  54: 14,
  55: 14,
  56: 14,
  57: 14,
  58: 14,
  59: 1,
  60: 2,
  61: 3,
  62: 4,
  67: 10,
  68: 11,
  72: 14,
  73: 15,
  74: 16,
  75: 17,
  76: 20,
  77: 21,
  78: 22,
  79: 45,
  80: 46,
  81: 47,
}

const DEFAULT_STR: Record<number, string> = {
  5: '"$"#,##0_);\\("$"#,##0\\)',
  63: '"$"#,##0_);\\("$"#,##0\\)',
  6: '"$"#,##0_);[Red]\\("$"#,##0\\)',
  64: '"$"#,##0_);[Red]\\("$"#,##0\\)',
  7: '"$"#,##0.00_);\\("$"#,##0.00\\)',
  65: '"$"#,##0.00_);\\("$"#,##0.00\\)',
  8: '"$"#,##0.00_);[Red]\\("$"#,##0.00\\)',
  66: '"$"#,##0.00_);[Red]\\("$"#,##0.00\\)',
  41: '_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)',
  42: '_("$"* #,##0_);_("$"* \\(#,##0\\);_("$"* "-"_);_(@_)',
  43: '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)',
  44: '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)',
}

const TRAILING_ZEROES_AND_DECIMAL = /(?:\.0*|(\.\d*[1-9])0+)$/
const MANTISSA_ZEROES_AND_DECIMAL = /(?:\.0*|(\.\d*[1-9])0+)[Ee]/
const EXP_WITH_SINGLE_DIGIT = /(E[+-])(\d)$/
const PCT_RE = /%/g
const FRAC1_RE = /# (\?+)( ?)\/( ?)(\d+)/
const DEC1_RE = /^#*0*\.([0#]+)/
const CLOSE_PAREN_RE = /\).*[0#]/
const PHONE_RE = /\(###\) ###\\?-####/
const ABSTIME_RE = /\[[HhMmSs\u0E0A\u0E19\u0E17]*\]/
const CF_RE = /\[[=<>]/
const CF2_RE = /\[(=|>[=]?|<[>=]?)(-?\d+(?:\.\d*)?)\]/
const WAN_YI_RE = /^(w|W)((0?)|(0\.0+))$/
const ALLOWED_LITERAL_CHARS =
  "Ω¤฿BsBr₵₡₫ƒFtRs.₭kr£₤Lm₥₦₱PQRSkRp৲৳R$S/.〒₮₩¥NT￥zł₴₪៛руб€₹＄,$-+/():!^&'~{}<>=€acfijklopqrtuvwxzP$￥LekdinAf$dhAflRial?￡BirrKzMOPPGKRsGsB/R$ррlevkrKMzBsPNuFBuKPkrRD$NfkCFA?CVEGMDFrCDHTGNAfLFdjKGSFGGHSRielKCFknKshLSLL￡LtRFRONArRfMWKRMMURsMROS/KMDLMTnRC$kr€GELCHFSLLSCRDbSZLSDGSOSSomFCFPTShT$VUVQUGXгрнsomWSTNT$FtDramRpZMWFCFA"

function strrev(x: string): string {
  let out = ''
  for (let i = x.length - 1; i >= 0; --i) {
    out += x.charAt(i)
  }
  return out
}

function fill(c: string, length: number): string {
  let out = ''
  while (out.length < length) {
    out += c
  }
  return out
}

function pad0(v: number | string, width: number): string {
  const t = `${v}`
  if (t.length >= width) {
    return t
  }
  return fill('0', width - t.length) + t
}

function padSpace(v: number | string, width: number): string {
  const t = `${v}`
  if (t.length >= width) {
    return t
  }
  return fill(' ', width - t.length) + t
}

function rpadSpace(v: number | string, width: number): string {
  const t = `${v}`
  if (t.length >= width) {
    return t
  }
  return t + fill(' ', width - t.length)
}

function pad0r1(v: number, width: number): string {
  const t = `${Math.round(v)}`
  if (t.length >= width) {
    return t
  }
  return fill('0', width - t.length) + t
}

function pad0r2(v: number, width: number): string {
  const t = `${v}`
  if (t.length >= width) {
    return t
  }
  return fill('0', width - t.length) + t
}

function pad0r(v: number, width: number): string {
  if (v > POW_2_32 || v < -POW_2_32) {
    return pad0r1(v, width)
  }
  return pad0r2(Math.round(v), width)
}

function isGeneral(s: string, index = 0): boolean {
  return (
    s.length >= 7 + index
    && (s.charCodeAt(index) | 32) === 103
    && (s.charCodeAt(index + 1) | 32) === 101
    && (s.charCodeAt(index + 2) | 32) === 110
    && (s.charCodeAt(index + 3) | 32) === 101
    && (s.charCodeAt(index + 4) | 32) === 114
    && (s.charCodeAt(index + 5) | 32) === 97
    && (s.charCodeAt(index + 6) | 32) === 108
  )
}

function frac(x: number, maxDen: number, mixed: boolean): [number, number, number] {
  const sgn = x < 0 ? -1 : 1
  let B = x * sgn
  let p2 = 0
  let p1 = 1
  let p = 0
  let q2 = 1
  let q1 = 0
  let q = 0
  let a = Math.floor(B)
  while (q1 < maxDen) {
    a = Math.floor(B)
    p = a * p1 + p2
    q = a * q1 + q2
    if (B - a < 0.00000005) {
      break
    }
    B = 1 / (B - a)
    p2 = p1
    p1 = p
    q2 = q1
    q1 = q
  }
  if (q > maxDen) {
    if (q1 > maxDen) {
      q = q2
      p = p2
    } else {
      q = q1
      p = p1
    }
  }
  if (!mixed) {
    return [0, sgn * p, q]
  }
  const whole = Math.floor((sgn * p) / q)
  return [whole, sgn * p - whole * q, q]
}

function convertToSeconds(timeStr: string): number {
  let hours: number
  let minutes: number
  if (timeStr.includes('AM') || timeStr.includes('PM')) {
    const match = timeStr.match(/^(\d{1,2}):(\d{2})\s?(AM|PM)$/i)
    if (!match) {
      return Number.NaN
    }
    hours = Number.parseInt(match[1], 10)
    minutes = Number.parseInt(match[2], 10)
    const period = match[3].toUpperCase()
    if (hours < 1 || hours > 12 || minutes < 0 || minutes >= 60) {
      return Number.NaN
    }
    if (period === 'PM' && hours !== 12) {
      hours += 12
    } else if (period === 'AM' && hours === 12) {
      hours = 0
    }
  } else {
    const parts = timeStr.split(':').map(Number)
    hours = parts[0]
    minutes = parts[1]
    if (
      Number.isNaN(hours)
      || Number.isNaN(minutes)
      || hours < 0
      || hours > 23
      || minutes < 0
      || minutes >= 60
    ) {
      return Number.NaN
    }
  }
  return hours * 3600 + minutes * 60
}

function fixHijri(date: Date, dout: number[]): number {
  dout[0] -= 581
  let dow = date.getDay()
  if (date.getTime() < 60) {
    dow = (dow + 6) % 7
  }
  return dow
}

function parseDateCode(v: unknown, opts?: SsfFormatOptions, b2?: boolean): ParsedDateCode | null {
  const numVal = typeof v === 'number' ? v : Number(v)
  if (numVal > DEC_31_9999 || numVal < 0) {
    return null
  }
  let date = numVal | 0
  let time = Math.floor(86400 * (numVal - date))
  let dow = 0
  let dout: number[] = []
  const out: ParsedDateCode = {
    D: date,
    T: time,
    u: 86400 * (numVal - date) - time,
    y: 0,
    m: 0,
    d: 0,
    H: 0,
    M: 0,
    S: 0,
    q: 0,
  }
  if (Math.abs(out.u) < 1e-6) {
    out.u = 0
  }
  if (opts?.date1904) {
    date += 1462
  }
  if (out.u > 0.9999) {
    out.u = 0
    time += 1
    if (time === 86400) {
      out.T = 0
      time = 0
      date += 1
      out.D += 1
    }
  }
  if (date === 60) {
    dout = b2 ? [1317, 10, 29] : [1900, 2, 29]
    dow = 3
  } else if (date === 0) {
    dout = b2 ? [1317, 8, 29] : [1900, 1, 0]
    dow = 6
  } else {
    if (date > 60) {
      date -= 1
    }
    const d = new Date(1900, 0, 1)
    d.setDate(d.getDate() + date - 1)
    dout = [d.getFullYear(), d.getMonth() + 1, d.getDate()]
    dow = d.getDay()
    if (date < 60) {
      dow = (dow + 6) % 7
    }
    if (b2) {
      dow = fixHijri(d, dout)
    }
  }
  if (typeof v === 'string' && v.includes(':') && Number.isNaN(time)) {
    time = convertToSeconds(v)
  }
  out.y = dout[0]
  out.m = dout[1]
  out.d = dout[2]
  out.S = time % 60
  time = Math.floor(time / 60)
  out.M = time % 60
  time = Math.floor(time / 60)
  out.H = time
  out.q = dow
  return out
}

function datenumLocal(v: Date, date1904?: boolean): number {
  const baseDate = new Date(1899, 11, 31, 0, 0, 0)
  const dnThresh = baseDate.getTime()
  const base1904 = new Date(1900, 2, 1, 0, 0, 0)
  let epoch = v.getTime()
  if (date1904) {
    epoch -= 1461 * 24 * 60 * 60 * 1000
  } else if (v >= base1904) {
    epoch += 24 * 60 * 60 * 1000
  }
  return (
    (epoch - (dnThresh + (v.getTimezoneOffset() - baseDate.getTimezoneOffset()) * 60000))
    / (24 * 60 * 60 * 1000)
  )
}

function stripDecimal(o: string): string {
  if (o.indexOf('.') === -1) {
    return o
  }
  return o.replace(TRAILING_ZEROES_AND_DECIMAL, '$1')
}

function normalizeExp(o: string): string {
  if (o.indexOf('E') === -1) {
    return o
  }
  return o.replace(MANTISSA_ZEROES_AND_DECIMAL, '$1E').replace(EXP_WITH_SINGLE_DIGIT, '$10$2')
}

function smallExp(v: number): string {
  const w = v < 0 ? 12 : 11
  let o = stripDecimal(v.toFixed(12))
  if (o.length <= w) {
    return o
  }
  o = v.toPrecision(10)
  if (o.length <= w) {
    return o
  }
  return Number(v).toExponential(5)
}

function largeExp(v: number): string {
  const o = stripDecimal(v.toFixed(11))
  const limit = v < 0 ? 12 : 11
  if (o.length > limit || o === '0' || o === '-0') {
    return v.toPrecision(6)
  }
  return o
}

function generalFmtNum(v: number): string {
  const exp = Math.floor(Math.log(Math.abs(v)) * Math.LOG10E)
  let o: string
  if (exp >= -4 && exp <= -1) {
    o = v.toPrecision(10 + exp)
  } else if (Math.abs(exp) <= 9) {
    o = smallExp(v)
  } else if (exp === 10) {
    o = v.toFixed(10).slice(0, 12)
  } else {
    o = largeExp(v)
  }
  return stripDecimal(normalizeExp(o.toUpperCase()))
}

function generalFmt(v: unknown, opts?: SsfFormatOptions): string {
  switch (typeof v) {
    case 'string':
      return v
    case 'boolean':
      return v ? 'TRUE' : 'FALSE'
    case 'number':
      return (v | 0) === v ? v.toString(10) : generalFmtNum(v)
    case 'undefined':
      return ''
    case 'object':
      if (v == null) {
        return ''
      }
      if (v instanceof Date) {
        return formatSsfValue(14, datenumLocal(v, opts?.date1904), opts)
      }
      break
  }
  throw new Error(`unsupported value in General format: ${String(v)}`)
}

function writeDate(type: number, fmt: string, val: ParsedDateCode, ss0: number): string {
  let y = val.y
  let out = 0
  let outl = 0
  switch (type) {
    case 98:
      y = val.y + 543
      switch (fmt.length) {
        case 1:
        case 2:
          out = y % 100
          outl = 2
          break
        default:
          out = y % 10000
          outl = 4
          break
      }
      break
    case 121:
      switch (fmt.length) {
        case 1:
        case 2:
          out = y % 100
          outl = 2
          break
        default:
          out = y % 10000
          outl = 4
          break
      }
      break
    case 109:
      switch (fmt.length) {
        case 1:
        case 2:
          out = val.m
          outl = fmt.length
          break
        case 3:
          return MONTHS[val.m - 1][1]
        case 5:
          return MONTHS[val.m - 1][0]
        default:
          return MONTHS[val.m - 1][2]
      }
      break
    case 100:
      switch (fmt.length) {
        case 1:
        case 2:
          out = val.d
          outl = fmt.length
          break
        case 3:
          return DAYS[val.q][0]
        default:
          return DAYS[val.q][1]
      }
      break
    case 104:
      switch (fmt.length) {
        case 1:
        case 2:
          out = 1 + ((val.H + 11) % 12)
          outl = fmt.length
          break
        default:
          throw new Error(`bad hour format: ${fmt}`)
      }
      break
    case 72:
      switch (fmt.length) {
        case 1:
        case 2:
          out = val.H
          outl = fmt.length
          break
        default:
          throw new Error(`bad hour format: ${fmt}`)
      }
      break
    case 77:
      switch (fmt.length) {
        case 1:
        case 2:
          out = val.M
          outl = fmt.length
          break
        default:
          throw new Error(`bad minute format: ${fmt}`)
      }
      break
    case 115: {
      if (fmt !== 's' && fmt !== 'ss' && fmt !== '.0' && fmt !== '.00' && fmt !== '.000') {
        throw new Error(`bad second format: ${fmt}`)
      }
      if (val.u === 0 && (fmt === 's' || fmt === 'ss')) {
        return pad0(val.S, fmt.length)
      }
      let tt: number
      if (ss0 >= 2) {
        tt = ss0 === 3 ? 1000 : 100
      } else {
        tt = ss0 === 1 ? 10 : 1
      }
      let ss = Math.round(tt * (val.S + val.u))
      if (ss >= 60 * tt) {
        ss = 0
      }
      if (fmt === 's') {
        return ss === 0 ? '0' : `${ss / tt}`
      }
      const padded = pad0(ss, 2 + ss0)
      if (fmt === 'ss') {
        return padded.slice(0, 2)
      }
      return `.${padded.slice(2, 2 + fmt.length - 1)}`
    }
    case 90:
      switch (fmt) {
        case '[h]':
        case '[hh]':
          out = val.D * 24 + val.H
          break
        case '[m]':
        case '[mm]':
          out = (val.D * 24 + val.H) * 60 + val.M
          break
        case '[s]':
        case '[ss]':
          out = ((val.D * 24 + val.H) * 60 + val.M) * 60 + Math.round(val.S + val.u)
          break
        default:
          throw new Error(`bad abstime format: ${fmt}`)
      }
      outl = fmt.length === 3 ? 1 : 2
      break
    case 101:
      out = y
      outl = 1
      break
  }
  return outl > 0 ? pad0(out, outl) : ''
}

function commaify(s: string): string {
  const w = 3
  if (s.length <= w) {
    return s
  }
  let j = s.length % w
  let o = s.slice(0, j)
  for (; j !== s.length; j += w) {
    const prefix = o.length > 0 ? ',' : ''
    o += prefix + s.slice(j, j + w)
  }
  return o
}

function hashq(str: string): string {
  let o = ''
  for (let i = 0; i !== str.length; ++i) {
    const cc = str.charCodeAt(i)
    switch (cc) {
      case 35:
        break
      case 63:
        o += ' '
        break
      case 48:
        o += '0'
        break
      default:
        o += String.fromCharCode(cc)
        break
    }
  }
  return o
}

function rnd(val: number, d: number): string {
  const dd = Math.pow(10, d)
  return `${Math.round(val * dd) / dd}`
}

function dec(val: number, d: number): number {
  const fraction = val - Math.floor(val)
  const dd = Math.pow(10, d)
  if (d < `${Math.round(fraction * dd)}`.length) {
    return 0
  }
  return Math.round(fraction * dd)
}

function carry(val: number, d: number): number {
  if (d < `${Math.round((val - Math.floor(val)) * Math.pow(10, d))}`.length) {
    return 1
  }
  return 0
}

function flr(val: number): string {
  if (val < 2147483647 && val > -2147483648) {
    const truncated = val >= 0 ? val | 0 : (val - 1) | 0
    return `${truncated}`
  }
  return `${Math.floor(val)}`
}

function writeNumPct(type: string, fmt: string, val: number): string {
  const sfmt = fmt.replace(PCT_RE, '')
  const mul = fmt.length - sfmt.length
  return writeNum(type, sfmt, val * Math.pow(10, 2 * mul)) + fill('%', mul)
}

function writeNumCm(type: string, fmt: string, val: number): string {
  let idx = fmt.length - 1
  while (fmt.charCodeAt(idx - 1) === 44) {
    idx -= 1
  }
  return writeNum(type, fmt.slice(0, idx), val / Math.pow(10, 3 * (fmt.length - idx)))
}

function writeNumExp(fmt: string, val: number, isIntPath: boolean): string {
  let o: string
  const idx = fmt.indexOf('E') - fmt.indexOf('.') - 1
  if (fmt.match(/^#+0.0E\+0$/)) {
    if (val === 0) {
      return '0.0E+0'
    }
    if (val < 0) {
      return `-${writeNumExp(fmt, -val, isIntPath)}`
    }
    let period = fmt.indexOf('.')
    if (period === -1) {
      period = fmt.indexOf('E')
    }
    let ee = Math.floor(Math.log(val) * Math.LOG10E) % period
    if (ee < 0) {
      ee += period
    }
    o = (val / Math.pow(10, ee)).toPrecision(idx + 1 + ((period + ee) % period))
    const lacksExp = isIntPath ? !o.match(/[Ee]/) : o.indexOf('e') === -1
    if (lacksExp) {
      const fakee = Math.floor(Math.log(val) * Math.LOG10E)
      if (o.indexOf('.') === -1) {
        o = `${o.charAt(0)}.${o.slice(1)}E+${fakee - o.length + ee}`
      } else {
        o += `E+${fakee - ee}`
      }
      if (!isIntPath) {
        while (o.slice(0, 2) === '0.') {
          o = o.charAt(0) + o.slice(2, 2 + period) + '.' + o.slice(2 + period)
          o = o.replace(/^0+([1-9])/, '$1').replace(/^0+\./, '0.')
        }
      }
      o = o.replace(/\+-/, '-')
    }
    o = o.replace(/^([+-]?)(\d*)\.(\d*)[Ee]/, (_full, s1: string, s2: string, s3: string) => {
      return `${s1}${s2}${s3.slice(0, (period + ee) % period)}.${s3.slice(ee)}E`
    })
  } else {
    o = Number(val).toExponential(idx)
  }
  if (fmt.match(/E\+00$/) && o.match(/e[+-]\d$/)) {
    o = `${o.slice(0, o.length - 1)}0${o.charAt(o.length - 1)}`
  }
  if (fmt.match(/E-/) && o.match(/e\+/)) {
    o = o.replace(/e\+/, 'e')
  }
  return o.replace('e', 'E')
}

function writeNumF1(r: RegExpMatchArray, aval: number, sign: string): string {
  const den = Number.parseInt(r[4], 10)
  const rr = Math.round(aval * den)
  const base = Math.floor(rr / den)
  const myn = rr - base * den
  const basePart = base === 0 ? '' : `${base}`
  const fracPart = myn === 0
    ? fill(' ', r[1].length + 1 + r[4].length)
    : `${padSpace(myn, r[1].length)}${r[2]}/${r[3]}${pad0(den, r[4].length)}`
  return `${sign}${basePart} ${fracPart}`
}

function writeNumF2(r: RegExpMatchArray, aval: number, sign: string): string {
  const valPart = aval === 0 ? '' : `${aval}`
  return `${sign}${valPart}${fill(' ', r[1].length + 2 + r[4].length)}`
}

function formatMixedFraction(
  sign: string,
  ff: [number, number, number],
  ri: number,
  leftSpace: string,
  rightSpace: string,
): string {
  let wholePart: string
  if (ff[0]) {
    wholePart = `${ff[0]}`
  } else {
    wholePart = ff[1] ? '' : '0'
  }
  const tailPart = ff[1]
    ? `${padSpace(ff[1], ri)}${leftSpace}/${rightSpace}${rpadSpace(ff[2], ri)}`
    : fill(' ', 2 * ri + 1 + leftSpace.length + rightSpace.length)
  return `${sign}${wholePart} ${tailPart}`
}

function writeNumFlt(type: string, rawFmt: string, val: number): string {
  let fmt = rawFmt
  if (type.charCodeAt(0) === 40 && !fmt.match(CLOSE_PAREN_RE)) {
    const ffmt = fmt.replace(/\( */, '').replace(/ \)/, '').replace(/\)/, '')
    if (val >= 0) {
      return writeNumFlt('n', ffmt, val)
    }
    return `(${writeNumFlt('n', ffmt, -val)})`
  }
  if (fmt.charCodeAt(fmt.length - 1) === 44) {
    return writeNumCm(type, fmt, val)
  }
  if (fmt.indexOf('%') !== -1) {
    return writeNumPct(type, fmt, val)
  }
  if (fmt.indexOf('E') !== -1) {
    return writeNumExp(fmt, val, false)
  }
  if (fmt.charCodeAt(0) === 36) {
    const nextOffset = fmt.charAt(1) === ' ' ? 2 : 1
    return `$${writeNumFlt(type, fmt.slice(nextOffset), val)}`
  }
  const aval = Math.abs(val)
  const sign = val < 0 ? '-' : ''
  if (fmt.match(/^00+$/)) {
    return sign + pad0r(aval, fmt.length)
  }
  if (fmt.match(/^[#?]+$/)) {
    let o = pad0r(val, 0)
    if (o === '0') {
      o = ''
    }
    if (o.length > fmt.length) {
      return o
    }
    return hashq(fmt.slice(0, fmt.length - o.length)) + o
  }
  let r = fmt.match(FRAC1_RE)
  if (r) {
    return writeNumF1(r, aval, sign)
  }
  if (fmt.match(/^#+0+$/)) {
    return sign + pad0r(aval, fmt.length - fmt.indexOf('0'))
  }
  r = fmt.match(DEC1_RE)
  if (r) {
    const decimalsFmt = r[1]
    const hashed = hashq(decimalsFmt)
    const o = rnd(val, decimalsFmt.length)
      .replace(/^([^.]+)$/, `$1.${hashed}`)
      .replace(/\.$/, `.${hashed}`)
      .replace(/\.(\d*)$/, (_full, digits: string) => {
        return `.${digits}${fill('0', hashed.length - digits.length)}`
      })
    if (fmt.indexOf('0.') !== -1) {
      return o
    }
    return o.replace(/^0\./, '.')
  }
  fmt = fmt.replace(/^#+([0.])/, '$1')
  r = fmt.match(/^(0*)\.(#*)$/)
  if (r) {
    const zeroPrefix = r[1].length ? '0.' : '.'
    return (
      sign
      + rnd(aval, r[2].length)
        .replace(/\.(\d*[1-9])0*$/, '.$1')
        .replace(/^(-?\d*)$/, '$1.')
        .replace(/^0\./, zeroPrefix)
    )
  }
  r = fmt.match(/^#{1,3},##0(\.?)$/)
  if (r) {
    return sign + commaify(pad0r(aval, 0))
  }
  r = fmt.match(/^#,##0\.([#0]*0)$/)
  if (r) {
    if (val < 0) {
      return `-${writeNumFlt(type, fmt, -val)}`
    }
    return (
      `${commaify(`${Math.floor(val) + carry(val, r[1].length)}`)}.${pad0(dec(val, r[1].length), r[1].length)}`
    )
  }
  if (fmt.match(/^#,#*,#0/)) {
    return writeNumFlt(type, fmt.replace(/^#,#*,/, ''), val)
  }
  if (fmt.match(/^([0#]+)(\\?-([0#]+))+$/)) {
    const o = strrev(writeNumFlt(type, fmt.replace(/[\\-]/g, ''), val))
    let ri = 0
    return strrev(
      strrev(fmt.replace(/\\/g, '')).replace(/[0#]/g, (x) => {
        if (ri < o.length) {
          const ch = o.charAt(ri)
          ri += 1
          return ch
        }
        return x === '0' ? '0' : ''
      }),
    )
  }
  if (fmt.match(PHONE_RE)) {
    const o = writeNumFlt(type, '##########', val)
    return `(${o.slice(0, 3)}) ${o.slice(3, 6)}-${o.slice(6)}`
  }
  r = fmt.match(/^([#0?]+)( ?)\/( ?)([#0?]+)/)
  if (r) {
    const ri = Math.min(r[4].length, 7)
    const ff = frac(aval, Math.pow(10, ri) - 1, false)
    let o = `${sign}`
    let oa = writeNum('n', r[1], ff[1])
    if (oa.charAt(oa.length - 1) === ' ') {
      oa = `${oa.slice(0, oa.length - 1)}0`
    }
    o += `${oa}${r[2]}/${r[3]}`
    oa = rpadSpace(ff[2], ri)
    if (oa.length < r[4].length) {
      oa = hashq(r[4].slice(r[4].length - oa.length)) + oa
    }
    return o + oa
  }
  r = fmt.match(/^# ([#0?]+)( ?)\/( ?)([#0?]+)/)
  if (r) {
    const ri = Math.min(Math.max(r[1].length, r[4].length), 7)
    const ff = frac(aval, Math.pow(10, ri) - 1, true)
    return formatMixedFraction(sign, ff, ri, r[2], r[3])
  }
  if (fmt.match(/^[#0?]+$/)) {
    const o = pad0r(val, 0)
    if (fmt.length <= o.length) {
      return o
    }
    return hashq(fmt.slice(0, fmt.length - o.length)) + o
  }
  r = fmt.match(/^([#0?]+)\.([#0]+)$/)
  if (r) {
    const o = `${val.toFixed(Math.min(r[2].length, 10)).replace(/([^0])0+$/, '$1')}`
    const ri = o.indexOf('.')
    const lres = fmt.indexOf('.') - ri
    const rres = fmt.length - o.length - lres
    return hashq(fmt.slice(0, lres) + o + fmt.slice(fmt.length - rres))
  }
  r = fmt.match(/^00,000\.([#0]*0)$/)
  if (r) {
    const ri = dec(val, r[1].length)
    if (val < 0) {
      return `-${writeNumFlt(type, fmt, -val)}`
    }
    const intPart = commaify(flr(val))
      .replace(/^\d,\d{3}$/, '0$&')
      .replace(/^\d*$/, (digits) => {
        const prefix = digits.length < 3 ? pad0(0, 3 - digits.length) : ''
        return `00,${prefix}${digits}`
      })
    return `${intPart}.${pad0(ri, r[1].length)}`
  }
  switch (fmt) {
    case '###,##0.00':
      return writeNumFlt(type, '#,##0.00', val)
    case '###,###':
    case '##,###':
    case '#,###': {
      const x = commaify(pad0r(aval, 0))
      return x !== '0' ? sign + x : ''
    }
    case '###,###.00':
      return writeNumFlt(type, '###,##0.00', val).replace(/^0\./, '.')
    case '#,###.00':
      return writeNumFlt(type, '#,##0.00', val).replace(/^0\./, '.')
  }
  throw new Error(`unsupported format |${fmt}|`)
}

function writeNumInt(type: string, rawFmt: string, val: number): string {
  let fmt = rawFmt
  if (type.charCodeAt(0) === 40 && !fmt.match(CLOSE_PAREN_RE)) {
    const ffmt = fmt.replace(/\( */, '').replace(/ \)/, '').replace(/\)/, '')
    if (val >= 0) {
      return writeNumInt('n', ffmt, val)
    }
    return `(${writeNumInt('n', ffmt, -val)})`
  }
  if (fmt.charCodeAt(fmt.length - 1) === 44) {
    return writeNumCm(type, fmt, val)
  }
  if (fmt.indexOf('%') !== -1) {
    return writeNumPct(type, fmt, val)
  }
  if (fmt.indexOf('E') !== -1) {
    return writeNumExp(fmt, val, true)
  }
  if (fmt.charCodeAt(0) === 36) {
    const nextOffset = fmt.charAt(1) === ' ' ? 2 : 1
    return `$${writeNumInt(type, fmt.slice(nextOffset), val)}`
  }
  const aval = Math.abs(val)
  const sign = val < 0 ? '-' : ''
  if (fmt.match(/^00+$/)) {
    return sign + pad0(aval, fmt.length)
  }
  if (fmt.match(/^[#?]+$/)) {
    const o = val === 0 ? '' : `${val}`
    if (o.length > fmt.length) {
      return o
    }
    return hashq(fmt.slice(0, fmt.length - o.length)) + o
  }
  let r = fmt.match(FRAC1_RE)
  if (r) {
    return writeNumF2(r, aval, sign)
  }
  if (fmt.match(/^#+0+$/)) {
    return sign + pad0(aval, fmt.length - fmt.indexOf('0'))
  }
  r = fmt.match(DEC1_RE)
  if (r) {
    const hashed = hashq(r[1])
    let o = `${val}`
      .replace(/^([^.]+)$/, `$1.${hashed}`)
      .replace(/\.$/, `.${hashed}`)
    o = o.replace(/\.(\d*)$/, (_full, digits: string) => {
      return `.${digits}${fill('0', hashed.length - digits.length)}`
    })
    if (fmt.indexOf('0.') !== -1) {
      return o
    }
    return o.replace(/^0\./, '.')
  }
  fmt = fmt.replace(/^#+([0.])/, '$1')
  r = fmt.match(/^(0*)\.(#*)$/)
  if (r) {
    const zeroPrefix = r[1].length ? '0.' : '.'
    return (
      sign
      + `${aval}`
        .replace(/\.(\d*[1-9])0*$/, '.$1')
        .replace(/^(-?\d*)$/, '$1.')
        .replace(/^0\./, zeroPrefix)
    )
  }
  if (fmt.match(/^#{1,3},##0(\.?)$/)) {
    return sign + commaify(`${aval}`)
  }
  r = fmt.match(/^#,##0\.([#0]*0)$/)
  if (r) {
    if (val < 0) {
      return `-${writeNumInt(type, fmt, -val)}`
    }
    return `${commaify(`${val}`)}.${fill('0', r[1].length)}`
  }
  if (fmt.match(/^#,#*,#0/)) {
    return writeNumInt(type, fmt.replace(/^#,#*,/, ''), val)
  }
  if (fmt.match(/^([0#]+)(\\?-([0#]+))+$/)) {
    const o = strrev(writeNumInt(type, fmt.replace(/[\\-]/g, ''), val))
    let ri = 0
    return strrev(
      strrev(fmt.replace(/\\/g, '')).replace(/[0#]/g, (x) => {
        if (ri < o.length) {
          const ch = o.charAt(ri)
          ri += 1
          return ch
        }
        return x === '0' ? '0' : ''
      }),
    )
  }
  if (fmt.match(PHONE_RE)) {
    const o = writeNumInt(type, '##########', val)
    return `(${o.slice(0, 3)}) ${o.slice(3, 6)}-${o.slice(6)}`
  }
  r = fmt.match(/^([#0?]+)( ?)\/( ?)([#0?]+)/)
  if (r) {
    const ri = Math.min(r[4].length, 7)
    const ff = frac(aval, Math.pow(10, ri) - 1, false)
    let o = `${sign}`
    let oa = writeNum('n', r[1], ff[1])
    if (oa.charAt(oa.length - 1) === ' ') {
      oa = `${oa.slice(0, oa.length - 1)}0`
    }
    o += `${oa}${r[2]}/${r[3]}`
    oa = rpadSpace(ff[2], ri)
    if (oa.length < r[4].length) {
      oa = hashq(r[4].slice(r[4].length - oa.length)) + oa
    }
    return o + oa
  }
  r = fmt.match(/^# ([#0?]+)( ?)\/( ?)([#0?]+)/)
  if (r) {
    const ri = Math.min(Math.max(r[1].length, r[4].length), 7)
    const ff = frac(aval, Math.pow(10, ri) - 1, true)
    return formatMixedFraction(sign, ff, ri, r[2], r[3])
  }
  if (fmt.match(/^[#0?]+$/)) {
    const o = `${val}`
    if (fmt.length <= o.length) {
      return o
    }
    return hashq(fmt.slice(0, fmt.length - o.length)) + o
  }
  r = fmt.match(/^([#0]+)\.([#0]+)$/)
  if (r) {
    const o = `${val.toFixed(Math.min(r[2].length, 10)).replace(/([^0])0+$/, '$1')}`
    const ri = o.indexOf('.')
    const lres = fmt.indexOf('.') - ri
    const rres = fmt.length - o.length - lres
    return hashq(fmt.slice(0, lres) + o + fmt.slice(fmt.length - rres))
  }
  r = fmt.match(/^00,000\.([#0]*0)$/)
  if (r) {
    if (val < 0) {
      return `-${writeNumInt(type, fmt, -val)}`
    }
    const intPart = commaify(`${val}`)
      .replace(/^\d,\d{3}$/, '0$&')
      .replace(/^\d*$/, (digits) => {
        const prefix = digits.length < 3 ? pad0(0, 3 - digits.length) : ''
        return `00,${prefix}${digits}`
      })
    return `${intPart}.${pad0(0, r[1].length)}`
  }
  switch (fmt) {
    case '###,###':
    case '##,###':
    case '#,###': {
      const x = commaify(`${aval}`)
      return x !== '0' ? sign + x : ''
    }
    default:
      if (fmt.match(/\.[0#?]*$/)) {
        const dotIdx = fmt.lastIndexOf('.')
        return writeNumInt(type, fmt.slice(0, dotIdx), val) + hashq(fmt.slice(dotIdx))
      }
      break
  }
  throw new Error(`unsupported format |${fmt}|`)
}

function writeNum(type: string, fmt: string, val: number): string {
  if ((val | 0) === val) {
    return writeNumInt(type, fmt, val)
  }
  return writeNumFlt(type, fmt, val)
}

function splitFmt(fmt: string): string[] {
  const out: string[] = []
  let inStr = false
  let j = 0
  for (let i = 0; i < fmt.length; ++i) {
    switch (fmt.charCodeAt(i)) {
      case 34:
        inStr = !inStr
        break
      case 95:
      case 42:
      case 92:
        ++i
        break
      case 59:
        out.push(fmt.slice(j, i))
        j = i + 1
        break
    }
  }
  out.push(fmt.slice(j))
  if (inStr) {
    throw new Error(`Format |${fmt}| unterminated string `)
  }
  return out
}

function fmtIsDate(fmt: string): boolean {
  let i = 0
  let c = ''
  while (i < fmt.length) {
    c = fmt.charAt(i)
    switch (c) {
      case 'G':
        if (isGeneral(fmt, i)) {
          i += 6
        }
        i += 1
        break
      case '"':
        while (fmt.charCodeAt(++i) !== 34 && i < fmt.length) {
          // skip literal string
        }
        ++i
        break
      case '\\':
      case '_':
        i += 2
        break
      case '@':
      case '(':
      case ')':
      case ' ':
        ++i
        break
      case 'B':
      case 'b':
        if (fmt.charAt(i + 1) === '1' || fmt.charAt(i + 1) === '2') {
          return true
        }
        return true
      case 'M':
      case 'D':
      case 'Y':
      case 'H':
      case 'S':
      case 'E':
      case 'm':
      case 'd':
      case 'y':
      case 'h':
      case 's':
      case 'e':
      case 'g':
        return true
      case 'A':
      case 'a':
      case '上':
        if (fmt.slice(i, i + 3).toUpperCase() === 'A/P') {
          return true
        }
        if (fmt.slice(i, i + 5).toUpperCase() === 'AM/PM') {
          return true
        }
        if (fmt.slice(i, i + 5).toUpperCase() === '上午/下午') {
          return true
        }
        ++i
        break
      case '[': {
        let block = c
        while (fmt.charAt(i++) !== ']' && i < fmt.length) {
          block += fmt.charAt(i)
        }
        if (block.match(ABSTIME_RE)) {
          return true
        }
        break
      }
      case '.':
      case '0':
      case '#':
        while (i < fmt.length) {
          const nextCh = fmt.charAt(++i)
          const isNumChar = '0#?.,E+-%'.indexOf(nextCh) > -1
          const isEscapedDash =
            nextCh === '\\' && fmt.charAt(i + 1) === '-' && '0#'.indexOf(fmt.charAt(i + 2)) > -1
          if (!isNumChar && !isEscapedDash) {
            break
          }
        }
        break
      case '?':
        while (fmt.charAt(++i) === c) {
          // skip consecutive '?'
        }
        break
      case '*':
        ++i
        if (fmt.charAt(i) === ' ' || fmt.charAt(i) === '*') {
          ++i
        }
        break
      case '1':
      case '2':
      case '3':
      case '4':
      case '5':
      case '6':
      case '7':
      case '8':
      case '9':
        while (i < fmt.length && '0123456789'.indexOf(fmt.charAt(++i)) > -1) {
          // skip digits
        }
        break
      default:
        ++i
        break
    }
  }
  return false
}

function evalFmt(fmt: string, v: unknown, opts: SsfFormatOptions, flen: number): string {
  const out: FormatToken[] = []
  let o = ''
  let i = 0
  let c = ''
  let lst = 't'
  let dt: ParsedDateCode | null = null
  let hr = 'H'

  while (i < fmt.length) {
    c = fmt.charAt(i)
    switch (c) {
      case 'G':
        if (!isGeneral(fmt, i)) {
          throw new Error(`unrecognized character ${c} in ${fmt}`)
        }
        out.push({ t: 'G', v: 'General' })
        i += 7
        break
      case '"': {
        o = ''
        let cc = fmt.charCodeAt(++i)
        while (cc !== 34 && i < fmt.length) {
          o += String.fromCharCode(cc)
          cc = fmt.charCodeAt(++i)
        }
        out.push({ t: 't', v: o })
        ++i
        break
      }
      case '\\': {
        const w = fmt.charAt(++i)
        const t = w === '(' || w === ')' ? w : 't'
        out.push({ t, v: w })
        ++i
        break
      }
      case '_':
        out.push({ t: 't', v: ' ' })
        i += 2
        break
      case '@':
        out.push({ t: 'T', v: String(v) })
        ++i
        break
      case 'B':
      case 'b':
        if (fmt.charAt(i + 1) === '1' || fmt.charAt(i + 1) === '2') {
          if (dt === null) {
            dt = parseDateCode(v, opts, fmt.charAt(i + 1) === '2')
            if (dt === null) {
              return ''
            }
          }
          out.push({ t: 'X', v: fmt.slice(i, i + 2) })
          lst = c
          i += 2
          break
        }
        c = c.toLowerCase()
        if (typeof v === 'number' && v < 0) {
          return ''
        }
        if (dt === null) {
          dt = parseDateCode(v, opts)
          if (dt === null) {
            return '#####'
          }
        }
        o = c
        while (++i < fmt.length && fmt.charAt(i).toLowerCase() === c) {
          o += c
        }
        out.push({ t: c, v: o })
        lst = c
        break
      case 'M':
      case 'D':
      case 'Y':
      case 'H':
      case 'S':
      case 'E':
      case 'm':
      case 'd':
      case 'y':
      case 'h':
      case 's':
      case 'e':
      case 'g': {
        let lower = c.toLowerCase()
        if (typeof v === 'number' && v < 0) {
          return ''
        }
        if (dt === null) {
          dt = parseDateCode(v, opts)
          if (dt === null) {
            return '#####'
          }
        }
        o = lower
        while (++i < fmt.length && fmt.charAt(i).toLowerCase() === lower) {
          o += lower
        }
        if (lower === 'm' && lst.toLowerCase() === 'h') {
          lower = 'M'
        }
        if (lower === 'h') {
          lower = hr
        }
        out.push({ t: lower, v: o })
        lst = lower
        break
      }
      case 'A':
      case 'a':
      case '上': {
        const q: FormatToken = { t: c, v: c }
        if (dt === null) {
          dt = parseDateCode(v, opts)
        }
        if (fmt.slice(i, i + 3).toUpperCase() === 'A/P') {
          if (dt !== null) {
            q.v = dt.H >= 12 ? 'P' : 'A'
          }
          q.t = 'T'
          hr = 'h'
          i += 3
        } else if (fmt.slice(i, i + 5).toUpperCase() === 'AM/PM') {
          if (dt !== null) {
            q.v = dt.H >= 12 ? 'PM' : 'AM'
          }
          q.t = 'T'
          i += 5
          hr = 'h'
        } else if (fmt.slice(i, i + 5).toUpperCase() === '上午/下午') {
          if (dt !== null) {
            q.v = dt.H >= 12 ? '下午' : '上午'
          }
          q.t = 'T'
          i += 5
          hr = 'h'
        } else {
          q.t = 't'
          ++i
        }
        if (dt === null && q.t === 'T') {
          return ''
        }
        out.push(q)
        lst = c
        break
      }
      case '[': {
        o = c
        while (fmt.charAt(i++) !== ']' && i < fmt.length) {
          o += fmt.charAt(i)
        }
        if (o.slice(-1) !== ']') {
          throw new Error(`unterminated "[" block: |${o}|`)
        }
        if (o.match(ABSTIME_RE)) {
          if (dt === null) {
            dt = parseDateCode(v, opts)
            if (dt === null) {
              return ''
            }
          }
          out.push({ t: 'Z', v: o.toLowerCase() })
          lst = o.charAt(1)
        } else if (o.indexOf('$') > -1) {
          const currencyMatch = o.match(/\$([^-[\]]*)/)
          const symbol = currencyMatch?.[1] || '$'
          if (!fmtIsDate(fmt)) {
            out.push({ t: 't', v: symbol })
          }
        }
        break
      }
      case '.':
        if (dt !== null) {
          o = c
          while (++i < fmt.length && fmt.charAt(i) === '0') {
            o += '0'
          }
          out.push({ t: 's', v: o })
          break
        }
        o = c
        while (++i < fmt.length && '0#?.,E+-%'.indexOf(fmt.charAt(i)) > -1) {
          o += fmt.charAt(i)
        }
        out.push({ t: 'n', v: o })
        break
      case '0':
      case '#':
        o = c
        while (++i < fmt.length && '0#?.,E+-%'.indexOf(fmt.charAt(i)) > -1) {
          o += fmt.charAt(i)
        }
        out.push({ t: 'n', v: o })
        break
      case '?':
        o = c
        while (fmt.charAt(++i) === c) {
          o += c
        }
        out.push({ t: c, v: o })
        lst = c
        break
      case '*':
        ++i
        if (fmt.charAt(i) === ' ' || fmt.charAt(i) === '*') {
          ++i
        }
        break
      case '(':
      case ')':
        out.push({ t: flen === 1 ? 't' : c, v: c })
        ++i
        break
      case '1':
      case '2':
      case '3':
      case '4':
      case '5':
      case '6':
      case '7':
      case '8':
      case '9':
        o = c
        while (i < fmt.length && '0123456789'.indexOf(fmt.charAt(++i)) > -1) {
          o += fmt.charAt(i)
        }
        out.push({ t: 'D', v: o })
        break
      case ' ':
        out.push({ t: c, v: c })
        ++i
        break
      case '$':
        out.push({ t: 't', v: '$' })
        ++i
        break
      default:
        if (ALLOWED_LITERAL_CHARS.indexOf(c) === -1) {
          throw new Error(`unrecognized character ${c} in ${fmt}`)
        }
        out.push({ t: 't', v: c })
        ++i
        break
    }
  }

  let bt = 0
  let ss0 = 0
  for (i = out.length - 1, lst = 't'; i >= 0; --i) {
    switch (out[i].t) {
      case 'h':
      case 'H':
        out[i].t = hr
        lst = 'h'
        if (bt < 1) {
          bt = 1
        }
        break
      case 's': {
        const ssm = out[i].v.match(/\.0+$/)
        if (ssm) {
          ss0 = Math.max(ss0, ssm[0].length - 1)
        }
        if (bt < 3) {
          bt = 3
        }
        lst = out[i].t
        break
      }
      case 'd':
      case 'y':
      case 'M':
      case 'e':
        lst = out[i].t
        break
      case 'm':
        if (lst === 's') {
          out[i].t = 'M'
          if (bt < 2) {
            bt = 2
          }
        }
        break
      case 'X':
        break
      case 'Z':
        if (bt < 1 && out[i].v.match(/[Hh]/)) {
          bt = 1
        }
        if (bt < 2 && out[i].v.match(/[Mm]/)) {
          bt = 2
        }
        if (bt < 3 && out[i].v.match(/[Ss]/)) {
          bt = 3
        }
        break
    }
  }

  if (dt !== null) {
    if (bt === 1) {
      if (dt.u >= 0.5) {
        dt.u = 0
        dt.S += 1
      }
      if (dt.S >= 60) {
        dt.S = 0
        dt.M += 1
      }
      if (dt.M >= 60) {
        dt.M = 0
        dt.H += 1
      }
    } else if (bt === 2) {
      if (dt.u >= 0.5) {
        dt.u = 0
        dt.S += 1
      }
      if (dt.S >= 60) {
        dt.S = 0
        dt.M += 1
      }
    }
  }

  let nstr = ''
  for (i = 0; i < out.length; ++i) {
    switch (out[i].t) {
      case 't':
      case 'T':
      case ' ':
      case 'D':
        break
      case 'X':
        out[i].v = ''
        out[i].t = ';'
        break
      case 'd':
      case 'm':
      case 'y':
      case 'h':
      case 'H':
      case 'M':
      case 's':
      case 'e':
      case 'b':
      case 'Z':
        if (dt !== null) {
          out[i].v = writeDate(out[i].t.charCodeAt(0), out[i].v, dt, ss0)
        }
        out[i].t = 't'
        break
      case 'n':
      case '?': {
        let jj = i + 1
        while (jj < out.length) {
          const nextTok = out[jj]
          const nextT = nextTok.t
          const afterNext = jj + 1 < out.length ? out[jj + 1] : null
          const isFractionCont =
            nextT === '?'
            || nextT === 'D'
            || ((nextT === ' ' || nextT === 't')
              && afterNext !== null
              && (afterNext.t === '?' || (afterNext.t === 't' && afterNext.v === '/')))
            || (out[i].t === '(' && (nextT === ' ' || nextT === 'n' || nextT === ')'))
            || (nextT === 't'
              && (nextTok.v === '/'
                || (nextTok.v === ' ' && afterNext !== null && afterNext.t === '?')))
          if (!isFractionCont) {
            break
          }
          out[i].v += nextTok.v
          out[jj] = { v: '', t: ';' }
          jj += 1
        }
        nstr += out[i].v
        i = jj - 1
        break
      }
      case 'G':
        out[i].t = 't'
        out[i].v = generalFmt(v, opts)
        break
    }
  }

  const numericV = typeof v === 'number' ? v : Number(v)
  if (nstr.length > 0) {
    let myv: number
    let ostr: string
    if (nstr.charCodeAt(0) === 40) {
      myv = numericV
      ostr = writeNum('n', nstr, myv)
    } else {
      myv = numericV < 0 && flen > 1 ? -numericV : numericV
      ostr = writeNum('n', nstr, myv)
      if (myv < 0 && out[0] && out[0].t === 't') {
        ostr = ostr.slice(1)
        out[0].v = `-${out[0].v}`
      }
    }
    let jj = ostr.length - 1
    let decpt = out.length
    for (i = 0; i < out.length; ++i) {
      if (out[i].t !== 't' && out[i].v.indexOf('.') > -1) {
        decpt = i
        break
      }
    }
    let lasti = out.length
    if (decpt === out.length && ostr.indexOf('E') === -1) {
      for (i = out.length - 1; i >= 0; --i) {
        if ('n?'.indexOf(out[i].t) === -1) {
          continue
        }
        if (jj >= out[i].v.length - 1) {
          jj -= out[i].v.length
          out[i].v = ostr.slice(jj + 1, jj + 1 + out[i].v.length)
        } else if (jj < 0) {
          out[i].v = ''
        } else {
          out[i].v = ostr.slice(0, jj + 1)
          jj = -1
        }
        out[i].t = 't'
        lasti = i
      }
      if (jj >= 0 && lasti < out.length) {
        out[lasti].v = ostr.slice(0, jj + 1) + out[lasti].v
      }
    } else if (decpt !== out.length && ostr.indexOf('E') === -1) {
      jj = ostr.indexOf('.') - 1
      for (i = decpt; i >= 0; --i) {
        if ('n?'.indexOf(out[i].t) === -1) {
          continue
        }
        let j = out[i].v.indexOf('.') > -1 && i === decpt
          ? out[i].v.indexOf('.') - 1
          : out[i].v.length - 1
        let vv = out[i].v.slice(j + 1)
        for (; j >= 0; --j) {
          if (jj >= 0 && (out[i].v.charAt(j) === '0' || out[i].v.charAt(j) === '#')) {
            vv = ostr.charAt(jj) + vv
            jj -= 1
          }
        }
        out[i].v = vv
        out[i].t = 't'
        lasti = i
      }
      if (jj >= 0 && lasti < out.length) {
        out[lasti].v = ostr.slice(0, jj + 1) + out[lasti].v
      }
      jj = ostr.indexOf('.') + 1
      for (i = decpt; i < out.length; ++i) {
        if ('n?('.indexOf(out[i].t) === -1 && i !== decpt) {
          continue
        }
        let j = out[i].v.indexOf('.') > -1 && i === decpt ? out[i].v.indexOf('.') + 1 : 0
        let vv = out[i].v.slice(0, j)
        for (; j < out[i].v.length; ++j) {
          if (jj < ostr.length) {
            vv += ostr.charAt(jj)
            jj += 1
          }
        }
        out[i].v = vv
        out[i].t = 't'
        lasti = i
      }
    }
  }

  for (i = 0; i < out.length; ++i) {
    if ('n?'.indexOf(out[i].t) > -1) {
      const myv = flen > 1 && numericV < 0 && i > 0 && out[i - 1].v === '-' ? -numericV : numericV
      out[i].v = writeNum(out[i].t, out[i].v, myv)
      out[i].t = 't'
    }
  }

  let retval = ''
  for (i = 0; i !== out.length; ++i) {
    retval += out[i].v
  }
  return retval
}

function chkCond(v: number, rr: RegExpMatchArray | null): boolean {
  if (rr === null) {
    return false
  }
  const thresh = Number.parseFloat(rr[2])
  switch (rr[1]) {
    case '=':
      return v === thresh
    case '>':
      return v > thresh
    case '<':
      return v < thresh
    case '<>':
      return v !== thresh
    case '>=':
      return v >= thresh
    case '<=':
      return v <= thresh
    default:
      return false
  }
}

function chooseFmt(f: string, v: unknown): [number, string] {
  let fmt = splitFmt(f)
  let l = fmt.length
  const lat = fmt[l - 1].indexOf('@')
  if (l < 4 && lat > -1) {
    l -= 1
  }
  if (fmt.length > 4) {
    throw new Error(`cannot find right format for |${fmt.join('|')}|`)
  }
  if (Number.isNaN(Number.parseFloat(String(v)))) {
    const textFmt = fmt.length === 4 || lat > -1 ? fmt[fmt.length - 1] : '@'
    return [4, textFmt]
  }
  switch (fmt.length) {
    case 1:
      fmt = lat > -1 ? ['General', 'General', 'General', fmt[0]] : [fmt[0], fmt[0], fmt[0], '@']
      break
    case 2:
      fmt = lat > -1 ? [fmt[0], fmt[0], fmt[0], fmt[1]] : [fmt[0], fmt[1], fmt[0], '@']
      break
    case 3:
      fmt = lat > -1 ? [fmt[0], fmt[1], fmt[0], fmt[2]] : [fmt[0], fmt[1], fmt[2], '@']
      break
  }
  const numV = typeof v === 'number' ? v : Number(v)
  let ff: string
  if (numV > 0) {
    ff = fmt[0]
  } else if (numV < 0) {
    ff = fmt[1]
  } else {
    ff = fmt[2]
  }
  if (fmt[0].indexOf('[') === -1 && fmt[1].indexOf('[') === -1) {
    return [l, ff]
  }
  if (fmt[0].match(CF_RE) !== null || fmt[1].match(CF_RE) !== null) {
    const m1 = fmt[0].match(CF2_RE)
    const m2 = fmt[1].match(CF2_RE)
    if (chkCond(numV, m1)) {
      return [l, fmt[0]]
    }
    if (chkCond(numV, m2)) {
      return [l, fmt[1]]
    }
    const fallbackIdx = m1 !== null && m2 !== null ? 2 : 1
    return [l, fmt[fallbackIdx]]
  }
  return [l, ff]
}

function formatFixedAccuracy(val: number, acc: string): string {
  const dotIdx = acc.indexOf('.')
  if (dotIdx === -1) {
    return `${Math.round(val)}`
  }
  const decimals = acc.length - dotIdx - 1
  return val.toFixed(decimals)
}

function padFourDigits(segment: string): string {
  const len = `${Number.parseInt(segment, 10)}`.length
  if (len === 1) {
    return `000${segment}`
  }
  if (len === 2) {
    return `00${segment}`
  }
  if (len === 3) {
    return `0${segment}`
  }
  return segment
}

function formatWanYi(sfmt: string, rawV: unknown): string {
  const numVal = Number(rawV)
  if (Number.isNaN(numVal)) {
    return String(rawV)
  }
  const acc = sfmt.slice(1)
  const isNegative = numVal < 0
  const absVal = Math.abs(numVal)
  const vInt = Math.trunc(absVal)
  const vlength = `${vInt}`.length
  let out: string
  if (vlength > 4) {
    if (vlength > 8) {
      const y = Math.trunc(absVal / 100_000_000)
      const w = Math.trunc(absVal - (y * 100_000_000) / 10_000)
      const qRaw = absVal - (y * 100_000_000 + w * 10_000)
      const q = acc !== '' ? formatFixedAccuracy(qRaw, acc) : `${qRaw}`
      out = `${y}亿${w}万${q}`
    } else {
      const w = Math.trunc(absVal / 10_000)
      const qRaw = absVal - w * 10_000
      const q = acc !== '' ? formatFixedAccuracy(qRaw, acc) : `${qRaw}`
      out = `${w}万${q}`
    }
    if (out.indexOf('亿0万0') !== -1) {
      out = out.replace('0万0', '')
    } else if (out.indexOf('亿0万') !== -1) {
      out = out.replace('0万', '')
    } else if (out.indexOf('万0') !== -1) {
      out = out.replace('万0', '万')
    }

    const yiIdx = out.indexOf('亿')
    const wanIdx = out.indexOf('万')
    if (yiIdx !== -1 && wanIdx === -1) {
      const afterYi = out.slice(yiIdx + 1)
      if (afterYi.slice(0, 1) !== '.' && afterYi !== '') {
        out = out.slice(0, yiIdx + 1) + padFourDigits(afterYi)
      }
    } else if (yiIdx === -1 && wanIdx !== -1) {
      const afterWan = out.slice(wanIdx + 1)
      if (afterWan.slice(0, 1) !== '.' && afterWan !== '') {
        out = out.slice(0, wanIdx + 1) + padFourDigits(afterWan)
      }
    } else if (yiIdx !== -1 && wanIdx !== -1) {
      const afterYi = padFourDigits(out.slice(yiIdx + 1, wanIdx))
      out = out.slice(0, yiIdx + 1) + afterYi + out.slice(wanIdx)
      const nextWanIdx = out.indexOf('万')
      const afterWan = out.slice(nextWanIdx + 1)
      if (afterWan.slice(0, 1) !== '.' && afterWan !== '') {
        out = out.slice(0, nextWanIdx + 1) + padFourDigits(afterWan)
      }
    }
  } else {
    out = acc !== '' ? formatFixedAccuracy(absVal, acc) : `${absVal}`
  }
  return isNegative ? `-${out}` : out
}

export function formatSsfValue(
  fmt: string | number,
  v: unknown,
  options?: SsfFormatOptions,
): string {
  const o: SsfFormatOptions = options ?? {}
  let sfmt = ''
  if (typeof fmt === 'string') {
    sfmt = fmt === 'm/d/yy' && o.dateNF ? o.dateNF : fmt
  } else if (typeof fmt === 'number') {
    if (fmt === 14 && o.dateNF) {
      sfmt = o.dateNF
    } else {
      const activeTable = o.table ?? TABLE_FMT
      sfmt = activeTable[fmt] ?? ''
    }
    if (!sfmt) {
      const mapped = DEFAULT_MAP[fmt]
      sfmt = (mapped !== undefined ? (o.table?.[mapped] ?? TABLE_FMT[mapped]) : undefined) ?? ''
    }
    if (!sfmt) {
      sfmt = DEFAULT_STR[fmt] || 'General'
    }
  }

  if (WAN_YI_RE.test(sfmt)) {
    return formatWanYi(sfmt, v)
  }
  if (isGeneral(sfmt, 0)) {
    return generalFmt(v, o)
  }
  let value: unknown = v
  if (value instanceof Date) {
    value = datenumLocal(value, o.date1904)
  }
  const f = chooseFmt(sfmt, value)
  if (isGeneral(f[1])) {
    return generalFmt(value, o)
  }
  if (value === true) {
    value = 'TRUE'
  } else if (value === false) {
    value = 'FALSE'
  } else if (value === '' || value == null) {
    return ''
  }
  return evalFmt(f[1], value, o, f[0])
}
