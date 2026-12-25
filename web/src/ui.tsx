import { useState, type FormEvent, type ReactNode } from 'react'

export const Panel = ({ title, actions, children }: { title: ReactNode; actions?: ReactNode; children: ReactNode }) => (
  <section className="panel"><header><h2>{title}</h2><div className="actions">{actions}</div></header>{children}</section>
)
/** A creation form that stays closed until it is needed. */
export const Drawer = ({ title, open, children }: { title: string; open?: boolean; children: ReactNode }) => <details className="panel drawer" open={open}><summary>{title}</summary>{children}</details>
export const Field = ({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) => <label className="field"><span>{label}</span>{hint && <small>{hint}</small>}{children}</label>
export const Facts = ({ items }: { items: [string, ReactNode][] }) => (
  <dl className="facts">{items.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v || '–'}</dd></div>)}</dl>
)
export function Table({ head, rows, empty }: { head: string[]; rows: { key: string; cells: ReactNode[]; selected?: boolean; onClick?: () => void }[]; empty: string }) {
  if (!rows.length) return <p className="muted">{empty}</p>
  // On narrow screens each row becomes a card; data-label supplies the column name.
  return (
    <div className="scroll"><table><thead><tr>{head.map(h => <th key={h}>{h}</th>)}</tr></thead>
      <tbody>{rows.map(r => <tr key={r.key} className={r.selected ? 'sel' : r.onClick ? 'pick' : undefined} onClick={r.onClick}>{r.cells.map((c, i) => <td key={i} data-label={head[i]}>{c}</td>)}</tr>)}</tbody></table></div>
  )
}
/** A form that shows the error returned by its submit handler and clears itself after success. */
export function Form({ submit, onSubmit, children, keep }: { submit: string; onSubmit: (data: FormData) => string; children: ReactNode; keep?: boolean }) {
  const [error, setError] = useState('')
  const handle = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget, result = onSubmit(new FormData(form))
    setError(result)
    if (!result && !keep) form.reset()
  }
  return <form onSubmit={handle}>{children}{error && <p className="error" role="alert">{error}</p>}<button className="primary">{submit}</button></form>
}
export const go = (path: string) => { location.hash = '#/' + path }
export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: readonly T[]; value: T; onChange: (t: T) => void }) {
  return <div className="tabs" role="tablist">{tabs.map(t => <button type="button" key={t} role="tab" aria-selected={t === value} onClick={() => onChange(t)}>{t}</button>)}</div>
}
const GOOD = ['running', 'available', 'in-use', 'completed', 'active', 'healthy', 'standard'], IDLE = ['stopped', 'terminated', 'unused', 'archive', 'inactive', 'draining'], BAD = ['unhealthy', 'failed']
export const Status = ({ value }: { value: string }) => <span className={'st ' + (GOOD.includes(value) ? 'ok' : BAD.includes(value) ? 'bad' : IDLE.includes(value) ? 'off' : 'wait')}>● {value}</span>
/** The Actions menu of a list. Each entry is [label, handler, disabled]. */
export function Actions({ label = 'Actions', items, disabled }: { label?: string; items: [string, () => void, boolean?][]; disabled?: boolean }) {
  return (
    <select aria-label={label} value="" disabled={disabled} onChange={e => items[Number(e.target.value)][1]()}>
      <option value="">{label}</option>{items.map(([text, , off], i) => <option key={text} value={i} disabled={off}>{text}</option>)}
    </select>
  )
}
export const Check = ({ name, value, label, on, disabled }: { name: string; value?: string; label: ReactNode; on?: boolean; disabled?: boolean }) => <label className="check"><input type="checkbox" name={name} value={value ?? 'on'} defaultChecked={on} disabled={disabled} /> <span>{label}</span></label>
export const Options = ({ name, items, none, value }: { name: string; items: [string, string][]; none?: string; value?: string }) => (
  <select name={name} defaultValue={value}>{(none || !items.length) && <option value="">{none ?? 'None available'}</option>}{items.map(([v, text]) => <option key={v} value={v}>{text}</option>)}</select>
)
export const Note = ({ children }: { children: ReactNode }) => <p className="note">{children}</p>
export const text = (d: FormData, name: string) => String(d.get(name) ?? '').trim()
export const num = (d: FormData, name: string) => (text(d, name) === '' ? NaN : Number(text(d, name)))
export const all = (d: FormData, name: string) => d.getAll(name).map(String)
export function download(name: string, body: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([body], { type: 'text/plain' }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}
