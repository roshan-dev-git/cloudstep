import { useEffect, useReducer, useRef, useState, type KeyboardEvent } from 'react'
import { getCloud, setCloud, useCloud } from './store'
import { LABS, REGION, baseName, complete, newTerm, pathOf, prompt, readFile, say, submit, writeFile, type Host, type Term } from './sim/shell'
import { download } from './ui'

const host: Host = { get: getCloud, set: setCloud, confirm: q => confirm(q) }
// Kept outside the component so minimizing the panel does not end the sessions.
const sessions: Term[] = [newTerm()]

export default function CloudShell({ onClose }: { onClose: () => void }) {
  const { shell } = useCloud()
  const [, paint] = useReducer((n: number) => n + 1, 0)
  const [active, setActive] = useState(0)
  const [line, setLine] = useState('')
  const [index, setIndex] = useState(shell.history.length)
  const [practice, setPractice] = useState(false)
  const [lab, setLab] = useState(Object.keys(LABS)[0])
  const [height, setHeight] = useState('')
  const input = useRef<HTMLInputElement>(null), scroll = useRef<HTMLElement>(null), upload = useRef<HTMLInputElement>(null), draft = useRef('')
  const t = sessions[Math.min(active, sessions.length - 1)], lines = t.lines
  useEffect(() => { input.current?.focus({ preventScroll: true }) }, [active])
  useEffect(() => { scroll.current?.scrollTo(0, scroll.current.scrollHeight) }, [lines, active])

  const open = (n: number) => { setActive(n); setLine(''); setIndex(getCloud().shell.history.length) }
  function enter() {
    const text = line.trim()
    setLine(''); draft.current = ''
    if (!text) return
    submit(t, host, text)
    setIndex(getCloud().shell.history.length); paint()
  }
  function key(e: KeyboardEvent) {
    if (e.key === 'Enter') { e.preventDefault(); enter() }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      const h = shell.history, next = Math.max(0, Math.min(h.length, index + (e.key === 'ArrowUp' ? -1 : 1)))
      if (index === h.length) draft.current = line
      setIndex(next); setLine(h[next] ?? draft.current)
    } else if (e.ctrlKey && e.key === 'l') { e.preventDefault(); t.lines = []; paint() }
    else if (e.ctrlKey && e.key === 'c' && !getSelection()?.toString()) { e.preventDefault(); say(t, `${prompt(t)} ${line}^C`); t.code = 130; setLine(''); paint() }
    else if (e.key === 'Tab' && !e.shiftKey && line) {
      e.preventDefault()
      const r = complete(t, host, line)
      setLine(r.line)
      if (r.choices.length) { say(t, r.choices.join('  '), 'note'); paint() }
    }
  }
  function action(name: string) {
    if (name === 'Upload file') upload.current?.click()
    if (name === 'Download file') {
      const file = window.prompt('File path in CloudShell home')
      if (file) try { const k = pathOf(t, file); download(baseName(k), readFile(host, k)) } catch (e) { say(t, (e as Error).message, 'bad') }
    }
    if (name === 'Restart session') { sessions[sessions.indexOf(t)] = newTerm(); setLine('') }
    if (name === 'Clear screen') t.lines = []
    paint()
  }
  async function receive(file?: File) {
    if (!file) return
    try {
      if (file.size > 200000) throw new Error('Use a text file under 200 KB')
      const k = pathOf(t, file.name), body = await file.text()
      if (body.includes('\0')) throw new Error('Text files only')
      if (Object.hasOwn(getCloud().shell.files, k) && !confirm(`Replace ${k}?`)) return
      writeFile(host, k, body); say(t, 'Uploaded ' + k)
    } catch (e) { say(t, (e as Error).message, 'bad') }
    paint()
  }

  return (
    <section className="shell" aria-label="CloudShell" style={height ? { height } : undefined}>
      <div className="drag" onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)} onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setHeight(Math.max(200, innerHeight - e.clientY) + 'px') }} />
      <header>
        <strong>CloudShell</strong><small>Asia Pacific (Mumbai)</small><i />
        <select aria-label="CloudShell actions" value="" onChange={e => action(e.target.value)}><option value="">Actions</option>{['Upload file', 'Download file', 'Restart session', 'Clear screen'].map(x => <option key={x}>{x}</option>)}</select>
        <input ref={upload} type="file" hidden onChange={e => { receive(e.target.files?.[0]); e.target.value = '' }} />
        <button aria-pressed={practice} onClick={() => setPractice(!practice)}>Practice</button>
        <button aria-label="Toggle full screen" onClick={() => setHeight(height === '100dvh' ? '' : '100dvh')}>⛶</button>
        <button aria-label="Minimize CloudShell" onClick={onClose}>—</button>
      </header>
      <div className="shell-tabs" role="tablist">
        {sessions.map((s, i) => <span key={i}><button role="tab" aria-selected={s === t} onClick={() => open(i)}>{REGION} · Bash {i + 1}</button>{sessions.length > 1 && <button aria-label={`Close tab ${i + 1}`} onClick={() => { sessions.splice(i, 1); open(Math.max(0, i <= active ? active - 1 : active)); paint() }}>×</button>}</span>)}
        {sessions.length < 5 && <button onClick={() => { sessions.push(newTerm()); open(sessions.length - 1) }}>＋ New tab</button>}
      </div>
      <div className="shell-body">
        <article ref={scroll} onClick={() => { if (!getSelection()?.toString()) input.current?.focus() }}>
          <div role="log">{lines.map(([body, kind], i) => <pre key={i} className={kind}>{body.replace(/\n$/, '')}</pre>)}</div>
          <div className="line"><span className="prompt">{prompt(t)}</span><input ref={input} aria-label="CloudShell command" spellCheck={false} autoCapitalize="off" autoComplete="off" autoCorrect="off" enterKeyHint="go" value={line} onChange={e => setLine(e.target.value)} onKeyDown={key} /></div>
        </article>
        {practice && <aside>
          <strong>CloudShell practice</strong><p>Choose a command, then press Enter. Green marks a successful run.</p>
          <select aria-label="Practice lab" value={lab} onChange={e => setLab(e.target.value)}>{Object.keys(LABS).map(l => <option key={l}>{l}</option>)}</select>
          {lab.startsWith('Launch') && <p>Complete Build a network first. This uses the latest subnet and security group. ami-lab-linux is a simulator image.</p>}
          {LABS[lab].map(c => <button key={c} className={shell.done.includes(c) ? 'cmd done' : 'cmd'} onClick={() => { setLine(c); input.current?.focus() }}>{c}</button>)}
          <button onClick={() => { const s = getCloud(); setCloud({ ...s, shell: { ...s.shell, done: [] } }) }}>Reset checkmarks</button>
        </aside>}
      </div>
      <footer><b>● Connected</b> Local simulator · No live AWS calls · Files and history are saved in this browser</footer>
    </section>
  )
}
