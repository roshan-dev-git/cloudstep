import { useState, type FormEvent, type ReactNode } from 'react'

export const Panel = ({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) => (
  <section className="panel"><header><h2>{title}</h2><div className="actions">{actions}</div></header>{children}</section>
)
export const Field = ({ label, children }: { label: string; children: ReactNode }) => <label className="field"><span>{label}</span>{children}</label>
export const Facts = ({ items }: { items: [string, ReactNode][] }) => (
  <dl className="facts">{items.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v || '–'}</dd></div>)}</dl>
)
export function Table({ head, rows, empty }: { head: string[]; rows: { key: string; cells: ReactNode[]; selected?: boolean; onClick?: () => void }[]; empty: string }) {
  if (!rows.length) return <p className="muted">{empty}</p>
  // On narrow screens each row becomes a card; data-label supplies the column name.
  return (
    <table><thead><tr>{head.map(h => <th key={h}>{h}</th>)}</tr></thead>
      <tbody>{rows.map(r => <tr key={r.key} className={r.selected ? 'sel' : ''} onClick={r.onClick}>{r.cells.map((c, i) => <td key={i} data-label={head[i]}>{c}</td>)}</tr>)}</tbody></table>
  )
}
/** A form that shows the error returned by its submit handler. */
export function Form({ submit, onSubmit, children }: { submit: string; onSubmit: (data: FormData) => string; children: ReactNode }) {
  const [error, setError] = useState('')
  const handle = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); setError(onSubmit(new FormData(e.currentTarget))) }
  return <form onSubmit={handle}>{children}{error && <p className="error" role="alert">{error}</p>}<button className="primary">{submit}</button></form>
}
export const go = (path: string) => { location.hash = '#/' + path }
