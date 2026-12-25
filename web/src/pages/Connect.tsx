import { useEffect, useReducer, useRef, useState, type KeyboardEvent } from 'react'
import type { State } from '../model'
import { connectProblem, openSession, userOf, type Method, type Session } from '../sim/guest'
import { prompt, submit, type Host } from '../sim/shell'
import { getCloud, setCloud } from '../store'
import { Facts, Note, Panel, Tabs, go } from '../ui'

const host: Host = { get: getCloud, set: setCloud, confirm: q => confirm(q) }
const TABS = ['EC2 Instance Connect', 'Session Manager', 'SSH client'] as const
const METHODS: Record<(typeof TABS)[number], Method> = { 'EC2 Instance Connect': 'connect', 'Session Manager': 'session-manager', 'SSH client': 'ssh' }

/** A terminal bound to one session. Lines to try can be tapped, which helps on phones. */
function Terminal({ session, tries }: { session: Session; tries: string[] }) {
  const [, paint] = useReducer((n: number) => n + 1, 0), [line, setLine] = useState(''), [back, setBack] = useState(0)
  const past = useRef<string[]>([]), input = useRef<HTMLInputElement>(null), box = useRef<HTMLDivElement>(null)
  const { term } = session, lines = term.lines
  useEffect(() => { box.current?.scrollTo(0, box.current.scrollHeight) }, [lines])
  function enter(text: string) {
    if (!text.trim()) return
    past.current.push(text); setBack(0); setLine('')
    submit(session.term, session.host, text.trim()); paint(); input.current?.focus({ preventScroll: true })
  }
  function key(e: KeyboardEvent) {
    if (e.key === 'Enter') { e.preventDefault(); enter(line) }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); const n = Math.max(0, Math.min(past.current.length, back + (e.key === 'ArrowUp' ? 1 : -1))); setBack(n); setLine(n ? past.current[past.current.length - n] : '') }
  }
  return (
    <>
      <div className="terminal" ref={box} onClick={() => { if (!getSelection()?.toString()) input.current?.focus() }}>
        <div role="log">{lines.map(([body, kind], i) => <pre key={i} className={kind}>{body.replace(/\n$/, '')}</pre>)}</div>
        <div className="line"><span className="prompt">{prompt(term)}</span><input ref={input} aria-label="Terminal command" spellCheck={false} autoCapitalize="off" autoComplete="off" autoCorrect="off" enterKeyHint="go" value={line} onChange={e => setLine(e.target.value)} onKeyDown={key} /></div>
      </div>
      <h3>Commands to try</h3><div className="row tries">{tries.map(t => <button key={t} onClick={() => enter(t)}>{t}</button>)}</div>
    </>
  )
}

export default function Connect({ state, id }: { state: State; id: string }) {
  const [tab, setTab] = useState<(typeof TABS)[number]>(TABS[0]), [open, setOpen] = useState<{ tab: string; session: Session }>(), [error, setError] = useState('')
  const i = state.instances.find(x => x.id === id), choices = state.instances.filter(x => x.state !== 'terminated')
  if (!i) return (
    <>
      <h1>Connect to an instance</h1>
      <Panel title="Choose an instance">{choices.length ? <div className="tiles">{choices.map(x => <button key={x.id} onClick={() => go('ec2/connect/' + x.id)}><b>{x.name}</b><small>{x.id} · {x.state}</small></button>)}</div> : <p className="muted">No instances. <a href="#/ec2/launch">Launch one</a> first.</p>}</Panel>
    </>
  )
  const user = userOf(state, i), key = i.key ?? 'key', address = i.publicIp ?? i.privateIp, method = METHODS[tab]
  const start = () => { const problem = method === 'ssh' ? '' : connectProblem(state, i.id, method); setError(problem); if (!problem) setOpen({ tab, session: openSession(host, method === 'ssh' ? '' : i.id) }) }
  const pick = (t: (typeof TABS)[number]) => { setTab(t); setError('') }
  const inside = ['sudo yum install -y httpd', 'sudo systemctl start httpd', 'sudo systemctl enable httpd', 'curl localhost', 'lsblk', 'uptime', 'aws iam list-users', 'stress --cpu 2 --timeout 120']
  return (
    <>
      <h1>Connect to {i.name}</h1>
      <Panel title="Connection method" actions={<button onClick={() => go('ec2/connect')}>Other instance</button>}>
        <Tabs tabs={TABS} value={tab} onChange={pick} />
        <Facts items={[['Instance ID', i.id], ['State', i.impaired ? 'running, status checks failed' : i.state], ['Public IPv4', i.publicIp], ['Private IPv4', i.privateIp], ['User name', user], ['Key pair', i.key]]} />
        {tab === 'EC2 Instance Connect' && <Note>AWS pushes a temporary key to the instance and opens a session in the browser, so you do not need your key file. Port 22 must still be open.</Note>}
        {tab === 'Session Manager' && <Note>No key pair, no public address and no inbound rule. It needs an IAM role with AmazonSSMManagedInstanceCore and a way out on port 443.</Note>}
        {tab === 'SSH client' && <><p>Use these commands on Mac, Linux or Windows 10 and later. Older Windows versions use PuTTY with a .ppk key.</p>
          <ol><li><code>chmod 400 {key}.pem</code></li><li><code>ssh -i {key}.pem {user}@{address}</code></li></ol></>}
        {error && <p className="error" role="alert">{error}</p>}
        <p><button className="primary" onClick={start}>{tab === 'SSH client' ? 'Open a terminal on your computer' : 'Connect'}</button></p>
      </Panel>
      {open?.tab === tab && <Panel title="Terminal" actions={<button onClick={() => setOpen(undefined)}>Close</button>}><Terminal session={open.session} tries={method === 'ssh' ? [`ls`, `ssh -i ${key}.pem ${user}@${address}`, `chmod 400 ${key}.pem`, 'exit'] : inside} /></Panel>}
    </>
  )
}
