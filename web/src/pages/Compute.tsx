import { useState } from 'react'
import { AMIS, AZS, INSTANCE_TYPES, TYPES, type State } from '../model'
import { NOTICE_MS, PAYMENTS, STRATEGIES, allocateHost, attachEni, bill, buyReserved, buySavingsPlan, cancelCapacity, cancelFleet, cancelSpot, capacityUsed, committedShare, createEni, createFleet, createPlacement, deleteEni, deletePlacement, detachEni, exchangeReserved, failRack, familyOf, fleetCost, fleetInstances, hostUse, macOf, releaseHost, requestSpot, reserveCapacity, setShortage, spareCapacity, spikePrice, spotPrice, zoneOfInstance, type Payment, type PlacementGroup, type Pool, type Strategy } from '../sim/compute'
import { perform, run, useNow } from '../store'
import { Check, Drawer, Facts, Field, Form, Note, Options, Panel, Status, Table, all, go, num, text } from '../ui'

type P = { state: State }
const usd = (n: number) => '$' + n.toFixed(4)
const typeOptions = TYPES.map((t): [string, string] => [t, `${t} · ${INSTANCE_TYPES[t].cpu} vCPU · ${INSTANCE_TYPES[t].memory} GiB`])
const subnetOptions = (s: State) => s.subnets.map((n): [string, string] => [n.id, `${n.name} · ${n.az}`])
const groupOptions = (s: State) => s.groups.map((g): [string, string] => [g.id, `${g.name} · ${s.vpcs.find(v => v.id === g.vpcId)?.name}`])
const amiOptions = (s: State): [string, string][] => [...AMIS.map((a): [string, string] => [a, a]), ...s.images.filter(m => m.state === 'available').map((m): [string, string] => [m.id, `${m.name} (my AMI)`])]
const NeedNetwork = ({ state }: P) => (state.subnets.length ? null : <Note>This needs a subnet and a security group. <a href="#/vpc">Create a VPC</a>, or <a href="#/ec2/launch">launch any instance</a> to get the default VPC.</Note>)
const zone = (s: State, subnetId: string) => s.subnets.find(n => n.id === subnetId)?.az ?? ''

/** Spot price history. The dashed line is a price limit. */
function PriceChart({ state, type, az, now }: P & { type: string; az: string; now: number }) {
  const od = INSTANCE_TYPES[type].price, points = Array.from({ length: 40 }, (_, n) => spotPrice(state, type, az, now - (39 - n) * 3000)), y = (v: number) => 92 - (v / (od * 1.25)) * 88
  return (
    <figure><figcaption>{type} in {az}: {usd(points[39])} per hour, {Math.abs(Math.round((1 - points[39] / od) * 100))}% {points[39] > od ? 'above' : 'below'} On-Demand <small>simulated</small></figcaption>
      <svg viewBox="0 0 390 96" preserveAspectRatio="none" role="img" aria-label="Spot price history"><line x1="0" x2="390" y1={y(od)} y2={y(od)} stroke="#b10e00" strokeDasharray="6 4" /><polyline points={points.map((v, n) => `${n * 10},${y(v)}`).join(' ')} /></svg>
      <small>Dashed line: On-Demand price, {usd(od)}</small></figure>
  )
}

export function Spot({ state }: P) {
  const now = useNow(), [type, setType] = useState('m5.large'), [az, setAz] = useState(AZS[0])
  return (
    <>
      <h1>Spot requests</h1>
      <Panel title={`Requests (${state.spotRequests.length})`}>
        <Table head={['Request ID', 'Type', 'Zone', 'Maximum', 'Price now', 'State', 'Status', 'Instance', 'Actions']} empty="No Spot requests." rows={state.spotRequests.map(r => ({ key: r.id, cells: [<>{r.id}<small> {r.persistent ? 'persistent' : 'one-time'}</small></>, r.launch.type, r.az, usd(r.max), usd(spotPrice(state, r.launch.type, r.az, now)), <Status value={r.state} />, r.notice ? <b className="bad">Interruption in {Math.max(0, Math.ceil((NOTICE_MS - now + r.notice) / 1000))} s</b> : r.status, r.instanceId ? <a href="#/ec2">{r.instanceId}</a> : '–',
          <button disabled={r.state !== 'open' && r.state !== 'active'} onClick={() => perform('Request cancelled. Its instance keeps running until you terminate it.', s => cancelSpot(s, r.id), 'ec2:CancelSpotInstanceRequests')}>Cancel</button>] }))} />
        <Note>To stop a persistent request for good, cancel the request first and then terminate the instance. If you only terminate the instance, the request launches a new one.</Note>
      </Panel>
      <Panel title="Pricing history" actions={<><select aria-label="Instance type" value={type} onChange={e => setType(e.target.value)}>{TYPES.map(t => <option key={t}>{t}</option>)}</select><select aria-label="Availability Zone" value={az} onChange={e => setAz(e.target.value)}>{AZS.map(z => <option key={z}>{z}</option>)}</select></>}>
        <PriceChart state={state} type={type} az={az} now={now} />
        <p><button onClick={() => perform('The price now rises above On-Demand for 45 seconds.', s => spikePrice(s, type, az))}>Simulate a price spike</button></p>
      </Panel>
      <Drawer title="Request Spot Instances" open={!state.spotRequests.length}>
        <NeedNetwork state={state} />
        <Form keep submit="Request Spot Instances" onSubmit={d => run(s => requestSpot(s, { name: text(d, 'name'), type: text(d, 'type'), ami: text(d, 'ami'), subnetId: text(d, 'subnet'), groupId: text(d, 'group') || undefined, allowSsh: false, allowHttp: false, count: num(d, 'count') }, { max: text(d, 'max') ? num(d, 'max') : undefined, persistent: d.has('persistent'), onInterrupt: text(d, 'action') as 'stop' }), 'ec2:RequestSpotInstances')}>
          <Field label="Name"><input name="name" defaultValue="spot-worker" /></Field>
          <Field label="AMI"><Options name="ami" items={amiOptions(state)} /></Field>
          <Field label="Instance type"><Options name="type" value="m5.large" items={typeOptions} /></Field>
          <Field label="Subnet"><Options name="subnet" items={subnetOptions(state)} /></Field>
          <Field label="Security group"><Options name="group" none="Create a new one" items={groupOptions(state)} /></Field>
          <Field label="Number of instances"><input name="count" type="number" defaultValue="1" /></Field>
          <Field label="Maximum price per hour" hint="Leave empty to pay up to the On-Demand price."><input name="max" type="number" step="0.0001" /></Field>
          <Check name="persistent" label="Persistent request: ask again after an interruption" />
          <Field label="Interruption behavior" hint="Stop needs a persistent request."><Options name="action" items={[['terminate', 'Terminate'], ['stop', 'Stop']]} /></Field>
        </Form>
        <Note>Use Spot for work that can stop at any time: batch jobs, data analysis, image processing. Do not use it for databases or critical jobs. AWS gives a two-minute notice. Here it takes {NOTICE_MS / 1000} seconds.</Note>
      </Drawer>
    </>
  )
}

export function Fleets({ state }: P) {
  const now = useNow()
  return (
    <>
      <h1>Spot Fleets</h1>
      {state.fleets.map(f => { const list = fleetInstances(state, f.id); return (
        <Panel key={f.id} title={f.name} actions={f.state === 'active' && <><button onClick={() => perform('Fleet cancelled. Its instances keep running.', s => cancelFleet(s, f.id, false), 'ec2:CancelSpotFleetRequests')}>Cancel only</button><button onClick={() => perform('Fleet cancelled and instances terminated.', s => cancelFleet(s, f.id, true), 'ec2:CancelSpotFleetRequests')}>Cancel and terminate</button></>}>
          <Facts items={[['State', f.state], ['Capacity', `${list.length} of ${f.target}`], ['On-Demand base', String(f.onDemand)], ['Strategy', STRATEGIES[f.strategy].split(':')[0]], ['Cost now', usd(fleetCost(state, f.id, now)) + ' per hour'], ['Status', f.note]]} />
          <h3>Launch pools</h3>
          <Table head={['Type', 'Zone', 'Spot price', 'Spare capacity', 'Instances here']} empty="" rows={f.pools.map(p => ({ key: p.type + p.subnetId, cells: [p.type, zone(state, p.subnetId), usd(spotPrice(state, p.type, zone(state, p.subnetId), now)), spareCapacity(p.type, zone(state, p.subnetId), now) + ' of 10', String(list.filter(i => i.type === p.type && i.subnetId === p.subnetId).length)] }))} />
        </Panel>) })}
      <Drawer title="Create Spot Fleet" open={!state.fleets.length}>
        <NeedNetwork state={state} />
        <Form keep submit="Create fleet" onSubmit={d => run(s => createFleet(s, { name: text(d, 'name'), target: num(d, 'target'), onDemand: num(d, 'base'), strategy: text(d, 'strategy') as Strategy, maxTotal: num(d, 'max'), pools: all(d, 'type').flatMap((type): Pool[] => all(d, 'subnet').map(subnetId => ({ type, subnetId }))), launch: { name: text(d, 'name'), type: '', subnetId: '', ami: text(d, 'ami'), allowSsh: false, allowHttp: false, count: 1, groupId: text(d, 'group') } }), 'ec2:RequestSpotFleet')}>
          <Field label="Name"><input name="name" defaultValue="batch-fleet" /></Field>
          <Field label="AMI"><Options name="ami" items={amiOptions(state)} /></Field>
          <Field label="Security group"><Options name="group" items={groupOptions(state)} /></Field>
          <Field label="Total target capacity"><input name="target" type="number" defaultValue="4" /></Field>
          <Field label="On-Demand base capacity" hint="These never get interrupted."><input name="base" type="number" defaultValue="1" /></Field>
          <Field label="Maximum total cost per hour (USD)"><input name="max" type="number" step="0.01" defaultValue="1" /></Field>
          <fieldset><legend>Instance types</legend>{['m5.large', 'm6i.large', 'c5.large', 'c6i.large', 'r5.large'].map((t, n) => <Check key={t} name="type" value={t} label={t} on={n < 2} />)}</fieldset>
          <fieldset><legend>Subnets</legend>{state.subnets.map(n => <Check key={n.id} name="subnet" value={n.id} label={`${n.name} · ${n.az}`} on />)}</fieldset>
          <Field label="Allocation strategy"><Options name="strategy" items={Object.entries(STRATEGIES)} /></Field>
        </Form>
        <Note>The fleet launches from the pools you allow, replaces interrupted instances, and stops at the target capacity or the maximum cost.</Note>
      </Drawer>
    </>
  )
}

export function Purchasing({ state }: P) {
  const now = useNow(), b = bill(state, now), [type, setType] = useState('m5.large'), od = INSTANCE_TYPES[type].price
  const spot = spotPrice(state, type, AZS[0], now), row = (name: string, price: number, use: string) => ({ key: name, cells: [name, usd(price), price < od ? Math.round((1 - price / od) * 100) + '%' : '–', '$' + (price * 730).toFixed(2), use] })
  const share = (flexible: boolean, years: 1 | 3) => od * committedShare(flexible, years, 'none')
  return (
    <>
      <h1>Pricing and Savings Plans</h1>
      <Panel title="What your account costs now">
        <Facts items={[['Per hour', usd(b.hourly)], ['Per month (730 hours)', '$' + (b.hourly * 730).toFixed(2)], ['Instances at On-Demand prices', usd(b.onDemand) + ' per hour']]} />
        <h3>Cost lines</h3><Table head={['Resource', 'How it is billed', 'Per hour']} empty="Nothing is running, so nothing would be billed." rows={b.lines.map(l => ({ key: l.key, cells: [l.what, l.how, usd(l.hourly)] }))} />
        <Note>Prices are rounded examples in US dollars, not a quote. Nothing here charges money.</Note>
      </Panel>
      <Panel title="Compare purchasing options" actions={<select aria-label="Compare type" value={type} onChange={e => setType(e.target.value)}>{TYPES.map(t => <option key={t}>{t}</option>)}</select>}>
        <Table head={['Option', 'Per hour', 'Saving', 'Per month', 'Good for']} empty="" rows={[
          row('On-Demand', od, 'Short work you cannot predict. No commitment, billed by the second.'), row('Spot (now)', spot, 'Work that can be interrupted. The cheapest option.'),
          row('Reserved, 1 year', share(false, 1), 'Steady use such as a database.'), row('Reserved, 3 years', share(false, 3), 'Steady use, larger discount.'), row('Convertible Reserved, 3 years', share(true, 3), 'Steady use when the type may change.'),
          row('EC2 Savings Plan, 1 year', share(false, 1), 'Steady spend in one family and Region, any size, OS or tenancy.'), row('Capacity Reservation', od, 'Guaranteed room in one zone. No discount, billed even when unused.'), row('Dedicated Instance', od * 1.1, 'Hardware not shared with other customers.')]} />
        <Note>Reserved and Savings Plan prices here use no upfront payment. Partial and all upfront are cheaper. A Dedicated Host is billed for the whole server and suits licences bound to sockets or cores.</Note>
      </Panel>
      <Panel title={`Reserved Instances (${state.reserved.length})`}>
        <Table head={['Type', 'Quantity', 'Class', 'Term', 'Payment', 'Exchange']} empty="None." rows={state.reserved.map(r => ({ key: r.id, cells: [r.type, String(r.count), r.convertible ? 'Convertible' : 'Standard', r.years + ' year', PAYMENTS.find(([p]) => p === r.payment)?.[1], r.convertible ? <select aria-label="Exchange type" value="" onChange={e => perform('Reservation exchanged.', s => exchangeReserved(s, r.id, e.target.value), 'ec2:AcceptReservedInstancesExchangeQuote')}><option value="">Choose a type</option>{TYPES.map(t => <option key={t}>{t}</option>)}</select> : 'Not possible'] }))} />
        <Form submit="Buy reservation" onSubmit={d => run(s => buyReserved(s, { type: text(d, 'type'), count: num(d, 'count'), years: num(d, 'years') as 1, payment: text(d, 'payment') as Payment, convertible: d.has('convertible') }), 'ec2:PurchaseReservedInstancesOffering')}>
          <Field label="Reserved type"><Options name="type" items={typeOptions} /></Field><Field label="Quantity"><input name="count" type="number" defaultValue="1" /></Field>
          <Field label="Term"><Options name="years" items={[['1', '1 year'], ['3', '3 years']]} /></Field><Field label="Payment"><Options name="payment" items={PAYMENTS} /></Field><Check name="convertible" label="Convertible" />
        </Form>
      </Panel>
      <Panel title={`Savings Plans (${state.savings.length})`}>
        <Table head={['Plan', 'Commitment', 'Term', 'Payment']} empty="None." rows={state.savings.map(p => ({ key: p.id, cells: [p.family ? `EC2 Instance (${p.family})` : 'Compute', usd(p.commit) + ' per hour', p.years + ' year', PAYMENTS.find(([x]) => x === p.payment)?.[1]] }))} />
        <Form submit="Buy Savings Plan" onSubmit={d => run(s => buySavingsPlan(s, { family: text(d, 'family'), commit: num(d, 'commit'), years: num(d, 'years') as 1, payment: text(d, 'payment') as Payment }), 'savingsplans:CreateSavingsPlan')}>
          <Field label="Plan type"><Options name="family" none="Compute: any family, Region or OS" items={[...new Set(TYPES.map(familyOf))].map(f => [f, `EC2 Instance: ${f} family only, larger discount`])} /></Field>
          <Field label="Commitment per hour (USD)"><input name="commit" type="number" step="0.001" defaultValue="0.1" /></Field><Field label="Term"><Options name="years" items={[['1', '1 year'], ['3', '3 years']]} /></Field><Field label="Payment"><Options name="payment" items={PAYMENTS} /></Field>
        </Form>
      </Panel>
    </>
  )
}

export const Hosts = ({ state }: P) => (
  <>
    <h1>Dedicated Hosts</h1>
    <Panel title={`Hosts (${state.hosts.length})`}>
      <Table head={['Host ID', 'Family', 'Zone', 'vCPUs used', 'Instances', 'Actions']} empty="No hosts." rows={state.hosts.map(h => ({ key: h.id, cells: [h.id, h.family, h.az, `${hostUse(state, h.id)} of ${h.cpus}`, state.instances.filter(i => i.hostId === h.id && i.state !== 'terminated').map(i => i.name).join(', ') || '–', <button onClick={() => perform('Host released.', s => releaseHost(s, h.id), 'ec2:ReleaseHosts')}>Release</button>] }))} />
      <Note>You book a whole physical server and choose what runs on it. Use it for licences bound to sockets or cores, or strict compliance rules. Pick the host under Tenancy when you launch.</Note>
    </Panel>
    <Panel title="Allocate host"><Form submit="Allocate host" onSubmit={d => run(s => allocateHost(s, text(d, 'family'), text(d, 'az')), 'ec2:AllocateHosts')}><Field label="Instance family"><Options name="family" items={['m5', 'c5', 'r5'].map(f => [f, f])} /></Field><Field label="Availability Zone"><Options name="az" items={AZS.map(z => [z, z])} /></Field></Form></Panel>
  </>
)

export const Capacity = ({ state }: P) => (
  <>
    <h1>Capacity Reservations</h1>
    <Panel title={`Reservations (${state.capacity.length})`}>
      <Table head={['Reservation', 'Type', 'Zone', 'Used', 'Actions']} empty="No reservations." rows={state.capacity.map(c => ({ key: c.id, cells: [c.id, c.type, c.az, `${capacityUsed(state, c)} of ${c.count}`, <button onClick={() => perform('Reservation cancelled.', s => cancelCapacity(s, c.id), 'ec2:CancelCapacityReservation')}>Cancel</button>] }))} />
      <Note>There is no commitment and no discount. You pay the On-Demand rate whether or not you use the room. Matching instances use it by themselves.</Note>
    </Panel>
    <Panel title="Create reservation"><Form submit="Create reservation" onSubmit={d => run(s => reserveCapacity(s, text(d, 'type'), text(d, 'az'), num(d, 'count')), 'ec2:CreateCapacityReservation')}><Field label="Instance type"><Options name="type" items={typeOptions} /></Field><Field label="Availability Zone"><Options name="az" items={AZS.map(z => [z, z])} /></Field><Field label="Quantity"><input name="count" type="number" defaultValue="1" /></Field></Form></Panel>
    <Panel title="Simulate a capacity shortage">
      <p>Pretend AWS has no spare servers in one zone. New launches there fail unless a reservation covers them.</p>
      <select aria-label="Zone with a shortage" value={state.shortage} onChange={e => perform(e.target.value ? 'Shortage started.' : 'Shortage ended.', s => setShortage(s, e.target.value))}><option value="">No shortage</option>{AZS.map(z => <option key={z}>{z}</option>)}</select>
    </Panel>
  </>
)

const PLACEMENT: Record<PlacementGroup['strategy'], [string, string]> = {
  cluster: ['Cluster', 'Close together in one zone for the fastest network. If the hardware or zone fails, everything fails. For big data jobs that must finish fast.'],
  spread: ['Spread', 'Every instance on different hardware, across zones. At most 7 per zone. For critical instances that must not fail together.'],
  partition: ['Partition', 'Groups of instances on separate sets of racks, up to 7 partitions per zone and hundreds of instances. For Kafka, Cassandra, HDFS and HBase.'],
  'precision-time': ['Precision time', 'Hardware with direct access to a precise clock. For distributed databases, trading and event ordering.'],
}
export function Placement({ state }: P) {
  return (
    <>
      <h1>Placement groups</h1>
      {state.placements.map(p => { const list = state.instances.filter(i => i.placement === p.id && i.state !== 'terminated'), zones = [...new Set(list.map(i => zoneOfInstance(state, i)))].sort(); return (
        <Panel key={p.id} title={`${p.name} · ${PLACEMENT[p.strategy][0]}`} actions={<button onClick={() => perform('Placement group deleted.', s => deletePlacement(s, p.id), 'ec2:DeletePlacementGroup')}>Delete</button>}>
          <p>{PLACEMENT[p.strategy][1]}</p>
          {zones.length ? zones.map(z => <div key={z}><h3>{z}</h3><div className="racks">{[...new Set(list.filter(i => zoneOfInstance(state, i) === z).map(i => i.rack!))].sort().map(rack => { const on = list.filter(i => i.rack === rack); return (
            <div key={rack} className="sub"><h3>{rack}</h3>{on.map(i => <p key={i.id} className={i.impaired ? 'bad' : ''}>{i.name} · {i.impaired ? 'failed' : i.state}</p>)}<button onClick={() => perform(`Hardware failed: ${on.length} instance${on.length > 1 ? 's' : ''} affected.`, s => failRack(s, rack))}>Break this hardware</button></div>) })}</div></div>) : <p className="muted">Empty. <a href="#/ec2/launch">Launch instances</a> and pick this group under Advanced details.</p>}
        </Panel>) })}
      <Panel title="Create placement group">
        <Form submit="Create placement group" onSubmit={d => run(s => createPlacement(s, text(d, 'name'), text(d, 'strategy') as 'cluster', num(d, 'partitions')), 'ec2:CreatePlacementGroup')}>
          <Field label="Name"><input name="name" defaultValue="my-group" /></Field><Field label="Strategy"><Options name="strategy" items={Object.entries(PLACEMENT).map(([k, [n]]) => [k, n])} /></Field><Field label="Partitions" hint="Partition strategy only, 1 to 7."><input name="partitions" type="number" defaultValue="3" /></Field>
        </Form>
      </Panel>
    </>
  )
}

export const Interfaces = ({ state }: P) => (
  <>
    <h1>Network interfaces</h1>
    <Panel title={`Network interfaces (${state.enis.length + state.instances.filter(i => i.state !== 'terminated').length})`}>
      <Table head={['Name', 'Interface ID', 'Zone', 'Private IPv4', 'MAC', 'Attached to', 'Actions']} empty="No network interfaces." rows={[
        ...state.instances.filter(i => i.state !== 'terminated').map(i => ({ key: i.id, cells: [i.name + ' primary', 'eni-0' + i.id.slice(-8), zoneOfInstance(state, i), i.privateIp, macOf(i.id), i.name + ' (eth0)', <small>Lives with the instance</small>] })),
        ...state.enis.map(e => ({ key: e.id, cells: [e.name || '–', e.id, zone(state, e.subnetId), e.ip, e.mac, state.instances.find(i => i.id === e.instanceId)?.name ?? '–', e.instanceId
          ? <button onClick={() => perform('Interface detached.', s => detachEni(s, e.id), 'ec2:DetachNetworkInterface')}>Detach</button> : <button onClick={() => perform('Interface deleted.', s => deleteEni(s, e.id), 'ec2:DeleteNetworkInterface')}>Delete</button>] }))]} />
      <Note>A secondary interface keeps its private address, MAC address and security group when you move it. Moving it to a standby instance in the same zone is a simple failover.</Note>
    </Panel>
    <Panel title="Attach interface"><Form submit="Attach interface" onSubmit={d => run(s => attachEni(s, text(d, 'eni'), text(d, 'instance')), 'ec2:AttachNetworkInterface')}><Field label="Interface"><Options name="eni" items={state.enis.filter(e => !e.instanceId).map(e => [e.id, `${e.name || e.id} · ${zone(state, e.subnetId)}`])} /></Field><Field label="Instance"><Options name="instance" items={state.instances.filter(i => i.state === 'running' || i.state === 'stopped').map(i => [i.id, `${i.name} · ${zoneOfInstance(state, i)}`])} /></Field></Form></Panel>
    <Panel title="Create network interface"><Form submit="Create interface" onSubmit={d => run(s => createEni(s, text(d, 'name'), text(d, 'subnet'), text(d, 'group')), 'ec2:CreateNetworkInterface')}><Field label="Name"><input name="name" defaultValue="failover-eni" /></Field><Field label="Subnet"><Options name="subnet" items={subnetOptions(state)} /></Field><Field label="Security group"><Options name="group" items={groupOptions(state)} /></Field></Form></Panel>
  </>
)

const USES: Record<string, string> = {
  'General purpose': 'A balance of compute, memory and network. Web servers and code repositories.', 'Compute optimized': 'Batch work, media transcoding, busy web servers, HPC, game servers.', 'Memory optimized': 'Large data sets in memory: databases, web caches, business intelligence.',
  'Storage optimized': 'Heavy reads and writes on local disks: OLTP, data warehouses, distributed file systems.', 'Accelerated computing': 'GPUs for machine learning and graphics.', 'HPC optimized': 'Tightly coupled scientific work at scale.',
}
export function InstanceTypes() {
  const [family, setFamily] = useState(''), rows = TYPES.filter(t => !family || INSTANCE_TYPES[t].family === family)
  return (
    <>
      <h1>Instance types</h1>
      <Panel title={`Types (${rows.length})`} actions={<select aria-label="Family" value={family} onChange={e => setFamily(e.target.value)}><option value="">All families</option>{Object.keys(USES).map(f => <option key={f}>{f}</option>)}</select>}>
        {family && <p>{USES[family]}</p>}
        <Table head={['Type', 'Family', 'vCPU', 'Memory', 'Storage', 'Network', 'On-Demand', 'Launch']} empty="" rows={rows.map(t => { const x = INSTANCE_TYPES[t]; return { key: t, cells: [t, x.family, String(x.cpu), x.memory + ' GiB', x.store ? `${x.store} GB instance store` : 'EBS only', x.network, usd(x.price), <button onClick={() => go('ec2/launch/' + t)}>Launch</button>] } })} />
        <Note>Reading a name: in m5.2xlarge, m is the class, 5 is the generation and 2xlarge is the size. This is a small part of the AWS catalog.</Note>
      </Panel>
    </>
  )
}
