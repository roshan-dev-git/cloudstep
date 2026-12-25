import { useState } from 'react'
import type { State } from '../model'
import { aliasTargets, setDnssec, CLIENTS, LOCATIONS, REGIONS, ROUTING, checkHealthy, createHealthCheck, createRecord, createZone, deleteHealthCheck, deleteRecord, deleteZone, editRecord, resolve, setEndpoint, type Answer, type RecordType, type Routing } from '../sim/dns'
import { perform, run, useNow } from '../store'
import { Check, Drawer, Field, Form, Note, Options, Panel, Status, Table, all, num, text } from '../ui'

export default function Route53({ state, page }: { state: State; page: string }) {
  return page === 'health' ? <Health state={state} /> : page === 'test' ? <Test state={state} /> : <Zones state={state} />
}
const list = (o: Record<string, string>) => Object.entries(o)

function KeyField({ routing }: { routing: Routing }) {
  if (routing === 'weighted') return <Field label="Weight" hint="Share = this weight ÷ the sum of all weights. 0 sends no traffic."><input name="key" type="number" defaultValue="50" /></Field>
  if (routing === 'latency') return <Field label="Region of the resource"><Options name="key" items={REGIONS.map(r => [r, r])} /></Field>
  if (routing === 'failover') return <Field label="Failover record type"><Options name="key" items={[['PRIMARY', 'Primary'], ['SECONDARY', 'Secondary']]} /></Field>
  if (routing === 'geolocation') return <Field label="Location of the user"><Options name="key" items={list(LOCATIONS)} /></Field>
  if (routing === 'ip') return <Field label="Client CIDR block" hint="Use * for the default."><input name="key" defaultValue="203.0.113.0/24" /></Field>
  return <input type="hidden" name="key" value="" />
}

function Zones({ state }: { state: State }) {
  const [selected, setSelected] = useState(''), [routing, setRouting] = useState<Routing>('simple'), [alias, setAlias] = useState(false), [editing, setEditing] = useState('')
  const z = state.zones.find(x => x.id === selected) ?? state.zones[0], records = state.records.filter(r => r.zoneId === z?.id), edit = records.find(r => r.id === editing)
  const lines = (d: FormData) => text(d, 'values').split('\n').map(v => v.trim()).filter(Boolean)
  return (
    <>
      <h1>Hosted zones</h1>
      <Panel title={`Hosted zones (${state.zones.length})`}>
        <Table head={['Domain name', 'Type', 'Records', 'Zone ID', 'Actions']} empty="No hosted zones." rows={state.zones.map(x => ({ key: x.id, selected: x === z, onClick: () => setSelected(x.id), cells: [<button className="link">{x.name}</button>, x.isPrivate ? 'Private' : 'Public', state.records.filter(r => r.zoneId === x.id).length, x.id, <button onClick={e => { e.stopPropagation(); if (confirm(`Delete ${x.name}?`)) perform('Hosted zone deleted.', s => deleteZone(s, x.id), 'route53:DeleteHostedZone') }}>Delete</button>] }))} />
      </Panel>
      {z && <Panel title={`Records: ${z.name}`}>
        {!z.isPrivate && <p>DNSSEC signing: <b>{z.dnssec ? 'On' : 'Off'}</b> <button onClick={() => perform(z.dnssec ? 'Signing is off.' : 'Signing is on. Add the DS record at the registrar to finish the chain of trust.', s => setDnssec(s, z.id, !z.dnssec), 'route53:EnableHostedZoneDNSSEC')}>{z.dnssec ? 'Turn off' : 'Turn on'}</button></p>}
        {z.isPrivate && <p>Answers only inside {z.vpcIds.map(id => state.vpcs.find(v => v.id === id)?.name ?? id).join(', ')}.</p>}
        <Table head={['Record name', 'Type', 'Routing', 'Value', 'TTL', 'Health', 'Actions']} empty="" rows={records.map(r => ({ key: r.id, cells: [r.name, r.type, ROUTING[r.routing] + (r.key ? ' · ' + (r.routing === 'geolocation' ? LOCATIONS[r.key] : r.key) : ''), r.alias ? 'Alias to ' + (state.loadBalancers.find(l => l.id === r.alias)?.name ?? aliasTargets(state).find(x => x[0] === r.alias)?.[1] ?? 'a deleted resource') : r.values.join(', '), r.alias ? '–' : r.ttl, r.healthCheckId ? <Status value={checkHealthy(state, r.healthCheckId) ? 'healthy' : 'unhealthy'} /> : '–',
          r.type === 'NS' ? '–' : <span className="row">{!r.alias && <button onClick={() => setEditing(r.id)}>Edit</button>}<button onClick={() => { if (confirm(`Delete ${r.name} ${r.type}?`)) perform('Record deleted.', s => deleteRecord(s, r.id), 'route53:ChangeResourceRecordSets') }}>Delete</button></span>] }))} />
        {edit && <div className="sub"><h3>Edit {edit.name} {edit.type}</h3><Form key={edit.id} submit="Save record" onSubmit={d => { const e = run(s => editRecord(s, edit.id, lines(d), num(d, 'ttl')), 'route53:ChangeResourceRecordSets'); if (!e) setEditing(''); return e }}><Field label="Value"><textarea name="values" rows={2} defaultValue={edit.values.join('\n')} /></Field><Field label="TTL (seconds)"><input name="ttl" type="number" defaultValue={edit.ttl} /></Field></Form></div>}
        <details open={records.length < 2}><summary>Create record</summary>
          <Form keep submit="Create record" onSubmit={d => run(s => createRecord(s, { zoneId: z.id, sub: text(d, 'sub'), type: text(d, 'type') as RecordType, values: lines(d), alias: alias ? text(d, 'alias') || 'none' : undefined, ttl: alias ? 0 : num(d, 'ttl'), routing, key: text(d, 'key'), healthCheckId: text(d, 'health') || undefined }), 'route53:ChangeResourceRecordSets')}>
            <Field label="Record name" hint={`Added before .${z.name}. Leave it empty for the zone apex.`}><input name="sub" placeholder="www" autoCapitalize="off" /></Field>
            <Field label="Record type"><Options name="type" items={['A', 'AAAA', 'CNAME', 'MX', 'TXT'].map(t => [t, t])} /></Field>
            <label className="check"><input type="checkbox" checked={alias} onChange={e => setAlias(e.target.checked)} /> <span>Alias to an AWS resource</span></label>
            {alias ? <Field label="Alias target" hint="Free, works at the zone apex, and follows the resource when its addresses change. An EC2 host name cannot be a target."><Options name="alias" items={[...state.loadBalancers.map((l): [string, string] => [l.id, 'Load balancer: ' + l.name]), ...aliasTargets(state)]} /></Field> : <><Field label="Value" hint="One per line."><textarea name="values" rows={2} defaultValue="192.0.2.44" /></Field><Field label="TTL (seconds)"><input name="ttl" type="number" defaultValue="60" /></Field></>}
            <Field label="Routing policy"><select value={routing} onChange={e => setRouting(e.target.value as Routing)}>{list(ROUTING).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
            <KeyField key={routing} routing={routing} />
            {routing !== 'simple' && <Field label="Health check"><Options name="health" none="None" items={state.healthChecks.map(h => [h.id, h.name])} /></Field>}
          </Form></details>
      </Panel>}
      <Drawer title="Create hosted zone" open={!z}>
        <Form submit="Create hosted zone" onSubmit={d => run(s => createZone(s, text(d, 'name').toLowerCase(), all(d, 'vpc'), text(d, 'type') === 'private'), 'route53:CreateHostedZone')}>
          <Field label="Domain name"><input name="name" defaultValue="example.com" autoCapitalize="off" /></Field><Field label="Type"><Options name="type" items={[['public', 'Public hosted zone'], ['private', 'Private hosted zone']]} /></Field>
          <fieldset><legend>VPCs for a private zone</legend>{state.vpcs.length ? state.vpcs.map(v => <Check key={v.id} name="vpc" value={v.id} label={v.name} />) : <p className="muted">No VPCs yet.</p>}</fieldset><br />
        </Form>
      </Drawer>
      <Note>Geoproximity routing and Resolver endpoints are in <a href="#/resolver">Route 53 extras</a>. Register a domain, or connect one from another registrar, in <a href="#/resolver/domain-name">Registered domains</a>.</Note>
    </>
  )
}

function Health({ state }: { state: State }) {
  const [kind, setKind] = useState<'endpoint' | 'calculated' | 'alarm'>('endpoint')
  return (
    <>
      <h1>Health checks</h1>
      <Panel title={`Health checks (${state.healthChecks.length})`}>
        <Table head={['Name', 'Monitors', 'Status', 'Actions']} empty="No health checks." rows={state.healthChecks.map(h => ({ key: h.id, cells: [h.name, h.kind === 'endpoint' ? h.target : h.kind === 'alarm' ? 'Alarm ' + (state.items.find(i => i.id === h.target)?.name ?? 'deleted') : `${h.threshold} of ${h.children.map(c => state.healthChecks.find(x => x.id === c)?.name).join(', ')}`, <Status value={checkHealthy(state, h.id) ? 'healthy' : 'unhealthy'} />,
          <span className="row">{h.kind === 'endpoint' && <button onClick={() => perform(h.up ? 'Endpoint is now failing.' : 'Endpoint has recovered.', s => setEndpoint(s, h.id, !h.up))}>{h.up ? 'Simulate failure' : 'Recover'}</button>}<button onClick={() => perform('Health check deleted.', s => deleteHealthCheck(s, h.id), 'route53:DeleteHealthCheck')}>Delete</button></span>] }))} />
      </Panel>
      <Panel title="Create health check">
        <Form keep submit="Create health check" onSubmit={d => run(s => createHealthCheck(s, { name: text(d, 'name'), kind, target: text(d, 'target'), children: all(d, 'child'), threshold: kind === 'calculated' ? num(d, 'threshold') : 0 }), 'route53:CreateHealthCheck')}>
          <Field label="What to monitor"><select value={kind} onChange={e => setKind(e.target.value as typeof kind)}><option value="endpoint">Endpoint</option><option value="calculated">Status of other health checks</option><option value="alarm">State of a CloudWatch alarm, for private resources</option></select></Field>
          <Field label="Name"><input name="name" defaultValue="web-primary" /></Field>
          {kind === 'endpoint' ? <Field label="IP address or domain"><input name="target" defaultValue="192.0.2.44" /></Field> : kind === 'alarm' ? <Field label="CloudWatch alarm" hint="The checkers cannot reach a private address, so they watch an alarm instead."><Options name="target" items={state.items.filter(i => i.kind === 'alarm').map(i => [i.id, i.name])} /></Field> : <><fieldset><legend>Health checks to combine</legend>{state.healthChecks.map(h => <Check key={h.id} name="child" value={h.id} label={h.name} />)}</fieldset><br /><Field label="Healthy when at least this many pass"><input name="threshold" type="number" defaultValue="1" /></Field></>}
        </Form>
        <Note>Status changes at once here. AWS checks every 30 seconds and needs 3 failures in a row.</Note>
      </Panel>
    </>
  )
}

interface Cached { answer: Answer; until: number }
/** The resolver cache lives outside the component so it survives moving between pages, like a real resolver. */
const cache = new Map<string, Cached>()
function Test({ state }: { state: State }) {
  const now = useNow()
  const [log, setLog] = useState<{ at: number; name: string; from: string; answer: Answer; hit: boolean; left: number }[]>([]), [spread, setSpread] = useState<[string, number][]>()
  function ask(d: FormData) {
    const name = text(d, 'name').toLowerCase(), type = text(d, 'type') as RecordType, index = num(d, 'client'), vpcId = text(d, 'vpc') || undefined, at = Date.now(), key = [name, type, index, vpcId].join('|')
    if (!name) return 'Enter a name.'
    setSpread(undefined)
    if (d.has('many')) {
      const counts = new Map<string, number>()
      for (let i = 0; i < 1000; i++) { const v = resolve(state, name, type, { index, vpcId }, at).values.join(', ') || 'No answer'; counts.set(v, (counts.get(v) ?? 0) + 1) }
      setSpread([...counts]); return ''
    }
    const old = cache.get(key), hit = !!old && old.until > at, answer = hit ? old.answer : resolve(state, name, type, { index, vpcId }, at)
    if (!hit && answer.values.length) cache.set(key, { answer, until: at + answer.ttl * 1000 })
    setLog([{ at, name, from: CLIENTS[index].name, answer, hit, left: hit ? Math.ceil((old.until - at) / 1000) : answer.ttl }, ...log].slice(0, 12))
    return ''
  }
  return (
    <>
      <h1>Test DNS answers</h1>
      <Panel title="Query" actions={<button onClick={() => cache.clear()}>Clear resolver cache</button>}>
        <Form keep submit="Resolve" onSubmit={ask}>
          <Field label="Name"><input name="name" autoCapitalize="off" defaultValue={state.zones[0] ? 'www.' + state.zones[0].name : 'www.example.com'} /></Field><Field label="Type"><Options name="type" items={['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS'].map(t => [t, t])} /></Field>
          <Field label="Client location"><Options name="client" items={CLIENTS.map((c, i) => [String(i), `${c.name} · ${c.ip}`])} /></Field><Field label="Network"><Options name="vpc" none="Public internet" items={state.vpcs.map(v => [v.id, 'Inside ' + v.name])} /></Field>
          <Check name="many" label="Send 1,000 queries without a cache, to see how weights split traffic" />
        </Form>
      </Panel>
      {spread && <Panel title="1,000 queries"><Table head={['Answer', 'Share']} empty="" rows={spread.map(([v, n]) => ({ key: v, cells: [v, (n / 10).toFixed(1) + '%'] }))} /></Panel>}
      {log.length > 0 && <Panel title="Answers">{log.map(x => <div className="sub" key={x.at}><b>{x.name}</b> <small>from {x.from} · {new Date(x.at).toLocaleTimeString()}</small><p>{x.answer.values.join(', ') || 'No answer'}</p><p className="muted">{x.hit ? `From the resolver cache, ${x.left} seconds left when asked.` : x.answer.note + (x.answer.values.length ? ` TTL ${x.answer.ttl} seconds.` : '')} {x.answer.values.length > 0 && x.at + x.left * 1000 < now && 'The TTL has ended.'}</p></div>)}</Panel>}
    </>
  )
}
