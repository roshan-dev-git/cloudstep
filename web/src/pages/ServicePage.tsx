import { useState, type ReactNode } from 'react'
import type { State } from '../model'
import { createItem, deleteItem, runAct, type Act, type FieldSpec, type Item, type Kind, type Out, type Row, type Service, type V } from '../svc/kit'
import { getCloud, notify, perform, run, useNow } from '../store'
import { Check, Drawer, Facts, Field, Form, Note, Options, Panel, Status, Table } from '../ui'

function Input({ f: spec, state, item }: { f: FieldSpec; state: State; item?: Item }) {
  const f = item && spec.from ? { ...spec, value: spec.from(item) } : spec
  const items = f.options?.(state, item) ?? []
  if (f.type === 'check') return <Check name={f.name} label={f.label} on={!!f.value} />
  if (f.type === 'multi') return <fieldset><legend>{f.label}</legend>{f.hint && <small>{f.hint}</small>}{items.length ? items.map(([v, label]) => <Check key={v} name={f.name} value={v} label={label} on={f.value === '*' || f.value?.split(',').includes(v)} />) : <p className="muted">None available yet.</p>}</fieldset>
  return (
    <Field label={f.label} hint={f.hint}>
      {f.type === 'select' ? <Options name={f.name} none={f.none} items={items} value={f.value} /> : f.type === 'area' ? <textarea name={f.name} rows={6} spellCheck={false} defaultValue={f.value} /> : <input name={f.name} type={f.type} step="any" defaultValue={f.value} />}
    </Field>
  )
}
const values = (d: FormData, fields: FieldSpec[]): V => Object.fromEntries(fields.map(f => [f.name, f.type === 'multi' ? d.getAll(f.name).join(',') : String(d.get(f.name) ?? '').trim()]))
const Rows = ({ rows, empty = 'Nothing yet.' }: { rows: Row[]; empty?: string }) => <Table head={Object.keys(rows[0] ?? {})} empty={empty} rows={rows.map((r, n) => ({ key: String(n), cells: Object.values(r).map(x => String(x)) }))} />
const actionName = (a: Act) => a.iam ?? a.label.split(' ').map(w => w[0].toUpperCase() + w.slice(1)).join('').replace(/[^A-Za-z0-9]/g, '')

export default function ServicePage({ state, service, page }: { state: State; service: Service; page: string }) {
  const kind: Kind = service.kinds.find(k => k.key === page) ?? service.kinds[0], now = useNow()
  const [picked, setPicked] = useState(''), [result, setResult] = useState<{ id: string; label: string; out: Out }>()
  const list = state.items.filter(i => i.kind === kind.key), item = list.find(i => i.id === picked) ?? list[list.length - 1]
  const facts = (i: Item) => (kind.facts?.(i, state, now) ?? []).map(([k, v]): [string, ReactNode] => [k, v === undefined || v === '' ? '' : String(v)])
  function act(a: Act, v: V): string {
    if (!item) return ''
    let out: Out | undefined
    const error = run(s => { const r = runAct(s, item.id, a, v); out = r.out; return r.state }, `${service.prefix}:${actionName(a)}`)
    if (!error) { setResult(out === undefined ? undefined : { id: item.id, label: a.label, out }); if (out === undefined) notify(a.label + ': done.') }
    return error
  }
  const acts = (kind.acts ?? []).filter(a => item && (!a.when || a.when(item, state)))
  const buttons = acts.filter(a => !a.fields?.length), forms = acts.filter(a => a.fields?.length)
  const columns = list[0] ? facts(list[0]).slice(0, 3).map(([k]) => k) : []
  return (
    <>
      <h1>{service.name} · {kind.many}</h1>
      <Panel title={`${kind.many} (${list.length})`}>
        <p>{kind.about}</p>
        <Table head={['Name', 'State', ...columns]} empty={`No ${kind.many.toLowerCase()} yet. Create one below.`} rows={list.map(i => ({ key: i.id, selected: i === item, onClick: () => { setPicked(i.id); setResult(undefined) }, cells: [<button className="link">{i.name}</button>, <Status value={i.state} />, ...facts(i).slice(0, 3).map(([, v]) => v || '–')] }))} />
      </Panel>
      {item && <Panel title={item.name} actions={<>
        {buttons.map(a => <button key={a.label} disabled={item.state === 'creating' || item.state === 'deleting'} onClick={() => { if (a.danger && !confirm(a.danger)) return; const e = act(a, {}); if (e) notify(e, true) }}>{a.label}</button>)}
        <button onClick={() => { if (confirm(`Delete ${item.name}?`)) { perform(`${item.name} deleted.`, s => deleteItem(s, item.id), `${service.prefix}:Delete${kind.one.replace(/[^A-Za-z0-9]/g, '')}`); setResult(undefined) } }}>Delete</button></>}>
        <Facts items={[['ID', item.id], ...facts(item)]} />
        {(kind.tables?.(item, state, now) ?? []).map(([title, rows, empty]) => <div key={title}><h3>{title}</h3><Rows rows={rows} empty={empty} /></div>)}
        {result?.id === item.id && <div className="path result" role="status"><h3>Result: {result.label}</h3>{typeof result.out === 'string' ? <pre className="code">{result.out}</pre> : <Rows rows={result.out} empty="No results." />}</div>}
        {item.state === 'deleting' ? <p className="muted">Deleting. Servers must stop before their network goes away.</p> : item.state === 'creating' ? <p className="muted">Creating. This takes a few seconds here and longer in AWS.</p> : forms.map((a, n) => (
          <details key={item.id + a.label} className="act" open={n === 0}><summary>{a.label}</summary>
            <Form keep submit={a.label} onSubmit={d => act(a, values(d, a.fields!))}>{a.fields!.map(f => <Input key={f.name} f={f} state={state} item={item} />)}</Form>
          </details>))}
        {!!item.logs.length && <details className="act"><summary>Activity ({item.logs.length})</summary><ul className="events">{item.logs.map((l, n) => <li key={n}>{l}</li>)}</ul></details>}
      </Panel>}
      <Drawer key={kind.key + (list.length ? 1 : 0)} title={'Create ' + kind.one.toLowerCase()} open={!list.length}>
        <Form keep submit={'Create ' + kind.one.toLowerCase()} onSubmit={d => { const e = run(s => createItem(s, kind, values(d, [NAME(kind), ...(kind.fields ?? [])])), `${service.prefix}:Create${kind.one.replace(/[^A-Za-z0-9]/g, '')}`); if (!e) { setPicked(getCloud().items.at(-1)?.id ?? ''); setResult(undefined); notify(kind.one + ' created.') } return e }}>
          {[NAME(kind), ...(kind.fields ?? [])].map(f => <Input key={f.name} f={f} state={state} />)}
        </Form>
      </Drawer>
      {service.notBuilt && <Note>Not built here: {service.notBuilt}</Note>}
    </>
  )
}
const NAME = (k: Kind): FieldSpec => ({ name: 'name', label: 'Name', type: 'text', value: k.seed ?? 'my-' + k.one.toLowerCase().replace(/[^a-z0-9]+/g, '-') })
