import { useState } from 'react'
import { CHECKS_MS, INSTANCE_STORE, act, canDo, type Action, type Instance, type State } from '../model'
import { setWebServer } from '../sim/balancing'
import { isPublic, tableOf } from '../sim/network'
import { perform as change, useNow } from '../store'
import { Facts, Panel, Status, Table, Tabs, go } from '../ui'

const TABS = ['Details', 'Status', 'Monitoring', 'Security', 'Networking', 'Storage'] as const
const ACTIONS: [Action, string][] = [['start', 'Start instance'], ['stop', 'Stop instance'], ['reboot', 'Reboot instance'], ['terminate', 'Terminate instance']]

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
  const now = useNow()

  const item = state.instances.find(i => i.id === selected)
  const list = state.instances.filter(i => [i.name, i.id, i.state, i.type].join(' ').toLowerCase().includes(query.toLowerCase()))
  const subnet = state.subnets.find(n => n.id === item?.subnetId)
  const vpc = state.vpcs.find(v => v.id === subnet?.vpcId)
  const group = state.groups.find(g => g.id === item?.groupId)

  function perform(action: Action) {
    if (!item) return
    if (action === 'terminate' && !confirm(`Terminate ${item.id}? This cannot be undone.`)) return
    const store = INSTANCE_STORE[item.type] && (action === 'stop' || action === 'terminate') ? ' Its instance store data is lost.' : ''
    change(`Request to ${action} ${item.id} accepted.${store}`, s => act(s, item.id, action), `ec2:${action[0].toUpperCase()}${action.slice(1)}Instances`)
  }

  return (
    <>
      <h1>EC2 · Instances</h1>
      <Panel title={`Instances (${list.length})`} actions={<>
        <select aria-label="Instance state" value="" disabled={!item} onChange={e => perform(e.target.value as Action)}>
          <option value="">Instance state</option>
          {ACTIONS.map(([a, label]) => <option key={a} value={a} disabled={!item || !canDo(item, a)}>{label}</option>)}
        </select>
        <button className="primary" onClick={() => go('ec2/launch')}>Launch instances</button>
      </>}>
        <input className="search" placeholder="Find instance by attribute" value={query} onChange={e => setQuery(e.target.value)} />
        <Table head={['Name', 'Instance ID', 'State', 'Type', 'Status check', 'Public IPv4']} empty="No instances. Choose Launch instances."
          rows={list.map(i => ({ key: i.id, selected: i.id === selected, onClick: () => setSelected(i.id), cells: [i.name, <button className="link" onClick={() => setSelected(i.id)}>{i.id}</button>, <Status value={i.state} />, i.type, checks(i, now), i.publicIp ?? '–'] }))} />
      </Panel>
      {item && (
        <Panel title={`Instance: ${item.name}`}>
          <Tabs tabs={TABS} value={tab} onChange={setTab} />
          {tab === 'Details' && <Facts items={[['Instance ID', item.id], ['State', item.state], ['Type', item.type], ['AMI', state.images.find(m => m.id === item.ami)?.name ?? item.ami], ['Key pair', item.key], ['Auto Scaling group', state.asgs.find(a => a.id === item.asg)?.name], ['Private IPv4', item.privateIp], ['Public IPv4', item.publicIp]]} />}
          {tab === 'Status' && <><Facts items={[['Status checks', checks(item, now)], ['Web server on port 80', item.web ? 'Running' : 'Not running']]} /><p><button onClick={() => change('Web server updated.', s => setWebServer(s, item.id, !item.web))}>{item.web ? 'Stop' : 'Start'} web server</button></p></>}
          {tab === 'Storage' && <><Table head={['Volume', 'Device', 'Size', 'Delete on termination']} empty="No volumes attached." rows={state.volumes.flatMap(v => v.attachments.filter(a => a.instanceId === item.id).map(a => ({ key: v.id, cells: [v.id, a.device, v.size + ' GiB ' + v.type, a.deleteOnTermination ? 'Yes' : 'No'] })))} />
            {INSTANCE_STORE[item.type] && <p className="note">This type also has a {INSTANCE_STORE[item.type]} GB instance store. It is fast, but its data is lost when the instance stops or terminates.</p>}</>}
          {tab === 'Monitoring' && (item.state === 'running'
            ? <div className="charts"><Chart title="CPU utilization" seed={parseInt(item.id.slice(-2), 16)} now={now} /><Chart title="Network in" seed={parseInt(item.id.slice(-3), 16)} now={now} /></div>
            : <p className="muted">No data while the instance is not running.</p>)}
          {tab === 'Security' && <><Facts items={[['Security group', group && `${group.name} (${group.id})`]]} />
            <Table head={['Protocol', 'Port', 'Source']} empty="No inbound rules." rows={(group?.rules ?? []).map(r => ({ key: r.port + r.source, cells: ['TCP', r.port, r.source] }))} /></>}
          {tab === 'Networking' && <Facts items={[['VPC', vpc && `${vpc.name} · ${vpc.cidr}`], ['Subnet', subnet && `${subnet.name} · ${subnet.cidr}`], ['Availability Zone', subnet?.az], ['Subnet type', subnet && (isPublic(state, subnet.id) ? 'Public' : 'Private')], ['Route table', subnet && tableOf(state, subnet.id)?.name], ['Elastic IP', state.eips.find(e => e.usedBy === item.id)?.address]]} />}
        </Panel>
      )}
    </>
  )
}
