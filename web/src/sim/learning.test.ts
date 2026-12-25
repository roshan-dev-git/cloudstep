import { describe, expect, it } from 'vitest'
import { miniData, scenarios } from '../data/workflows'
import { ALL, EXAM_MS, LABS, QUESTIONS, checkLab, finishRun, fresh, isCorrect, startRun } from './course'
import { configure, createStack, freshTraining, injectFault, operate, livePanel, liveType } from './workflows'

describe('labs and questions', () => {
  it('keeps all the original content', () => {
    expect([LABS.length, QUESTIONS.length, scenarios.length, scenarios.flatMap(f => f.steps).length, miniData.length]).toEqual([13, 65, 76, 188, 32])
    for (const l of LABS) { expect(l.fields).toHaveLength(3); expect(l.faults).toHaveLength(3); expect(l.intro).toHaveLength(2) }
    for (const q of QUESTIONS) expect(new Set(q.options).size).toBe(q.options.length)
  })
  it('checks a lab and grades a mock without losing other saved data', () => {
    expect(checkLab(0, LABS[0].fields.map(f => f.options[0])).every(r => r.ok)).toBe(true)
    expect(checkLab(0, [LABS[0].fields[0].options[1], '', '']).map(r => r.ok)).toEqual([false, false, false])
    const run = startRun(ALL, true, 0)
    expect(run.end).toBe(EXAM_MS)
    for (const i of ALL.slice(0, 60)) run.choices[i] = QUESTIONS[i].answers
    expect(isCorrect(run, 0)).toBe(true)
    const p = finishRun({ ...fresh(), exam: run, console: { kept: true } }, run)
    expect(p.history[0].slice(1)).toEqual(['Mock', 60, 65])
    expect(p.exam).toBeUndefined()
    expect(p.console).toEqual({ kept: true })
  })
})

describe('workflow engine', () => {
  it('builds, breaks and repairs every workflow', () => {
    scenarios.forEach((f, flow) => {
      const t = freshTraining(), z = createStack(t, flow, false)
      f.steps.forEach((s, i) => configure(z, i, 'r' + i, Object.values(s.opts).map(o => o[0]), true))
      expect(z.resources.every(r => r?.out), f.name).toBe(true)
      injectFault(z, 0)
      expect(z.resources.slice(1).every(r => !r?.out), f.name).toBe(true)
      createStack(t, flow, true)
    })
  })
  it('runs the live controls of each kind', () => {
    const seen = new Set<string>()
    scenarios.forEach((f, flow) => f.steps.forEach((s, i) => {
      const type = liveType(s.name)
      if (!type) return
      const t = freshTraining(), z = createStack(t, flow, false)
      f.steps.forEach((x, j) => configure(z, j, 'r' + j, Object.values(x.opts).map(o => o[0]), true))
      const r = () => z.resources[i]!, value = (id: string) => livePanel(type, r()).fields.find(x => x[0] === id)![2]
      for (const [action] of livePanel(type, r()).actions) { operate(t, z, i, action, value); expect(r().live!.result, `${f.name} ${action}`).toBeTruthy() }
      seen.add(type)
    }))
    expect([...seen].sort()).toEqual(['cache', 'database', 'dns', 'fleet', 'lambda', 'queue', 'stream', 'table'])
  })
})
