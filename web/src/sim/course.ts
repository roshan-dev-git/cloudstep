// Study labs, questions and progress. The progress uses the original app's saved format and key,
// so work done in either version shows up in both.
import { data, faults, notes } from '../data/course'

export const KEY = 'cloudstep1'
export const DOMAINS = ['Security', 'Resilience', 'Performance', 'Cost optimization'], WEIGHTS = [30, 26, 24, 20], EXAM_MS = 7800000
export interface Lab { title: string; pages: string; domain: number; goal: string; fields: { label: string; options: string[] }[]; hint: string; intro: [string, string]; faults: string[] }
export interface Question { lab: number; text: string; answers: string[]; options: string[]; why: string }
export const LABS: Lab[] = [], QUESTIONS: Question[] = []
data.split('\n').map(line => line.split('|')).forEach((r, i) => {
  if (i % 6 === 0) {
    const n = LABS.length
    LABS.push({ title: r[0], pages: r[1], domain: Number(r[2]), goal: r[3], fields: r.slice(4, -1).map(x => { const [label, v] = x.split(':'); return { label, options: v.split(',') } }), hint: r[r.length - 1], intro: notes[n], faults: faults[n] })
  } else {
    const answers = r[1].split('+')
    QUESTIONS.push({ lab: LABS.length - 1, text: r[0], answers, options: [...answers, ...r.slice(2, -1)], why: r[r.length - 1] })
  }
})
export const ALL = QUESTIONS.map((_, i) => i)

export interface Run { ids: number[]; pos: number; choices: Record<number, string[]>; opts: Record<number, string[]>; checked: Record<number, boolean>; end: number }
export interface Progress { labs: number[]; scores: Record<number, boolean>; history: [string, string, number, number][]; configs: Record<number, string[]>; exam?: Run; [other: string]: unknown }
export const fresh = (): Progress => ({ labs: [], scores: {}, history: [], configs: {} })
export const missed = (p: Progress) => ALL.filter(i => p.scores[i] === false)
export const inDomain = (d: number) => ALL.filter(i => LABS[QUESTIONS[i].lab].domain === d)
export const rightOf = (p: Progress, ids: number[]) => ids.filter(i => p.scores[i]).length
export function shuffle<T>(list: readonly T[]): T[] {
  const x = [...list]
  for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [x[i], x[j]] = [x[j], x[i]] }
  return x
}
/** The first option in the data is always the right one, so options are shuffled on screen. */
export const checkLab = (lab: number, config: string[]) => LABS[lab].fields.map((f, j) => ({ label: f.label, ok: config[j] === f.options[0], message: config[j] === f.options[0] ? 'Passed' : config[j] ? LABS[lab].faults[j] : 'Select a setting.' }))
export function startRun(ids: number[], exam = false, now = Date.now()): Run {
  return { ids: shuffle(ids), pos: 0, choices: {}, opts: Object.fromEntries(ids.map(i => [i, shuffle(QUESTIONS[i].options)])), checked: {}, end: exam ? now + EXAM_MS : 0 }
}
/** Ten questions: missed ones first, then unseen ones. */
export const drill = (p: Progress) => [...shuffle(missed(p)), ...shuffle(ALL.filter(i => p.scores[i] == null)), ...shuffle(ALL.filter(i => p.scores[i]))].slice(0, 10)
export const isCorrect = (run: Run, i: number) => { const a = run.choices[i] ?? [], q = QUESTIONS[i]; return a.length === q.answers.length && q.answers.every(x => a.includes(x)) }
export function finishRun(p: Progress, run: Run): Progress {
  const right = run.ids.filter(i => isCorrect(run, i)).length, { exam: _, ...rest } = p
  return { ...(run.end ? rest : p), labs: p.labs, configs: p.configs, scores: { ...p.scores, ...Object.fromEntries(run.ids.map(i => [i, isCorrect(run, i)])) }, history: [[new Date().toLocaleDateString(), run.end ? 'Mock' : 'Practice', right, run.ids.length], ...p.history] }
}
