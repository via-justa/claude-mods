import { atom, read, update } from 'claude-code'
import type {
  EngineInterface,
  Register,
  SessionContextUsage,
  SessionRateLimit,
} from 'claude-code'

import type { Limit, Segment, Snapshot } from '../types'

const snapshot = atom({ plugin: 'usage-band', key: 'snapshot' } as const, null)

const LIMIT_LABELS: Record<string, string> = {
  five_hour: '5h',
  seven_day: 'Week',
  spend_limit: 'Spend',
}

const SHORT_LIMIT_LABELS: Record<string, string> = {
  five_hour: '5h',
  seven_day: 'Wk',
  spend_limit: '$',
}

const LIMIT_ORDER = ['five_hour', 'seven_day', 'spend_limit']

// The layouts the band tries, widest first: the first one that fits the
// band's columns is drawn, so the band stays one line. Bar widths are CSS
// pixels on the apps, and that width over CELL_PX cells in the terminal.
type Level = {
  isShort: boolean
  contextBar: number
  limitBar: number
  hasTokens: boolean
  hasReset: boolean
  gap: number
}

const LEVELS: Level[] = [
  { isShort: false, contextBar: 160, limitBar: 110, hasTokens: true, hasReset: true, gap: 3 },
  { isShort: false, contextBar: 120, limitBar: 80, hasTokens: true, hasReset: true, gap: 2 },
  { isShort: false, contextBar: 96, limitBar: 64, hasTokens: false, hasReset: true, gap: 2 },
  { isShort: false, contextBar: 72, limitBar: 48, hasTokens: false, hasReset: false, gap: 2 },
  { isShort: true, contextBar: 48, limitBar: 32, hasTokens: false, hasReset: false, gap: 2 },
  { isShort: true, contextBar: 0, limitBar: 0, hasTokens: false, hasReset: false, gap: 2 },
  { isShort: true, contextBar: 0, limitBar: 0, hasTokens: false, hasReset: false, gap: 1 },
]

// The px of one cell of the apps' code font, which `bodyColumns` counts in.
const CELL_PX = 8

const barCells = (px: number): number => Math.round(px / CELL_PX)

const cellWidth = (text: string): number => [...text].length

const formatTokens = (n: number): string => {
  if (n >= 1_000_000) {
    return `${Number((n / 1_000_000).toFixed(1))}M`
  }
  if (n >= 1_000) {
    return `${Math.round(n / 1_000)}K`
  }
  return String(n)
}

const formatPercent = (n: number): string => `${Math.round(n)}%`

const formatResetIn = (resetsAt: string | undefined, now: number): string => {
  if (!resetsAt) {
    return ''
  }
  const at = Date.parse(resetsAt)
  if (Number.isNaN(at)) {
    return ''
  }
  const minutes = Math.max(0, Math.round((at - now) / 60_000))
  if (minutes < 60) {
    return `${minutes}m`
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    return `${hours}h ${minutes % 60}m`
  }
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

// The colours the desktop app's context sidebar draws each category in.
const CATEGORY_COLORS: Record<string, string> = {
  Messages: '#4A8FE7',
  'System tools': '#E5683A',
  'MCP tools': '#1FA88A',
  Skills: '#E8A33D',
}
const OTHER_CATEGORY_COLOR = '#8E8E8E'
const LIMIT_COLORS = { normal: '#4A8FE7', high: '#E8A33D', full: '#E5484D' }
const TRACK_COLOR = 'rgba(128,128,128,0.28)'

const categoryColor = (name: string): string =>
  CATEGORY_COLORS[name] ?? OTHER_CATEGORY_COLOR

const limitColor = (percentUsed: number): string => {
  if (percentUsed >= 90) {
    return LIMIT_COLORS.full
  }
  if (percentUsed >= 75) {
    return LIMIT_COLORS.high
  }
  return LIMIT_COLORS.normal
}

type Part = { key: string; color: string; percent: number }

const BAR_HEIGHT = 6

// A thin bar with round ends: the track, and the parts laid left to right.
const barSvg = (width: number, parts: Part[]): string => {
  let x = 0
  const rects = parts.map(part => {
    const w = (Math.min(100, Math.max(0, part.percent)) / 100) * width
    const rect = `<rect x="${x.toFixed(2)}" width="${w.toFixed(2)}" height="${BAR_HEIGHT}" fill="${part.color}"/>`
    x += w
    return rect
  })
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${BAR_HEIGHT}" viewBox="0 0 ${width} ${BAR_HEIGHT}">` +
    `<defs><clipPath id="r"><rect width="${width}" height="${BAR_HEIGHT}" rx="${BAR_HEIGHT / 2}"/></clipPath></defs>` +
    `<g clip-path="url(#r)"><rect width="${width}" height="${BAR_HEIGHT}" fill="${TRACK_COLOR}"/>${rects.join('')}</g>` +
    `</svg>`
  )
}

// One meter of the band, before a level picks what of it to draw.
type Meter = {
  key: string
  isContext: boolean
  label: string
  shortLabel: string
  alt: string
  parts: Part[]
  percent: string
  /** The token count for the context, the time to reset for a limit. */
  detail: string
}

const shownDetail = (meter: Meter, level: Level): string =>
  (meter.isContext ? level.hasTokens : level.hasReset) ? meter.detail : ''

// The cells a meter takes at a level: its texts and bar, one cell apart.
const meterCells = (meter: Meter, level: Level): number => {
  const barWidth = meter.isContext ? level.contextBar : level.limitBar
  const detail = shownDetail(meter, level)
  const widths = [
    cellWidth(level.isShort ? meter.shortLabel : meter.label),
    barWidth > 0 ? barCells(barWidth) : 0,
    cellWidth(meter.percent),
    cellWidth(detail),
  ].filter(width => width > 0)
  return widths.reduce((sum, width) => sum + width, 0) + widths.length - 1
}

// The widest level whose meters fit in `columns` on one line; the narrowest
// when none does.
const fitLevel = (meters: Meter[], columns: number): Level => {
  const fits = (level: Level): boolean =>
    meters.reduce((sum, meter) => sum + meterCells(meter, level), 0) +
      level.gap * Math.max(0, meters.length - 1) <= columns
  return LEVELS.find(fits) ?? LEVELS[LEVELS.length - 1]
}

const toLimits = (rateLimits: SessionRateLimit[]): Limit[] =>
  rateLimits
    .map(({ kind, percentUsed, resetsAt }) => ({ kind, percentUsed, resetsAt }))
    .sort((a, b) => rank(a.kind) - rank(b.kind))

const rank = (kind: string): number => {
  const index = LIMIT_ORDER.indexOf(kind)
  return index === -1 ? LIMIT_ORDER.length : index
}

// The categories /context draws, each scaled so that together they fill the
// bar up to the status line's percentage.
const readSegments = async (
  $: EngineInterface,
  context: SessionContextUsage,
): Promise<Segment[]> => {
  const { breakdown } = (await $.session.usage({ breakdown: 'summary' })).context
  if (!breakdown || breakdown.totalTokens <= 0) {
    return []
  }
  const filled = context.percent ?? breakdown.percentage
  return breakdown.categories
    .filter(category => category.kind === 'used' && category.tokens > 0)
    .map(({ name, tokens }) => ({
      name,
      color: categoryColor(name),
      tokens,
      percent: (tokens / breakdown.totalTokens) * filled,
    }))
}

const measure = async (
  $: EngineInterface,
  context: SessionContextUsage,
  rateLimits: SessionRateLimit[],
  isContextChanged: boolean,
): Promise<void> => {
  const previous = await read($, snapshot)
  const segments = isContextChanged || !previous
    ? await readSegments($, context).catch(() => previous?.context.segments ?? [])
    : previous.context.segments
  const next: Snapshot = {
    context: {
      tokens: context.tokens,
      window: context.window,
      percent: context.percent,
      segments,
    },
    limits: toLimits(rateLimits),
  }
  await update($, snapshot, () => next)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    const usage = await $.session.usage()
    if (usage.context.percent !== undefined || usage.rateLimits.length > 0) {
      await measure($, usage.context, usage.rateLimits, true)
    }
    return result
  })

  on('session.measure', async ($, e, next) => {
    await measure($, e.context, e.rateLimits, e.changed.includes('context'))
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const current = await read($, snapshot)
    const hasFigures =
      current !== null &&
      (current.context.percent !== undefined || current.limits.length > 0)

    if (e.props.hasSurvey || !hasFigures) {
      return next(e)
    }

    const elements = $.ui.resolve(e)
    const { Box, Text } = elements
    const Svg = 'Svg' in elements ? elements.Svg : undefined
    const now = await $.clock.now()
    const { context, limits } = current

    const meters: Meter[] = []
    if (context.percent !== undefined) {
      meters.push({
        key: 'context',
        isContext: true,
        label: 'Context',
        shortLabel: 'Ctx',
        alt: `Context window ${formatPercent(context.percent)} used`,
        parts: context.segments.length > 0
          ? context.segments.map((s, i) => ({ key: `c${i}`, color: categoryColor(s.name), percent: s.percent }))
          : [{ key: 'c0', color: LIMIT_COLORS.normal, percent: context.percent }],
        percent: formatPercent(context.percent),
        detail: `${formatTokens(context.tokens ?? 0)}/${formatTokens(context.window)}`,
      })
    }
    for (const limit of limits) {
      const label = LIMIT_LABELS[limit.kind] ?? limit.kind
      const resetIn = formatResetIn(limit.resetsAt, now)
      meters.push({
        key: limit.kind,
        isContext: false,
        label,
        shortLabel: SHORT_LIMIT_LABELS[limit.kind] ?? label,
        alt: `${label} limit ${formatPercent(limit.percentUsed)} used`,
        parts: [{ key: 'used', color: limitColor(limit.percentUsed), percent: limit.percentUsed }],
        percent: formatPercent(limit.percentUsed),
        detail: resetIn ? `↻ ${resetIn}` : '',
      })
    }

    const level = fitLevel(meters, e.props.bodyColumns)

    // The desktop and mobile apps draw a thin SVG bar; the terminal, a row of
    // coloured cells that grows into the room the row has left.
    const bar = (key: string, width: number, alt: string, parts: Part[]) =>
      Svg ? (
        <Svg key={key} source={barSvg(width, parts)} alt={alt} width={width} height={BAR_HEIGHT} />
      ) : (
        <Box key={key} flexDirection="row" flexGrow={1} minWidth={barCells(width)} height={1} backgroundColor="subtle">
          {parts.map(part => (
            <Box key={part.key} width={`${Math.round(Math.min(100, part.percent))}%`} height={1} backgroundColor={part.color} />
          ))}
        </Box>
      )

    return (
      <Box flexDirection="row" flexWrap="nowrap" alignItems="center" columnGap={level.gap} overflow="hidden">
        {meters.map(meter => {
          const barWidth = meter.isContext ? level.contextBar : level.limitBar
          const detail = shownDetail(meter, level)
          return (
            <Box key={meter.key} flexDirection="row" alignItems="center" gap={1} flexGrow={meter.isContext ? 4 : 3} flexShrink={0}>
              <Text size="caption" dimColor>{level.isShort ? meter.shortLabel : meter.label}</Text>
              {barWidth > 0 ? bar(`${meter.key}-bar`, barWidth, meter.alt, meter.parts) : null}
              <Text size="caption">{meter.percent}</Text>
              {detail ? <Text size="caption" dimColor>{detail}</Text> : null}
            </Box>
          )
        })}
      </Box>
    )
  })
}
