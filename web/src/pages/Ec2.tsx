import { useEffect, useState } from 'react'
import { CHECKS_MS, act, canDo, type Action, type Instance, type State } from '../model'
import { run } from '../store'
import { Facts, Panel, Table, go } from '../ui'

const TABS = ['Details', 'Status', 'Monitoring', 'Security', 'Networking'] as const
const ACTIONS: [Action, string][] = [['start', 'Start instance'], ['stop', 'Stop instance'], ['reboot', 'Reboot instance'], ['terminate', 'Terminate instance']]

const Badge = ({ i }: { i: Instance }) => <span className={'st ' + (i.state === 'running' ? 'ok' : i.state === 'stopped' || i.state === 'terminated' ? 'off' : 'wait')}>● {i.state}</span>
const checks = (i: Instance, now: number) => (i.state !== 'running' ? '–' : now - i.since < CHECKS_MS ? 'Initializing' : '3/3 passed')

function Chart({ title, seed, now }: { title: string; seed: number; now: number }) {
  const t = Math.floor(now / 5000)
  const points = Array.from({ length: 30 }, (_, n) => 0.35 + 0.18 * Math.sin((t - 29 + n + seed) / 4) + 0.1 * Math.sin(((t - 29 + n) * 3 + seed) / 7))
  return (
    <figure><figcaption>{title} <small>simulated</small></figcaption>
      <svg viewBox="0 0 290 80" preserveAspectRatio="none" role="img" aria-label={title}><polyline points={points.map((v, n) => `${n * 10},${80 - v * 80}`).join(' ')} /></svg></figure>
  )
}

export default function Ec2({ state }: { state: State }) {
  const [selected, setSelected] = useState('')
  const [tab, setTab] = useState<(typeof TABS)[number]>('Details')
  const [query, setQuery] = useState('')
  const [notice, setNotice] = useState<{ text: string; bad: boolean }>()
  const [now, setNow] = useState(Date.now)
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t) }, [])

  const item = state.instances.find(i => i.id === selected)
  const list = state.instances.filter(i => [i.name, i.id, i.state, i.type].join(' ').toLowerCase().includes(query.toLowerCase()))
  const subnet = state.subnets.find(n => n.id === item?.subnetId)
  const vpc = state.vpcs.find(v => v.id === subnet?.vpcId)
  const group = state.groups.find(g => g.id === item?.groupId)

  function perform(action: Action) {
    if (!item) return
    if (action === 'terminate' && !confirm(`Terminate ${item.id}? This cannot be undone.`)) return
    const error = run(s => act(s, item.id, action))
    setNotice({ text: error || `Request to ${action} ${item.id} accepted.`, bad: !!error })
  }

  return (
    <>
      <h1>EC2 · Instances</h1>
      {notice && <p className={notice.bad ? 'error' : 'success'} role="status">{notice.text}</p>}
      <Panel title={`Instances (${list.length})`} actions={<>
        <select aria-label="Instance state" value="" disabled={!item} onChange={e => perform(e.target.value as Action)}>
          <option value="">Instance state</option>
          {ACTIONS.map(([a, label]) => <option key={a} value={a} disabled={!item || !canDo(item, a)}>{label}</option>)}
        </select>
        <button className="primary" onClick={() => go('ec2/launch')}>Launch instances</button>
      </>}>
        <input className="search" placeholder="Find instance by attribute" value={query} onChange={e => setQuery(e.target.value)} />
        <Table head={['Name', 'Instance ID', 'State', 'Type', 'Status check', 'Public IPv4']} empty="No instances. Choose Launch instances."
          rows={list.map(i => ({ key: i.id, selected: i.id === selected, onClick: () => setSelected(i.id), cells: [i.name, <button className="link" onClick={() => setSelected(i.id)}>{i.id}</button>, <Badge i={i} />, i.type, checks(i, now), i.publicIp ?? '–'] }))} />
      </Panel>
      {item && (
        <Panel title={`Instance: ${item.name}`}>
          <div className="tabs" role="tablist">{TABS.map(t => <button key={t} role="tab" aria-selected={t === tab} onClick={() => setTab(t)}>{t}</button>)}</div>
          {tab === 'Details' && <Facts items={[['Instance ID', item.id], ['State', item.state], ['Type', item.type], ['AMI', item.ami], ['Private IPv4', item.privateIp], ['Public IPv4', item.publicIp]]} />}
          {tab === 'Status' && <Facts items={[['Status checks', checks(item, now)]]} />}
          {tab === 'Monitoring' && (item.state === 'running'
            ? <div className="charts"><Chart title="CPU utilization" seed={parseInt(item.id.slice(-2), 16)} now={now} /><Chart title="Network in" seed={parseInt(item.id.slice(-3), 16)} now={now} /></div>
            : <p className="muted">No data while the instance is not running.</p>)}
          {tab === 'Security' && <><Facts items={[['Security group', group && `${group.name} (${group.id})`]]} />
            <Table head={['Protocol', 'Port', 'Source']} empty="No inbound rules." rows={(group?.rules ?? []).map(r => ({ key: r.port + r.source, cells: ['TCP', r.port, r.source] }))} /></>}
          {tab === 'Networking' && <Facts items={[['VPC', vpc && `${vpc.name} · ${vpc.cidr}`], ['Subnet', subnet && `${subnet.name} · ${subnet.cidr}`], ['Availability Zone', subnet?.az]]} />}
        </Panel>
      )}
    </>
  )
}
