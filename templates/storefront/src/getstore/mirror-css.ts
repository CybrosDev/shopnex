// Mirrors a stylesheet for right-to-left pages, so themes keep one stylesheet written for left-to-right: margin-left
// becomes margin-right, `left: 1rem` becomes `right: 1rem`, translateX(-100%) becomes translateX(100%)…
// Logical properties (margin-inline-start, Tailwind's px-* and ms-*) follow `dir` by themselves and are left alone, and so
// are rules already written for right-to-left (a selector with `rtl` in it: Swiper's, a merchant's own).
// It also puts a font that has the Arabic script behind the first font of every font stack.
// ponytail: shadows, rotations, percentage background positions and mirrored cursors stay as they are; no bundled theme
// depends on them. Add them here if one does.

/** Loaded by the page (rtl-page.ts) */
export const ARABIC_FONT = "'Noto Naskh Arabic'"

/** Strings, url(…) and comments: never changed, and what is inside never ends a declaration */
const OPAQUE = /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|url\((?:[^)"'\\]|\\[\s\S])*\)|\/\*[\s\S]*?\*\//y

/** Splits at a separator, outside parentheses and strings: `0 calc(1px + 2px) 0` by space is three parts */
function split(value: string, separator: RegExp) {
  const parts = ['']
  let depth = 0
  for (let i = 0; i < value.length; i++) {
    OPAQUE.lastIndex = i
    const opaque = OPAQUE.exec(value)?.[0]
    if (opaque) {
      parts[parts.length - 1] += opaque
      i += opaque.length - 1
      continue
    }
    const c = value[i]!
    if (c === '(') depth++
    if (c === ')') depth--
    if (depth === 0 && separator.test(c)) parts.push('')
    else parts[parts.length - 1] += c
  }
  return parts.map((p) => p.trim()).filter(Boolean)
}

const OTHER: Record<string, string> = { left: 'right', right: 'left' }
const swapWords = (text: string) => text.replace(/left|right/g, (side) => OTHER[side]!)

/** A length the other way around */
function negate(value: string) {
  if (/^[-+]?0(?:\.0+)?[a-z%]*$/i.test(value)) return value
  if (/^-[\d.]+[a-z%]*$/i.test(value)) return value.slice(1)
  if (/^\+?[\d.]+[a-z%]*$/i.test(value)) return `-${value.replace('+', '')}`
  return `calc(${value} * -1)`
}

const FOUR_SIDES = /^(?:margin|padding|inset|border-(?:width|style|color)|scroll-(?:margin|padding))$/
/** `top right bottom left` → `top left bottom right` */
function mirrorSides(value: string) {
  const parts = split(value, /\s/)
  return parts.length === 4 ? [parts[0], parts[3], parts[2], parts[1]].join(' ') : value
}

/** `top-left top-right bottom-right bottom-left`, with its two and three value forms */
function mirrorCorners(value: string) {
  return split(value, /\//)
    .map((axis) => {
      const [a, b, c, d] = split(axis, /\s/)
      if (b === undefined) return axis
      if (c === undefined) return `${b} ${a}`
      return `${b} ${a} ${d ?? b} ${c}`
    })
    .join('/')
}

const GENERIC_FONT = /^(?:ui-|system-ui|-apple-system|sans-serif|serif|monospace)/
function withArabicFont(value: string) {
  const fonts = split(value, /,/)
  if (!fonts[0] || value.includes(ARABIC_FONT) || /^(?:var\(|inherit|initial|unset|revert)/.test(fonts[0])) return value
  fonts.splice(GENERIC_FONT.test(fonts[0]) ? 0 : 1, 0, ARABIC_FONT)
  return fonts.join(',')
}

/** One declaration's value, without `!important` */
function mirrorValue(property: string, value: string): string {
  if (
    property === 'font-family' ||
    (/^--.*font/.test(property) && split(value, /,/).length > 1 && !/settings/.test(property))
  )
    return withArabicFont(value)
  // Tailwind keeps the distance in a variable that `translate` and `transform` then read
  if (property === '--tw-translate-x') return negate(value)
  if (property === 'translate') {
    const [x, ...rest] = split(value, /\s/)
    return !x || x === 'none' || x.includes('--tw-translate-x') ? value : [negate(x), ...rest].join(' ')
  }
  if (FOUR_SIDES.test(property)) return mirrorSides(value)
  if (property === 'border-radius') return mirrorCorners(value)
  // Other custom properties can hold anything: only a transform or a gradient's direction is worth changing
  return value
    .replace(
      /\b(translate(?:X|3d)?)\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g,
      (whole, name: string, args: string) => {
        const [x, ...rest] = split(args, /,/)
        return !x || x.includes('--tw-translate-x') ? whole : `${name}(${[negate(x), ...rest].join(',')})`
      },
    )
    .replace(
      /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|url\([^)]*\)|(?<![\w-])(?:(?:margin|padding|border)-)?(?:left|right)(?![\w-])/g,
      (text) => (/^["'u]/.test(text) ? text : swapWords(text)),
    )
}

function mirrorDeclaration(text: string) {
  const match = /^(\s*(?:\/\*[\s\S]*?\*\/\s*)*)([\w-]+)(\s*:\s*)([\s\S]*?)(\s*!\s*important)?(\s*)$/.exec(text)
  if (!match) return text
  const [, before, property, colon, value, important = '', after] = match as unknown as string[]
  const name = property!.startsWith('--')
    ? property
    : property!.replace(/(^|-)(left|right)(?=-|$)/, (_, dash: string, side: string) => dash + OTHER[side])
  return `${before}${name}${colon}${mirrorValue(property!.toLowerCase(), value!)}${important}${after}`
}

export function mirrorCss(css: string) {
  let out = ''
  let start = 0
  let depth = 0
  /** For each open block: are the declarations in it left as they are? */
  const kept: boolean[] = []
  const flush = (end: number) => {
    const text = css.slice(start, end)
    out += kept.at(-1) ? text : mirrorDeclaration(text)
  }
  for (let i = 0; i < css.length; i++) {
    OPAQUE.lastIndex = i
    const opaque = OPAQUE.exec(css)?.[0]
    if (opaque) {
      i += opaque.length - 1
      continue
    }
    const c = css[i]!
    if (c === '\\') i++
    else if (c === '(') depth++
    else if (c === ')') depth--
    else if (depth === 0 && (c === '{' || c === '}' || c === ';')) {
      if (c === '{') {
        const prelude = css.slice(start, i)
        out += prelude
        kept.push(Boolean(kept.at(-1)) || /\brtl\b|@font-face|@property/i.test(prelude))
      } else {
        flush(i)
        if (c === '}') kept.pop()
      }
      out += c
      start = i + 1
    }
  }
  flush(css.length)
  return out
}
