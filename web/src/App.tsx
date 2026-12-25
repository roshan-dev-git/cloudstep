import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { LEARN, SERVICES } from './services'
import { can, clearErrors, clearFlashes, dismiss, notify, resetCloud, run, useClock, useCloud, useFlashes } from './store'
import { ACCOUNT, signOut, switchBack, switchRole, THIS_ACCOUNT } from './sim/iam'
import type { State } from './model'
import { go } from './ui'
import CloudShell from './CloudShell'
import Home from './pages/Home'
import SignIn from './pages/SignIn'
import Ec2 from './pages/Ec2'
import Launch from './pages/Launch'
import Connect from './pages/Connect'
import { Capacity, Fleets, Hosts, InstanceTypes, Interfaces, Placement, Purchasing, Spot } from './pages/Compute'
import { Images, KeyPairs, SecurityGroups, Snapshots, Volumes } from './pages/Storage'
import { AutoScaling, LoadBalancers, TargetGroups, Templates } from './pages/Balancing'
import Efs from './pages/Efs'
import S3 from './pages/S3'
import Vpc from './pages/Vpc'
import Rds from './pages/Rds'
import Route53 from './pages/Route53'
import Iam from './pages/Iam'
import ServicePage from './pages/ServicePage'
import { KIT } from './svc'

import Course from './pages/Course'

const Learn = lazy(() => import('./pages/Learn'))
const read = () => location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent)

const EC2_PAGES: Record<string, (p: { state: State }) => ReactNode> = { spot: Spot, fleets: Fleets, purchasing: Purchasing, hosts: Hosts, capacity: Capacity, 'placement-groups': Placement, 'network-interfaces': Interfaces, types: InstanceTypes }
function screen(state: State, page: string, arg = '', sub = ''): ReactNode {
  if (page === 'ec2') {
    if (Object.hasOwn(EC2_PAGES, arg)) { const Page = EC2_PAGES[arg]; return <Page state={state} /> }
    if (arg === 'connect') return <Connect key={sub} state={state} id={sub} />
    if (arg === 'launch') return <Launch state={state} preset={sub} />
    if (arg === 'volumes') return <Volumes state={state} />
    if (arg === 'snapshots') return <Snapshots state={state} />
    if (arg === 'amis') return <Images state={state} />
    if (arg === 'security-groups') return <SecurityGroups state={state} />
    if (arg === 'key-pairs') return <KeyPairs state={state} />
    if (arg === 'load-balancers') return <LoadBalancers state={state} />
    if (arg === 'target-groups') return <TargetGroups state={state} />
    if (arg === 'templates') return <Templates state={state} />
    if (arg === 'auto-scaling') return <AutoScaling state={state} />
    return <Ec2 state={state} />
  }
  if (page === 's3') return <S3 key={arg} state={state} bucket={arg} />
  if (page === 'efs') return <Efs state={state} />
  if (page === 'vpc') return <Vpc key={arg} state={state} page={arg} />
  if (page === 'rds') return <Rds key={arg} state={state} page={arg} />
  if (page === 'route53') return <Route53 key={arg} state={state} page={arg} />
  if (page === 'iam') return <Iam key={arg} state={state} page={arg} />
  const kit = KIT.find(x => x.key === page)
  if (kit) return <ServicePage key={page + arg} state={state} service={kit} page={arg} />
  return <Home state={state} />
}

function Search({ onPick }: { onPick: () => void }) {
  const [query, setQuery] = useState('')
  const entries = SERVICES.flatMap(s => s.pages.map(([path, label]) => ({ path: `${s.key}/${path}`, label, group: s.name, words: `${s.name} ${label} ${s.about}` })))
    .concat(LEARN.map(([path, label]) => ({ path: `learn/${path}`, label, group: 'Learning', words: 'learn ' + label })))
  const hits = query.trim() ? entries.filter(e => query.toLowerCase().split(/\s+/).every(w => e.words.toLowerCase().includes(w))).slice(0, 8) : []
  const open = (path: string) => { setQuery(''); onPick(); go(path) }
  return (
    <form className="find" role="search" onSubmit={e => { e.preventDefault(); if (hits[0]) open(hits[0].path) }}>
      <input aria-label="Search services and features" placeholder="Search services and features" value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => e.key === 'Escape' && setQuery('')} />
      {query.trim() && <div className="menu">{hits.length ? hits.map(h => <button type="button" key={h.path} onClick={() => open(h.path)}>{h.label}<small>{h.group}</small></button>) : <p>No match in the new console. The <a href="classic/">original app</a> has more services.</p>}</div>}
    </form>
  )
}

export default function App() {
  useClock()
  const state = useCloud(), flashes = useFlashes()
  const [path, setPath] = useState(read)
  const [open, setOpen] = useState<'' | 'nav' | 'services' | 'account'>('')
  const [shell, setShell] = useState(false)
  useEffect(() => {
    const change = () => { setPath(read()); setOpen(''); clearErrors(); scrollTo(0, 0) }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen('') }
    addEventListener('hashchange', change); addEventListener('keydown', escape)
    return () => { removeEventListener('hashchange', change); removeEventListener('keydown', escape) }
  }, [])
  const [page = '', arg = '', sub = ''] = path, who = state.session
  if (!who) return <><SignIn state={state} /><Flashes flashes={flashes} /></>
  const service = SERVICES.find(s => s.key === page), learn = page === 'learn'
  const pages = service?.pages ?? (learn ? LEARN : [])
  const current = pages.find(([p]) => p === arg) ?? pages[0]
  const toggle = (name: typeof open) => setOpen(open === name ? '' : name)
  // A single bucket has its own check, because a policy can allow one bucket without the bucket list.
  const allowed = !service || (page === 's3' && !!arg) || can(state, service.action)
  const roles = state.roles.filter(r => r.service === THIS_ACCOUNT)
  const person = who.kind === 'root' ? 'root' : who.kind === 'user' ? who.name : `${who.name}/${who.from}`

  return (
    <>
      <div className="top">
        <button className="icon burger" aria-label="Page menu" aria-expanded={open === 'nav'} onClick={() => toggle('nav')}>☰</button>
        <button className="brand" onClick={() => go('')}>Cloudstep <small>SIMULATOR</small></button>
        <button className="icon grid" aria-label="Services" aria-expanded={open === 'services'} onClick={() => toggle('services')}>⠿</button>
        <Search onPick={() => setOpen('')} />
        <button className="icon" aria-label="CloudShell" title="CloudShell" onClick={() => setShell(!shell)}>&gt;_</button>
        <span className="region">Asia Pacific (Mumbai)</span>
        <button className="icon who" aria-label="Account menu" aria-expanded={open === 'account'} onClick={() => toggle('account')}>{person} ▾</button>
        {open === 'services' && <div className="menu services">{[...new Set(SERVICES.map(s => s.group))].map(g => <div key={g}><h3>{g}</h3>{SERVICES.filter(s => s.group === g).map(s => <button key={s.key} onClick={() => { setOpen(''); go(s.key) }}>{s.name}<small>{s.about}</small></button>)}</div>)}
          <div><h3>Learning</h3>{LEARN.map(([p, label]) => <button key={p} onClick={() => { setOpen(''); go('learn/' + p) }}>{label}</button>)}<a href="classic/">Original app</a></div></div>}
        {open === 'account' && <div className="menu account">
          <p>Account ID: {ACCOUNT}<br />{who.kind === 'root' ? 'Root user' : who.kind === 'user' ? `IAM user: ${who.name}` : `Role: ${who.name} (from ${who.from})`}
            {who.kind !== 'root' && <><br />Session ends {new Date(who.expires).toLocaleTimeString()}{who.mfa ? ' · MFA used' : ''}</>}</p>
          {who.kind === 'role' && <button onClick={() => { run(switchBack); setOpen('') }}>Switch back to {who.from}</button>}
          {roles.filter(r => who.kind !== 'role' || r.name !== who.name).map(r => <button key={r.name} onClick={() => { const e = run(s => switchRole(s, r.name)); notify(e || `Switched to role ${r.name}.`, !!e); setOpen('') }}>Switch to role {r.name}</button>)}
          <button onClick={() => { if (confirm('Delete every simulated resource, user and shell file? Lab progress and the original app are kept.')) { resetCloud(); setOpen(''); notify('The practice account is empty again.') } }}>Reset practice account</button>
          <button onClick={() => { run(signOut); clearFlashes(); setOpen('') }}>Sign out</button>
        </div>}
      </div>
      {open && open !== 'nav' && <div className="shade" onClick={() => setOpen('')} />}
      <div className="layout">
        <nav className={open === 'nav' ? 'open' : ''} aria-label="Page menu">
          {pages.length ? <><strong>{service?.name ?? 'Learning'}</strong>{pages.map(([p, label]) => <a key={p} href={`#/${page}${p && '/' + p}`} className={current[0] === p ? 'on' : ''}>{label}</a>)}<hr /></> : null}
          <a href="#/" className={page === '' ? 'on' : ''}>Console Home</a>
          {!service && SERVICES.map(s => <a key={s.key} href={'#/' + s.key}>{s.name}</a>)}
          {!learn && <a href="#/learn">Labs and practice</a>}
          <a href="classic/">Original app</a>
        </nav>
        <main>
          {(service || learn) && <p className="crumbs"><a href={'#/' + page}>{service?.name ?? 'Learning'}</a> › {current[1]}</p>}
          <Flashes flashes={flashes} />
          {!allowed ? <section className="panel"><h1>Access denied</h1><p className="error" role="alert">You are not authorized to perform: {service!.action}. Ask an administrator for a policy that allows it, or switch to another role.</p></section>
            : learn && arg === 'course' ? <Course state={state} />
              : learn ? <Suspense fallback={<p>Loading…</p>}><Learn key={arg} page={arg} openShell={() => setShell(true)} /></Suspense> : screen(state, page, arg, sub)}
        </main>
      </div>
      <footer>Practice simulator. Not affiliated with AWS. Nothing here creates or charges real AWS resources.</footer>
      {shell && <CloudShell onClose={() => setShell(false)} />}
    </>
  )
}
const Flashes = ({ flashes }: { flashes: ReturnType<typeof useFlashes> }) => <div className="flashes" aria-live="polite">{flashes.map(f => <div key={f.id} className={f.bad ? 'error' : 'success'} role={f.bad ? 'alert' : 'status'}><span>{f.text}</span><button className="link" aria-label="Dismiss" onClick={() => dismiss(f.id)}>✕</button></div>)}</div>
