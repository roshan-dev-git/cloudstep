import { useState } from 'react'
import { CHECKS_MS, INSTANCE_STORE, INSTANCE_TYPES, TYPES, canDo, groupsOf, type Action, type Instance, type State } from '../model'
import { setWebServer } from '../sim/balancing'
import { changeGroups, changeRole, changeType, changeUserData, interfacesOf, power, setProtection } from '../sim/compute'
import { cpuOf, osOf, systemLog, visitInstance, type Visit } from '../sim/guest'
import { createImage } from '../sim/storage'
import { ipv6Of } from '../sim/network'
import { isPublic, tableOf } from '../sim/network'
import { perform as change, run, useNow } from '../store'
import { Actions, Check, Facts, Field, Form, Note, Options, Panel, Status, Table, Tabs, all, go, text } from '../ui'

const TABS = ['Details', 'Status', 'Monitoring', 'Security', 'Networking', 'Storage', 'Open address', 'Change settings'] as const
const ACTIONS: [Action, string][] = [['start', 'Start instance'], ['stop', 'Stop instance'], ['reboot', 'Reboot instance'], ['terminate', 'Terminate instance']]

const checks = (i: Instance, now: number) => (i.state !== 'running' ? '–' : i.impaired ? '1/3 passed' : now - i.since < CHECKS_MS ? 'Initializing' : '3/3 passed')

function Chart({ title, seed, now, value }: { title: string; seed: number; now: number; /** Percent at a point in time. */ value?: (t: number) => number }) {
  const t = Math.floor(now / 5000)
  const points = Array.from({ length: 30 }, (_, n) => value ? value(now - (29 - n) * 5000) / 100 : 0.35 + 0.18 * Math.sin((t - 29 + n + seed) / 4) + 0.1 * Math.sin(((t - 29 + n) * 3 + seed) / 7))
  return (
    <figure><figcaption>{title} <small>simulated</small></figcaption>
      <svg viewBox="0 0 290 80" preserveAspectRatio="none" role="img" aria-label={title}><polyline points={points.map((v, n) => `${n * 10},${80 - v * 80}`).join(' ')} /></svg></figure>
  )
}

export default function Ec2({ state }: { state: State }) {
  const [selected, setSelected] = useState('')
  const [tab, setTab] = useState<(typeof TABS)[number]>('Details')
  const [query, setQuery] = useState('')
  const now = useNow(), [visit, setVisit] = useState<Visit>()
  const pick = (id: string) => { setSelected(id); setVisit(undefined) }

  const item = state.instances.find(i => i.id === selected)
  const list = state.instances.filter(i => [i.name, i.id, i.state, i.type].join(' ').toLowerCase().includes(query.toLowerCase()))
  const subnet = state.subnets.find(n => n.id === item?.subnetId)
  const vpc = state.vpcs.find(v => v.id === subnet?.vpcId)
  const groups = item ? state.groups.filter(g => groupsOf(item).includes(g.id)) : []

  function perform(action: Action | 'hibernate') {
    if (!item) return
    if (action === 'terminate' && !confirm(`Terminate ${item.id}? This cannot be undone.`)) return
    const store = INSTANCE_STORE[item.type] && (action === 'stop' || action === 'terminate') ? ' Its instance store data is lost.' : ''
    change(`Request to ${action} ${item.id} accepted.${store}`, s => power(s, item.id, action), `ec2:${action === 'hibernate' ? 'S' : action[0].toUpperCase()}${action === 'hibernate' ? 'top' : action.slice(1)}Instances`)
  }

  return (
    <>
      <h1>EC2 · Instances</h1>
      <Panel title={`Instances (${list.length})`} actions={<>
        <select aria-label="Instance state" value="" disabled={!item} onChange={e => perform(e.target.value as Action)}>
          <option value="">Instance state</option>
          {ACTIONS.map(([a, label]) => <option key={a} value={a} disabled={!item || !canDo(item, a)}>{label}</option>)}
          <option value="hibernate" disabled={!item?.hibernation || item.state !== 'running'}>Hibernate instance</option>
        </select>
        <button disabled={!item} onClick={() => item && go('ec2/connect/' + item.id)}>Connect</button>
        <Actions disabled={!item} items={item ? [['Change settings', () => setTab('Change settings')], ['Create image', () => { if (change('Image creation started.', s => createImage(s, item.id, item.name + '-image-' + (s.images.length + 1)), 'ec2:CreateImage')) go('ec2/amis') }], ['Get system log', () => setTab('Status')], [item.protect ? 'Turn off termination protection' : 'Turn on termination protection', () => change('Termination protection updated.', s => setProtection(s, item.id, !item.protect), 'ec2:ModifyInstanceAttribute')]] : []} />
        <button className="primary" onClick={() => go('ec2/launch')}>Launch instances</button>
      </>}>
        <input className="search" placeholder="Find instance by attribute" value={query} onChange={e => setQuery(e.target.value)} />
        <Table head={['Name', 'Instance ID', 'State', 'Type', 'Status check', 'Public IPv4']} empty="No instances. Choose Launch instances."
          rows={list.map(i => ({ key: i.id, selected: i.id === selected, onClick: () => pick(i.id), cells: [i.name, <button className="link">{i.id}</button>, <Status value={i.state} />, i.type, checks(i, now), i.publicIp ?? '–'] }))} />
      </Panel>
      {item && (
        <Panel title={`Instance: ${item.name}`}>
          <Tabs tabs={TABS} value={tab} onChange={setTab} />
          {tab === 'Details' && <Facts items={[['Instance ID', item.id], ['IPv6 address', ipv6Of(state, item)], ['State', item.state + (item.hibernated ? ' (hibernated)' : '')], ['Type', `${item.type} · ${INSTANCE_TYPES[item.type]?.cpu} vCPU · ${INSTANCE_TYPES[item.type]?.memory} GiB`], ['AMI', state.images.find(m => m.id === item.ami)?.name ?? item.ami], ['Key pair', item.key], ['Auto Scaling group', state.asgs.find(a => a.id === item.asg)?.name], ['Platform', osOf(state, item)], ['IAM role', item.role], ['Lifecycle', item.spot ? 'Spot' : 'On-Demand'], ['Tenancy', item.hostId ? 'Dedicated Host ' + item.hostId : item.tenancy ?? 'Shared'], ['Placement group', item.placement && `${state.placements.find(p => p.id === item.placement)?.name}${item.partition ? ' · partition ' + item.partition : ''}`], ['Hibernation', item.hibernation ? 'Enabled' : 'Not enabled'], ['Termination protection', item.protect ? 'On' : 'Off'], ['Private IPv4', item.privateIp], ['Public IPv4', item.publicIp && <button className="link" onClick={() => { setTab('Open address'); setVisit(visitInstance(state, item.id)) }}>{item.publicIp} (open)</button>]]} />}
          {tab === 'Status' && <><Facts items={[['Status checks', checks(item, now)], ['Web server on port 80', item.web ? 'Running' : 'Not running']]} /><p><button onClick={() => change('Web server updated.', s => setWebServer(s, item.id, !item.web))}>{item.web ? 'Stop' : 'Start'} web server</button></p>{item.impaired && <p className="error">The hardware under this instance failed. A reboot does not help. Stop and start the instance to move it to a healthy server.</p>}<h3>System log</h3><pre className="code">{systemLog(state, item)}</pre></>}
          {tab === 'Storage' && <><Table head={['Volume', 'Device', 'Size', 'Delete on termination']} empty="No volumes attached." rows={state.volumes.flatMap(v => v.attachments.filter(a => a.instanceId === item.id).map(a => ({ key: v.id, cells: [v.id, a.device, v.size + ' GiB ' + v.type, a.deleteOnTermination ? 'Yes' : 'No'] })))} />
            {INSTANCE_STORE[item.type] && <p className="note">This type also has a {INSTANCE_STORE[item.type]} GB instance store. It is fast, but its data is lost when the instance stops or terminates.</p>}</>}
          {tab === 'Monitoring' && (item.state === 'running'
            ? <div className="charts"><Chart title={`CPU utilization: ${cpuOf(item, now)}%`} seed={0} now={now} value={t => cpuOf(item, t)} /><Chart title="Network in" seed={parseInt(item.id.slice(-3), 16)} now={now} /></div>
            : <p className="muted">No data while the instance is not running.</p>)}
          {tab === 'Security' && <><Facts items={[['Security groups', groups.map(g => `${g.name} (${g.id})`).join(', ')]]} />
            <Table head={['Protocol', 'Port', 'Source']} empty="No inbound rules." rows={groups.flatMap(g => g.rules.map(r => ({ ...r, g: g.id }))).map(r => ({ key: r.g + r.port + r.source, cells: [r.port ? 'TCP' : 'All traffic', r.port, r.source] }))} /></>}
          {tab === 'Networking' && <><Facts items={[['VPC', vpc && `${vpc.name} · ${vpc.cidr}`], ['Subnet', subnet && `${subnet.name} · ${subnet.cidr}`], ['Availability Zone', subnet?.az], ['Subnet type', subnet && (isPublic(state, subnet.id) ? 'Public' : 'Private')], ['Route table', subnet && tableOf(state, subnet.id)?.name], ['Elastic IP', state.eips.find(e => e.usedBy === item.id)?.address]]} />
            <h3>Network interfaces</h3><Table head={['Interface', 'Device', 'Private IPv4', 'Public IPv4', 'MAC']} empty="" rows={interfacesOf(state, item).map(e => ({ key: e.id, cells: [e.id, e.device, e.ip, e.publicIp ?? '–', e.mac] }))} /></>}
          {tab === 'Open address' && <>
            <p>Visit this instance from the internet, as a browser would.</p>
            <div className="row"><button onClick={() => setVisit(visitInstance(state, item.id))}>Open http://</button><button onClick={() => setVisit(visitInstance(state, item.id, 'https'))}>Open https://</button></div>
            {visit && <div className="path" role="status"><h3 className={visit.ok ? 'good' : 'bad'}>{visit.title}</h3>{visit.detail && <p>{visit.detail}</p>}{visit.ok && <iframe className="site" title="Web page" sandbox="" srcDoc={visit.html} />}</div>}</>}
          {tab === 'Change settings' && <div key={item.id + item.type + groupsOf(item).join() + item.role}>
            <Form keep submit="Change type" onSubmit={d => run(s => changeType(s, item.id, text(d, 'type')), 'ec2:ModifyInstanceAttribute')}><Field label="New instance type" hint="The instance must be stopped."><Options name="type" value={item.type} items={TYPES.map(t => [t, `${t} · ${INSTANCE_TYPES[t].cpu} vCPU · ${INSTANCE_TYPES[t].memory} GiB`])} /></Field></Form>
            <Form keep submit="Save security groups" onSubmit={d => run(s => changeGroups(s, item.id, all(d, 'group')), 'ec2:ModifyInstanceAttribute')}><fieldset><legend>Security groups</legend>{state.groups.filter(g => g.vpcId === subnet?.vpcId).map(g => <Check key={g.id} name="group" value={g.id} on={groupsOf(item).includes(g.id)} label={g.name} />)}</fieldset><Note>Rules of all attached groups add up.</Note></Form>
            <Form keep submit="Save IAM role" onSubmit={d => run(s => changeRole(s, item.id, text(d, 'role')), 'ec2:AssociateIamInstanceProfile')}><Field label="Instance role" hint="Programs on the instance use this role, so no keys are stored there."><Options name="role" none="No role" value={item.role} items={state.roles.filter(r => r.service === 'ec2.amazonaws.com').map(r => [r.name, r.name])} /></Field></Form>
            <Form keep submit="Save user data" onSubmit={d => run(s => changeUserData(s, item.id, text(d, 'data')), 'ec2:ModifyInstanceAttribute')}><Field label="User data" hint="It runs at the first boot only, so a change here does not run again."><textarea name="data" rows={5} defaultValue={item.userData} /></Field></Form>
          </div>}
        </Panel>
      )}
    </>
  )
}
