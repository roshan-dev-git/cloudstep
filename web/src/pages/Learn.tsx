import { useEffect, useMemo, useState } from 'react'
import { miniData, scenarios } from '../data/workflows'
import { ALL, DOMAINS, KEY, LABS, QUESTIONS, WEIGHTS, checkLab, drill, finishRun, fresh, inDomain, isCorrect, missed, rightOf, shuffle, startRun, type Progress, type Run } from '../sim/course'
import { CATEGORIES, category, configure, createStack, discard, firstOpen, freshTraining, injectFault, livePanel, liveType, newInput, operate, type Stack, type Training } from '../sim/workflows'
import { createStore, notify, useNow } from '../store'
import { Field, Form, Note, Panel, go, text } from '../ui'

function saved<T extends object>(key: string, make: () => T) {
  const read = (): T => { try { return { ...make(), ...JSON.parse(localStorage.getItem(key) ?? '{}') } } catch { return make() } }
  const store = createStore(read())
  addEventListener('storage', e => { if (e.key === key) store.set(read()) })
  /** Reads the latest copy first, so data written by the original app is never overwritten. */
  const update = (change: (value: T) => T) => {
    const next = change(read())
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { notify('Storage is unavailable, so progress lasts for this visit only.', true) }
    store.set(next)
  }
  return { use: store.use, update }
}
const progress = saved<Progress>(KEY, fresh), training = saved<Training>('cloudstep-web-training', freshTraining)
const Meter = ({ n, of }: { n: number; of: number }) => <progress max={of} value={n} />
const percent = (n: number, of: number) => Math.round((n * 100) / of) || 0

export default function Learn({ page, openShell }: { page: string; openShell: () => void }) {
  // A practice run stays in memory. A timed mock is saved, so it continues after a reload.
  const [drillRun, setDrill] = useState<Run | null>(pending)
  useEffect(() => { pending = null }, [])
  if (page === 'workflows') return <Workflows />
  if (page === 'exercises') return <Exercises />
  if (page === 'practice') return <Practice run={drillRun} setRun={setDrill} />
  if (page === 'progress') return <Stats />
  return <Labs openShell={openShell} />
}
let pending: Run | null = null
/** Opens the practice page with a set of questions. */
function practise(ids: number[]) { pending = startRun(ids); go('learn/practice') }

function Labs({ openShell }: { openShell: () => void }) {
  const p = progress.use(), [open, setOpen] = useState(-1), [domain, setDomain] = useState(-1)
  if (open >= 0) return <LabView key={open} n={open} p={p} onOpen={setOpen} />
  return (
    <>
      <h1>Labs</h1>
      <Panel title={`${p.labs.length} of 13 labs complete`}><Meter n={p.labs.length} of={13} /><p>Learn the concept, fix the configuration, then try five questions. Progress is shared with the original app in this browser.</p>
        <div className="row">{['All', ...DOMAINS].map((d, i) => <button key={d} aria-pressed={domain === i - 1} onClick={() => setDomain(i - 1)}>{d}</button>)}</div></Panel>
      <div className="tiles">{LABS.map((l, i) => (domain < 0 || l.domain === domain) && <button key={i} onClick={() => setOpen(i)}><b>{p.labs.includes(i) ? '✓ ' : ''}{i + 1}. {l.title}</b><small>{DOMAINS[l.domain]} · {rightOf(p, ALL.filter(q => QUESTIONS[q].lab === i))}/5 questions correct</small></button>)}</div>
      <Panel title="Command line labs" actions={<button className="primary" onClick={openShell}>Open CloudShell</button>}><p>Choose Practice in CloudShell for six guided AWS CLI labs that change your simulated resources.</p></Panel>
    </>
  )
}
function LabView({ n, p, onOpen }: { n: number; p: Progress; onOpen: (n: number) => void }) {
  const lab = LABS[n], config = p.configs[n] ?? [], [checked, setChecked] = useState(false)
  const options = useMemo(() => lab.fields.map(f => shuffle(f.options)), [lab]), results = checkLab(n, config), passed = results.every(r => r.ok)
  const save = (next: string[]) => { setChecked(false); progress.update(x => ({ ...x, configs: { ...x.configs, [n]: next } })) }
  return (
    <>
      <button onClick={() => onOpen(-1)}>← All labs</button><h1>Lab {n + 1}. {lab.title}</h1><p className="muted">{DOMAINS[lab.domain]} · course slides, pages {lab.pages}</p>
      <Panel title="How it works"><p>{lab.intro[0]}</p><Note>{lab.intro[1]}</Note></Panel>
      <Panel title="Mission"><p>{lab.goal}</p><details><summary>Show a hint</summary><p>{lab.hint}</p></details></Panel>
      <Panel title="Configuration">
        {lab.fields.map((f, j) => <Field key={f.label} label={f.label}><select value={config[j] ?? ''} onChange={e => save([0, 1, 2].map(k => (k === j ? e.target.value : config[k] ?? '')))}><option value="">Choose a setting…</option>{options[j].map(o => <option key={o}>{o}</option>)}</select></Field>)}
        <div className="row"><button className="primary" onClick={() => { setChecked(true); if (passed && !p.labs.includes(n)) progress.update(x => ({ ...x, labs: [...x.labs, n] })) }}>Run checks</button><button onClick={() => save(['', '', ''])}>Reset settings</button></div>
        <div aria-live="polite">{checked && results.map(r => <p key={r.label} className={r.ok ? 'success' : 'error'}>{r.ok ? '✓' : '×'} {r.label} · {r.message}</p>)}
          {checked && passed && <><p><b>Lab complete.</b> {lab.hint}</p>{n < 12 && <button onClick={() => { onOpen(n + 1); scrollTo(0, 0) }}>Next lab →</button>}</>}</div>
      </Panel>
      <button className="primary" onClick={() => practise(ALL.filter(q => QUESTIONS[q].lab === n))}>Practice this topic · 5 questions</button>
    </>
  )
}

function Practice({ run, setRun }: { run: Run | null; setRun: (r: Run | null) => void }) {
  const p = progress.use(), [result, setResult] = useState<Run | null>(null), exam = p.exam
  const change = (r: Run) => (r.end ? progress.update(x => ({ ...x, exam: r })) : setRun(r))
  const finish = (r: Run) => { progress.update(x => finishRun(x, r)); setRun(null); setResult(r) }
  const start = (ids: number[], timed = false) => { if (!ids.length) return; setResult(null); change(startRun(ids, timed)) }
  if (result) return <Results run={result} onStart={start} onClose={() => setResult(null)} />
  const active = exam ?? run
  if (active) return <Quiz run={active} change={change} finish={finish} quit={() => setRun(null)} />
  return (
    <>
      <h1>Practice and mock exam</h1>
      <Panel title="Daily drill"><p>Ten questions. Missed questions come first, then unseen ones. Check each answer as you go.</p><div className="row"><button className="primary" onClick={() => start(drill(p))}>Start 10 questions</button>{missed(p).length > 0 && <button onClick={() => start(missed(p))}>Retry {missed(p).length} missed</button>}</div></Panel>
      <Panel title="Timed mock"><p>65 questions in 130 minutes. The timer keeps running if you close the page. Scores are raw percentages, not AWS scaled scores.</p><button className="primary" onClick={() => start(ALL, true)}>Begin timed mock</button></Panel>
      <Panel title="Focus by domain"><div className="row">{DOMAINS.map((d, i) => <button key={d} onClick={() => start(inDomain(i))}>{d}</button>)}</div></Panel>
    </>
  )
}
function Quiz({ run, change, finish, quit }: { run: Run; change: (r: Run) => void; finish: (r: Run) => void; quit: () => void }) {
  const now = useNow(), [review, setReview] = useState(false), left = Math.ceil((run.end - now) / 1000), over = run.end > 0 && left <= 0
  useEffect(() => { if (over) finish(run) }, [over])
  const i = run.ids[run.pos], q = QUESTIONS[i], picked = run.choices[i] ?? [], locked = !!run.checked[i], multi = q.answers.length > 1, last = run.pos === run.ids.length - 1
  const move = (pos: number) => { setReview(false); change({ ...run, pos }); scrollTo(0, 0) }
  const timer = run.end ? <b role="timer">{Math.floor(Math.max(0, left) / 60)}m {String(Math.max(0, left) % 60).padStart(2, '0')}s</b> : null
  const complete = (n: number) => run.choices[n]?.length === QUESTIONS[n].answers.length
  if (review) return <Panel title="Review mock" actions={timer}><p>{run.ids.filter(complete).length} of {run.ids.length} answered with the requested number of choices. Incomplete answers count as incorrect.</p><div className="row numbers">{run.ids.map((n, j) => <button key={n} aria-pressed={complete(n)} onClick={() => move(j)}>{j + 1}</button>)}</div><br /><button className="primary" onClick={() => finish(run)}>Submit and grade</button></Panel>
  return (
    <Panel title={`${run.end ? 'Timed mock' : 'Practice'} · ${run.pos + 1} / ${run.ids.length}`} actions={timer}>
      <Meter n={run.pos + 1} of={run.ids.length} /><p className="muted">{multi ? 'Select two' : 'Select one'}</p><h3>{q.text}</h3>
      {run.opts[i].map(o => <label key={o} className={'answer ' + (locked ? (q.answers.includes(o) ? 'success' : picked.includes(o) ? 'error' : '') : '')}><input type={multi ? 'checkbox' : 'radio'} name={'q' + i} disabled={locked} checked={picked.includes(o)} onChange={e => change({ ...run, choices: { ...run.choices, [i]: multi ? (e.target.checked ? [...picked, o] : picked.filter(x => x !== o)) : [o] } })} /> <span>{o}</span></label>)}
      {locked && <div className="note"><b>{isCorrect(run, i) ? 'Correct' : 'Review this one'}</b><p>{q.why}</p><small>Course slides, pages {LABS[q.lab].pages}</small></div>}
      <div className="row">{run.pos > 0 && <button onClick={() => move(run.pos - 1)}>Previous</button>}
        {run.end || locked ? <button className="primary" onClick={() => (!last ? move(run.pos + 1) : run.end ? setReview(true) : finish(run))}>{last ? 'Review results' : 'Next'}</button>
          : <button className="primary" disabled={picked.length !== q.answers.length} onClick={() => { change({ ...run, checked: { ...run.checked, [i]: true } }); progress.update(x => ({ ...x, scores: { ...x.scores, [i]: isCorrect(run, i) } })) }}>Check answer</button>}
        {run.end ? <button onClick={() => setReview(true)}>Review and submit</button> : <button onClick={quit}>End drill</button>}</div>
    </Panel>
  )
}
function Results({ run, onStart, onClose }: { run: Run; onStart: (ids: number[]) => void; onClose: () => void }) {
  const bad = run.ids.filter(i => !isCorrect(run, i)), n = run.ids.length - bad.length
  return (
    <>
      <h1>{n}/{run.ids.length} correct · {percent(n, run.ids.length)}%</h1><div className="row">{bad.length > 0 && <button className="primary" onClick={() => onStart(bad)}>Retry missed</button>}<button onClick={onClose}>Back to practice</button><button onClick={() => go('learn/progress')}>Progress</button></div><br />
      {[...bad, ...run.ids.filter(i => isCorrect(run, i))].map(i => <Panel key={i} title={`${isCorrect(run, i) ? '✓' : '×'} ${QUESTIONS[i].text}`}><p>Your answer · {run.choices[i]?.join(', ') || 'Skipped'}</p><p className="success">{QUESTIONS[i].answers.join(' + ')}</p><p>{QUESTIONS[i].why}</p></Panel>)}
    </>
  )
}
function Stats() {
  const p = progress.use(), t = training.use(), tried = Object.keys(p.scores).length
  return (
    <>
      <h1>Progress</h1>
      <Panel title={`${rightOf(p, ALL)} of 65 questions correct on the latest attempt`}><Meter n={rightOf(p, ALL)} of={65} /><p>{p.labs.length} labs passed · {missed(p).length} missed · {65 - tried} unseen · {Object.values(t.exercises).filter(x => x.ok).length} of 32 exercises passed</p>{missed(p).length > 0 && <button className="primary" onClick={() => practise(missed(p))}>Review mistakes</button>}</Panel>
      <Panel title="Exam domains">{DOMAINS.map((d, i) => <div key={d}><p><b>{d}</b> · {rightOf(p, inDomain(i))}/{inDomain(i).length} · exam weight {WEIGHTS[i]}%</p><Meter n={rightOf(p, inDomain(i))} of={inDomain(i).length} /></div>)}</Panel>
      <Panel title="Completed sessions">{p.history.length ? <ul className="events">{p.history.map(([date, kind, n, of], i) => <li key={i}>{date} · {kind} · {n}/{of} ({percent(n, of)}%)</li>)}</ul> : <p className="muted">Finish a drill to see results here.</p>}</Panel>
    </>
  )
}

function Exercises() {
  const t = training.use(), [n, setN] = useState(0), [name, goal, first, second, da, db, check] = miniData[n], old = t.exercises[n], [message, setMessage] = useState<[boolean, string]>()
  const input = (label: string, id: string, value: string) => { const [title, ...options] = label.split('|'); return <Field label={title}>{options.length ? <select name={id} defaultValue={value}>{options.map(o => <option key={o}>{o}</option>)}</select> : <input name={id} defaultValue={value} />}</Field> }
  const pick = (i: number) => { setMessage(undefined); setN(i) }
  return (
    <>
      <h1>Section exercises</h1>
      <Panel title={`${Object.values(t.exercises).filter(x => x.ok).length} of 32 passed`}>
        <Field label="Section"><select value={n} onChange={e => pick(Number(e.target.value))}>{miniData.map((m, i) => <option key={m[0]} value={i}>{t.exercises[i]?.ok ? '✓ ' : ''}{i + 1}. {m[0]}</option>)}</select></Field>
        <h3>{name}</h3><p>{goal}</p>
        <Form key={n} keep submit="Run exercise" onSubmit={d => {
          const a = text(d, 'a'), b = text(d, 'b')
          if ([[a, da], [b, db]].some(([v, start]) => typeof start === 'number' && !/^\d{1,6}$/.test(String(v)))) return 'Enter non-negative whole numbers up to six digits.'
          const [ok, why] = check(typeof da === 'number' ? Number(a) : a, typeof db === 'number' ? Number(b) : b)
          training.update(x => ({ ...x, exercises: { ...x.exercises, [n]: { a, b, ok: !!ok } } })); setMessage([!!ok, why]); return ''
        }}>{input(first, 'a', old?.a ?? String(da))}{input(second, 'b', old?.b ?? String(db))}</Form>
        {message && <p role="status" className={message[0] ? 'success' : 'error'}>{message[0] ? 'Passed' : 'Try again'} · {message[1]}</p>}
        <p><button onClick={() => pick((n + 1) % miniData.length)}>Next section →</button></p>
      </Panel>
    </>
  )
}

/** Changes one environment on a copy, then saves it. Returns an error message, or ''. */
function edit(id: number, change: (z: Stack, t: Training) => void): string {
  let error = ''
  training.update(t => {
    const next = structuredClone(t), z = next.stacks.find(x => x.id === id)
    if (!z) return t
    try { change(z, next); return next } catch (e) { error = (e as Error).message; return t }
  })
  return error
}
function Workflows() {
  const t = training.use(), [id, setId] = useState(0), [stage, setStage] = useState(0), [query, setQuery] = useState(''), [group, setGroup] = useState('All')
  const z = t.stacks.find(x => x.id === id)
  const open = (x: Stack) => { setId(x.id); setStage(firstOpen(x)); scrollTo(0, 0) }
  const create = (flow: number, broken: boolean) => { let made: Stack | undefined; training.update(old => { const next = structuredClone(old); made = createStack(next, flow, broken); return next }); if (made) open(made) }
  if (z) return <Workflow key={`${z.id}-${stage}`} z={z} stage={stage} onStage={setStage} onClose={() => setId(0)} />
  const hits = scenarios.map((f, i) => ({ f, i })).filter(({ f }) => (group === 'All' || category(f.page) === group) && [f.name, f.page, f.goal, ...f.steps.flatMap(s => [s.name, s.task])].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <>
      <h1>Guided workflows</h1>
      {t.stacks.length > 0 && <Panel title="Your environments">{t.stacks.slice().reverse().map(x => <div className="sub row spread" key={x.id}><span><b>{x.name}</b><br /><small>{x.resources.filter(r => r?.out).length} of {scenarios[x.flow].steps.length} stages passed</small></span><span className="row"><button onClick={() => open(x)}>Resume</button><button onClick={() => { if (confirm(`Delete ${x.name}?`)) training.update(old => ({ ...old, stacks: old.stacks.filter(s => s.id !== x.id) })) }}>Delete</button></span></div>)}</Panel>}
      <Panel title={`Find a workflow (${hits.length})`}>
        <p>Build linked services step by step, or investigate an environment that is already broken. These use separate training resources.</p>
        <input className="search" aria-label="Search workflows" placeholder="Search services, tasks or slide page" value={query} onChange={e => setQuery(e.target.value)} />
        <div className="row">{CATEGORIES.map(c => <button key={c} aria-pressed={group === c} onClick={() => setGroup(c)}>{c}</button>)}</div>
      </Panel>
      {hits.map(({ f, i }) => <Panel key={i} title={f.name} actions={<><button className="primary" onClick={() => create(i, false)}>Build from scratch</button><button onClick={() => create(i, true)}>Investigate incident</button></>}><small>Slide {f.page} · {category(f.page)}</small><p>{f.goal}</p><p className="muted">{f.steps.map(s => s.name).join(' → ')}</p></Panel>)}
    </>
  )
}
function Workflow({ z, stage, onStage, onClose }: { z: Stack; stage: number; onStage: (n: number) => void; onClose: () => void }) {
  const f = scenarios[z.flow], s = f.steps[stage], r = z.resources[stage], up = z.resources[stage - 1], locked = stage > 0 && !up?.out, options = Object.entries(s.opts), type = liveType(s.name)
  const passed = z.resources.filter(x => x?.out).length, mark = (i: number) => (z.resources[i]?.out ? '✓ ' : z.resources[i]?.err ? '× ' : '')
  const read = (d: FormData): [string, string[]] => [text(d, 'name'), options.map((_, j) => text(d, 'opt' + j))]
  return (
    <>
      <button onClick={onClose}>← All workflows</button><h1>{f.name}</h1><p>{f.goal}</p>
      <Panel title={`${passed} of ${f.steps.length} operations verified`}><Meter n={passed} of={f.steps.length} /><div className="row stages">{f.steps.map((x, i) => <button key={i} aria-pressed={i === stage} onClick={() => onStage(i)}>{mark(i)}{i + 1}. {x.name}</button>)}</div></Panel>
      {stage === 0 ? <Panel title="Workload"><Form key={z.input} keep submit="Update input" onSubmit={d => edit(z.id, x => newInput(x, text(d, 'payload')))}><Field label="Test input"><input name="payload" defaultValue={z.input} /></Field></Form></Panel>
        : up?.out && <Panel title={`Input from ${f.steps[stage - 1].name}`}><pre className="code">{JSON.stringify(up.out, null, 2)}</pre></Panel>}
      <Panel title={`${stage + 1}. ${s.name}`}>
        <p>{s.task}</p>
        {locked ? <><Note>The result of an earlier step is missing or out of date.</Note><button className="primary" onClick={() => onStage(firstOpen(z))}>Open first incomplete step</button></>
          : <Form key={r?.rev ?? 0} keep submit={s.op} onSubmit={d => edit(z.id, x => configure(x, stage, ...read(d), true))}>
            <Field label="Resource name"><input name="name" defaultValue={r?.name ?? `lab-${z.id}-${stage + 1}`} /></Field>
            {options.map(([label, o], j) => <Field key={label} label={label}>{o.length > 1 ? <select name={'opt' + j} defaultValue={r?.config[j] ?? ''}><option value="">Select…</option>{[...new Set([...o, ...(r?.config[j] ? [r.config[j]] : [])])].map(v => <option key={v}>{v}</option>)}</select> : <input name={'opt' + j} defaultValue={r?.config[j] ?? ''} placeholder={/^\d+$/.test(o[0]) ? 'Whole number' : 'Enter value'} autoCapitalize="off" />}</Field>)}
          </Form>}
        {r?.out && <><p className="success" role="status">Succeeded · revision {r.rev}</p><pre className="code">{JSON.stringify(r.out, null, 2)}</pre>{stage + 1 < f.steps.length ? <button className="primary" onClick={() => onStage(stage + 1)}>Continue to {f.steps[stage + 1].name} →</button> : <p className="success">End-to-end test passed. Inject a fault to practise recovery.</p>}</>}
        {r?.err && <><p className="error" role="alert">{r.err}</p><p>Compare the settings with the input above. Change one field, then run it again.</p></>}
        <details><summary>Show configuration walkthrough</summary><ol>{options.map(([k, o]) => <li key={k}>{k} → <b>{o[0]}</b></li>)}</ol><p>{s.hint}</p><small>These settings assume the original workload.</small></details>
        {r && <div className="row"><button onClick={() => edit(z.id, x => injectFault(x, stage))}>Inject fault</button><button onClick={() => { if (confirm('Delete this resource and its dependent results?')) edit(z.id, x => discard(x, stage)) }}>Delete resource</button></div>}
      </Panel>
      {type && r?.out && <LiveControls z={z} stage={stage} type={type} />}
      <Panel title="Operation history">{z.history.length ? <ul className="events">{z.history.map((h, i) => <li key={i}>{h}</li>)}</ul> : null}</Panel>
    </>
  )
}
function LiveControls({ z, stage, type }: { z: Stack; stage: number; type: string }) {
  const r = z.resources[stage]!, p = livePanel(type, r), [values, setValues] = useState<Record<string, string>>({})
  const value = (id: string) => (values[id] ?? p.fields.find(f => f[0] === id)?.[2] ?? '').trim()
  return (
    <Panel title={`Live controls · ${scenarios[z.flow].steps[stage].name}`}>
      <p>{p.hint}</p><small>Separate experiment · time = {r.live?.time ?? 0}s</small>{r.live?.result && <p className="note" role="status">{r.live.result}</p>}
      {p.fields.map(([id, label, start]) => <Field key={id} label={label}><input value={values[id] ?? start} onChange={e => setValues({ ...values, [id]: e.target.value })} /></Field>)}
      <div className="row">{p.actions.map(([id, label]) => <button key={id} onClick={() => { edit(z.id, (x, t) => operate(t, x, stage, id, value)); setValues(({ handle: _, ...rest }) => rest) }}>{label}</button>)}</div>
      <pre className="code">{JSON.stringify(p.view, null, 2)}</pre>
    </Panel>
  )
}
