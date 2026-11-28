import { expect, test } from 'claude-code/testing'

import type { Snapshot } from '../types'

const NOW = Date.parse('2026-11-27T00:00:00Z')

const SNAPSHOT: Snapshot = {
  context: {
    tokens: 84_000,
    window: 200_000,
    percent: 42,
    segments: [
      { name: 'Messages', color: '#4A8FE7', tokens: 60_000, percent: 30 },
      { name: 'System tools', color: '#E5683A', tokens: 24_000, percent: 12 },
    ],
  },
  limits: [
    { kind: 'five_hour', percentUsed: 18, resetsAt: '2026-11-27T03:20:00Z' },
    { kind: 'seven_day', percentUsed: 63, resetsAt: '2026-11-27T03:20:00Z' },
  ],
}

const band = (bodyColumns: number) => ({
  plugin: 'usage-band',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
}) as const

const SURFACES = ['terminal', 'desktop'] as const

test('a wide band draws every label, the token count and the reset times', async ($, on) => {
  on('state.get', () => ({ value: { value: SNAPSHOT, version: 1 } }))
  on('clock.now', () => ({ value: NOW }))

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...band(200), surface })

    expect((await ui.find({ type: 'Text', text: /^Context$/ }))?.text).toBe('Context')
    expect((await ui.find({ type: 'Text', text: /^Week$/ }))?.text).toBe('Week')
    expect((await ui.find({ type: 'Text', text: /84K\/200K/ }))?.text).toBe('84K/200K')
    expect(await ui.find({ type: 'Text', text: /↻/ })).toBeTruthy()
    await ui.unmount()
  }
})

test('a narrow band drops the details and keeps one line', async ($, on) => {
  on('state.get', () => ({ value: { value: SNAPSHOT, version: 1 } }))
  on('clock.now', () => ({ value: NOW }))

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...band(60), surface })

    expect((await ui.find({ type: 'Text', text: /^Context$/ }))?.text).toBe('Context')
    expect(await ui.find({ type: 'Text', text: /84K/ })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /↻/ })).toBeFalsy()
    expect((await ui.find({ type: 'Text', text: /^63%$/ }))?.text).toBe('63%')
    await ui.unmount()
  }
})

test('a very narrow band shortens the labels and leaves out the bars', async ($, on) => {
  on('state.get', () => ({ value: { value: SNAPSHOT, version: 1 } }))
  on('clock.now', () => ({ value: NOW }))

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...band(24), surface })

    expect((await ui.find({ type: 'Text', text: /^Ctx$/ }))?.text).toBe('Ctx')
    expect((await ui.find({ type: 'Text', text: /^Wk$/ }))?.text).toBe('Wk')
    expect(await ui.find({ type: 'Text', text: /^Context$/ })).toBeFalsy()
    expect(await ui.find({ type: 'Svg' })).toBeFalsy()
    await ui.unmount()
  }
})
