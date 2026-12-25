import { useState, type ReactNode } from 'react'
import { AZS, createSubnet, createVpc, type State } from '../model'
import * as net from '../sim/network'
import { perform, run } from '../store'
import { Check, Drawer, Facts, Field, Form, Note, Options, Panel, Status, Table, all, num, text } from '../ui'

type Pair = [string, string]
const vpcs = (s: State) => s.vpcs.map((v): Pair => [v.id, `${v.name} · ${v.cidr}`])
const vpcName = (s: State, id: string) => s.vpcs.find(v => v.id === id)?.name ?? '–'
const subnets = (s: State, vpcId?: string) => s.subnets.filter(n => !vpcId || n.vpcId === vpcId).map((n): Pair => [n.id, `${n.name} · ${n.az} · ${n.cidr}`])
const subnetName = (s: State, id: string) => s.subnets.find(n => n.id === id)?.name ?? id
const targetName = (s: State, id: string) => id.startsWith('eigw-') ? 'Egress-only internet gateway' : [...s.igws, ...s.nats, ...s.peerings, ...s.items, ...s.instances].find(x => x.id === id)?.name
const sure = (question: string, go: () => void) => () => { if (confirm(question)) go() }
/** A button cell that selects its row. */
const Pick = ({ id, onPick }: { id: string; onPick: (id: string) => void }) => <button className="link" onClick={() => onPick(id)}>{id}</button>

export default function Vpc({ state, page = '' }: { state: State; page?: string }): ReactNode {
  switch (page) {
    case 'subnets': return <Subnets state={state} />
    case 'route-tables': return <RouteTables state={state} />
    case 'internet-gateways': return <InternetGateways state={state} />
    case 'nat-gateways': return <NatGateways state={state} />
    case 'elastic-ips': return <ElasticIps state={state} />
    case 'network-acls': return <Acls state={state} />
    case 'peering': return <Peerings state={state} />
    case 'endpoints': return <Endpoints state={state} />
    case 'reachability': return <Reachability state={state} />
    default: return <Vpcs state={state} />
  }
}

function Vpcs({ state }: { state: State }) {
  return (
    <>
      <h1>VPC</h1>
      <Panel title={`Your VPCs (${state.vpcs.length})`}>
        <Table head={['Name', 'VPC ID', 'IPv4 CIDR', 'Subnets', 'Internet gateway', 'Actions']} empty="No VPCs yet." rows={state.vpcs.map(v => ({ key: v.id, cells: [v.name, v.id, v.cidr, state.subnets.filter(n => n.vpcId === v.id).length, state.igws.find(g => g.vpcId === v.id)?.name ?? 'None',
          <button onClick={sure(`Delete ${v.name}, with its subnets, route tables, gateways, endpoints and security groups?`, () => perform('VPC deleted.', s => net.deleteVpc(s, v.id), 'ec2:DeleteVpc'))}>Delete</button>] }))} />
      </Panel>
      <Drawer title="Create VPC and more" open={!state.vpcs.length}>
        <Form submit="Create VPC and more" onSubmit={d => run(s => net.createNetwork(s, { name: text(d, 'name'), cidr: text(d, 'cidr'), zones: num(d, 'zones'), publicSubnets: d.has('public'), privateSubnets: d.has('private'), nat: text(d, 'nat') as net.WizardInput['nat'], s3: d.has('s3') }), 'ec2:CreateVpc')}>
          <Field label="Name prefix"><input name="name" defaultValue="project" /></Field>
          <Field label="IPv4 CIDR"><input name="cidr" defaultValue="10.0.0.0/16" /></Field>
          <Field label="Number of Availability Zones"><Options name="zones" value="2" items={AZS.map((_, n) => [String(n + 1), String(n + 1)])} /></Field>
          <Check name="public" label="Public subnets, with an internet gateway" on />
          <Check name="private" label="Private subnets" on />
          <Field label="NAT gateways" hint="AWS charges for each NAT gateway by the hour. One per zone survives a zone failure."><Options name="nat" items={[['none', 'None'], ['one', 'In 1 AZ'], ['each', '1 per AZ']]} /></Field>
          <Check name="s3" label="S3 gateway endpoint (free)" on />
        </Form>
      </Drawer>
      <Drawer title="Create VPC only">
        <Form submit="Create VPC" onSubmit={d => run(s => createVpc(s, text(d, 'name'), text(d, 'cidr')), 'ec2:CreateVpc')}>
          <Field label="Name"><input name="name" defaultValue="lab-vpc" /></Field>
          <Field label="IPv4 CIDR"><input name="cidr" defaultValue="10.0.0.0/16" /></Field>
        </Form>
        <Note>A VPC made this way has a main route table and a default network ACL, but no subnets and no route to the internet.</Note>
      </Drawer>
      <Note><a href="#/transit-gateway">Transit Gateway</a>, <a href="#/vpn">VPN</a>, <a href="#/directconnect">Direct Connect</a> and <a href="#/vpc-more/ipv6">IPv6</a> are created on their own pages. Then choose them as targets in the route tables here. Every VPC gets a default security group, which lets its members reach each other.</Note>
    </>
  )
}

function Subnets({ state }: { state: State }) {
  const [picked, setPicked] = useState('')
  const vpc = state.vpcs.find(v => v.id === picked) ?? state.vpcs[state.vpcs.length - 1]
  // Suggest the first /24 inside the chosen VPC that no subnet uses yet.
  const [a, b] = (vpc?.cidr ?? '10.0.0.0/16').split('.')
  const taken = new Set(state.subnets.filter(n => n.vpcId === vpc?.id).map(n => Number(n.cidr.split('.')[2])))
  let third = 1
  while (taken.has(third) || (vpc?.name === 'default' && third < 16)) third++
  return (
    <>
      <h1>Subnets</h1>
      <Panel title={`Subnets (${state.subnets.length})`}>
        <Table head={['Name', 'Subnet ID', 'VPC', 'IPv4 CIDR', 'Zone', 'Type', 'Route table', 'Auto-assign IP', 'Actions']} empty="No subnets yet." rows={state.subnets.map(n => ({ key: n.id, cells: [n.name, n.id, vpcName(state, n.vpcId), n.cidr, n.az, net.isPublic(state, n.id) ? 'Public' : 'Private', net.tableOf(state, n.id)?.name, <span className="row">{n.autoPublic ? 'Yes' : 'No'} <button aria-label={`${n.autoPublic ? 'Disable' : 'Enable'} auto-assign for ${n.name}`} onClick={() => perform('Subnet updated.', s => net.setAutoPublic(s, n.id, !n.autoPublic), 'ec2:ModifySubnetAttribute')}>{n.autoPublic ? 'Disable' : 'Enable'}</button></span>,
          <button onClick={sure(`Delete ${n.name}?`, () => perform('Subnet deleted.', s => net.deleteSubnet(s, n.id), 'ec2:DeleteSubnet'))}>Delete</button>] }))} />
        <Note>A subnet is public when its route table sends internet traffic to an internet gateway. Its name does not matter.</Note>
      </Panel>
      <Panel title="Create subnet">
        <Form submit="Create subnet" onSubmit={d => run(s => createSubnet(s, text(d, 'vpc'), text(d, 'name'), text(d, 'cidr'), text(d, 'az')), 'ec2:CreateSubnet')}>
          <Field label="VPC"><select name="vpc" value={vpc?.id ?? ''} onChange={e => setPicked(e.target.value)}>{vpcs(state).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></Field>
          <Field label="Name"><input name="name" defaultValue="web-a" /></Field>
          <Field label="IPv4 CIDR"><input name="cidr" key={`${vpc?.id}-${third}`} defaultValue={`${a}.${b}.${third}.0/24`} /></Field>
          <Field label="Availability Zone"><Options name="az" items={AZS.map(z => [z, z])} /></Field>
        </Form>
      </Panel>
    </>
  )
}

function RouteTables({ state }: { state: State }) {
  const [id, setId] = useState(''), table = state.routeTables.find(t => t.id === id), vpc = state.vpcs.find(v => v.id === table?.vpcId)
  const inside = (subnetId: string) => state.subnets.find(n => n.id === subnetId)?.vpcId === vpc?.id
  const targets: Pair[] = [...state.igws.filter(g => g.vpcId === vpc?.id), ...state.nats.filter(n => inside(n.subnetId)), ...state.peerings.filter(p => p.state === 'active' && [p.from, p.to].includes(vpc?.id ?? '')), ...net.gatewayItems(state, vpc?.id ?? ''), ...(net.ipv6Block(state, vpc?.id ?? '') ? [{ id: net.eigwOf(vpc!.id), name: 'Egress-only internet gateway' }] : [])].map(x => [x.id, `${x.name} · ${x.id}`])
  const using = state.subnets.filter(n => n.vpcId === vpc?.id && net.tableOf(state, n.id)?.id === id)
  return (
    <>
      <h1>Route tables</h1>
      <Panel title={`Route tables (${state.routeTables.length})`}>
        <Table head={['Name', 'Route table ID', 'VPC', 'Main', 'Subnet associations']} empty="No route tables. Create a VPC first." rows={state.routeTables.map(t => ({ key: t.id, selected: t.id === id, onClick: () => setId(t.id), cells: [t.name, <Pick id={t.id} onPick={setId} />, vpcName(state, t.vpcId), t.main ? 'Yes' : 'No', t.subnetIds.length] }))} />
      </Panel>
      {table && vpc && <Panel title={`Route table: ${table.name}`} actions={!table.main && <button onClick={sure(`Delete ${table.name}?`, () => perform('Route table deleted.', s => net.deleteRouteTable(s, id), 'ec2:DeleteRouteTable'))}>Delete route table</button>}>
        <Table head={['Destination', 'Target', 'Status', 'Actions']} empty="" rows={[{ key: 'local', cells: [vpc.cidr, 'local', <Status value="active" />, '–'] },
          ...table.routes.map(r => ({ key: r.dest, cells: [r.dest, targetName(state, r.target) ? `${targetName(state, r.target)} (${r.target})` : r.target, net.routeWorks(state, table, r) ? <Status value="active" /> : <b className="bad">Blackhole</b>, <button onClick={() => perform('Route deleted.', s => net.removeRoute(s, id, r.dest), 'ec2:DeleteRoute')}>Remove</button>] })),
          ...net.propagated(state, vpc.id).map(r => ({ key: 'p' + r.target, cells: [r.dest, `${targetName(state, r.target)} (${r.target})`, <Status value="active" />, 'Propagated'] })),
          ...(net.ipv6Block(state, vpc.id) ? [{ key: 'v6', cells: [net.ipv6Block(state, vpc.id), 'local', <Status value="active" />, '–'] }] : []),
          ...state.endpoints.filter(e => e.tableIds.includes(id)).map(e => ({ key: e.id, cells: [`Prefix list for ${e.service}`, e.id, <Status value="active" />, '–'] }))]} />
        <Form key={id} submit="Add route" onSubmit={d => run(s => net.addRoute(s, id, text(d, 'dest'), text(d, 'target')), 'ec2:CreateRoute')}>
          <Field label="Destination" hint="Use ::/0 for IPv6. The most specific route wins."><input name="dest" defaultValue="0.0.0.0/0" /></Field>
          <Field label="Target"><Options name="target" items={targets} /></Field>
        </Form>
        <h3>Subnets that use this table</h3>
        <p>{using.map(n => n.name + (table.subnetIds.includes(n.id) ? '' : ' (through the main table)')).join(', ') || 'None'}</p>
        <Form submit="Associate subnet" onSubmit={d => run(s => net.associateTable(s, id, text(d, 'subnet')), 'ec2:AssociateRouteTable')}><Field label="Subnet"><Options name="subnet" items={subnets(state, vpc.id)} /></Field></Form>
      </Panel>}
      <Panel title="Create route table">
        <Form submit="Create route table" onSubmit={d => run(s => net.createRouteTable(s, text(d, 'vpc'), text(d, 'name')), 'ec2:CreateRouteTable')}>
          <Field label="Name"><input name="name" defaultValue="public-rt" /></Field>
          <Field label="VPC"><Options name="vpc" items={vpcs(state)} /></Field>
        </Form>
      </Panel>
    </>
  )
}

function InternetGateways({ state }: { state: State }) {
  return (
    <>
      <h1>Internet gateways</h1>
      <Panel title={`Internet gateways (${state.igws.length})`}>
        <Table head={['Name', 'Gateway ID', 'State', 'VPC', 'Actions']} empty="No internet gateways yet." rows={state.igws.map(g => ({ key: g.id, cells: [g.name, g.id, g.vpcId ? 'Attached' : 'Detached', vpcName(state, g.vpcId), g.vpcId
          ? <button onClick={sure(`Detach ${g.name}? Routes to it become black holes.`, () => perform('Internet gateway detached.', s => net.detachInternetGateway(s, g.id), 'ec2:DetachInternetGateway'))}>Detach</button>
          : <button onClick={sure(`Delete ${g.name}?`, () => perform('Internet gateway deleted.', s => net.deleteInternetGateway(s, g.id), 'ec2:DeleteInternetGateway'))}>Delete</button>] }))} />
      </Panel>
      <Panel title="Create internet gateway"><Form submit="Create internet gateway" onSubmit={d => run(s => net.createInternetGateway(s, text(d, 'name')), 'ec2:CreateInternetGateway')}><Field label="Name"><input name="name" defaultValue="lab-igw" /></Field></Form></Panel>
      <Panel title="Attach to a VPC">
        <Form submit="Attach internet gateway" onSubmit={d => run(s => net.attachInternetGateway(s, text(d, 'igw'), text(d, 'vpc')), 'ec2:AttachInternetGateway')}>
          <Field label="Internet gateway"><Options name="igw" items={state.igws.filter(g => !g.vpcId).map(g => [g.id, g.name])} /></Field>
          <Field label="VPC"><Options name="vpc" items={vpcs(state)} /></Field>
        </Form>
        <Note>Attaching is not enough. A route table must also send 0.0.0.0/0 to the gateway, and the instance needs a public address.</Note>
      </Panel>
    </>
  )
}

function NatGateways({ state }: { state: State }) {
  return (
    <>
      <h1>NAT gateways</h1>
      <Panel title={`NAT gateways (${state.nats.length})`}>
        <Table head={['Name', 'NAT gateway ID', 'State', 'Subnet', 'Subnet type', 'Elastic IP', 'Actions']} empty="No NAT gateways yet." rows={state.nats.map(n => ({ key: n.id, cells: [n.name, n.id, <Status value={n.state} />, subnetName(state, n.subnetId), net.isPublic(state, n.subnetId) ? 'Public' : <b className="bad">Private</b>, state.eips.find(e => e.id === n.eipId)?.address,
          <button onClick={sure(`Delete ${n.name}? Its Elastic IP stays allocated.`, () => perform('NAT gateway deleted. Release its Elastic IP if you no longer need it.', s => net.deleteNat(s, n.id), 'ec2:DeleteNatGateway'))}>Delete</button>] }))} />
      </Panel>
      <Panel title="Create NAT gateway">
        <Form submit="Create NAT gateway" onSubmit={d => run(s => net.createNat(s, text(d, 'name'), text(d, 'subnet'), text(d, 'eip')), 'ec2:CreateNatGateway')}>
          <Field label="Name"><input name="name" defaultValue="lab-nat" /></Field>
          <Field label="Subnet" hint="Choose a public subnet."><Options name="subnet" items={state.subnets.map(n => [n.id, `${n.name} · ${n.az} · ${net.isPublic(state, n.id) ? 'public' : 'private'}`])} /></Field>
          <Field label="Elastic IP"><Options name="eip" none="Allocate a new one" items={state.eips.filter(e => !e.usedBy).map(e => [e.id, e.address])} /></Field>
        </Form>
        <Note>A NAT gateway lets private instances start connections to the internet. Nothing on the internet can start one back. It becomes available in {net.NAT_MS / 1000} seconds here.</Note>
      </Panel>
    </>
  )
}

function ElasticIps({ state }: { state: State }) {
  return (
    <>
      <h1>Elastic IP addresses</h1>
      <Panel title={`Elastic IPs (${state.eips.length} of 5)`} actions={<button className="primary" onClick={() => perform('Elastic IP allocated.', s => net.allocateAddress(s), 'ec2:AllocateAddress')}>Allocate Elastic IP</button>}>
        <Table head={['Address', 'Allocation ID', 'Used by', 'Actions']} empty="No Elastic IPs yet." rows={state.eips.map(e => ({ key: e.id, cells: [e.address, e.id, [...state.instances, ...state.nats].find(x => x.id === e.usedBy)?.name, e.usedBy
          ? <button onClick={() => perform('Elastic IP disassociated.', s => net.disassociateAddress(s, e.id), 'ec2:DisassociateAddress')}>Disassociate</button>
          : <button onClick={sure(`Release ${e.address}? You cannot get the same address back.`, () => perform('Elastic IP released.', s => net.releaseAddress(s, e.id), 'ec2:ReleaseAddress'))}>Release</button>] }))} />
      </Panel>
      <Panel title="Associate with an instance">
        <Form submit="Associate Elastic IP" onSubmit={d => run(s => net.associateAddress(s, text(d, 'eip'), text(d, 'instance')), 'ec2:AssociateAddress')}>
          <Field label="Elastic IP"><Options name="eip" items={state.eips.filter(e => !e.usedBy).map(e => [e.id, e.address])} /></Field>
          <Field label="Instance"><Options name="instance" items={state.instances.filter(i => i.state !== 'terminated').map(i => [i.id, `${i.name} · ${i.id}`])} /></Field>
        </Form>
        <Note>An Elastic IP stays the same when the instance stops and starts. AWS charges for every public IPv4 address, used or not.</Note>
      </Panel>
    </>
  )
}

function Acls({ state }: { state: State }) {
  const [id, setId] = useState(''), acl = state.acls.find(a => a.id === id)
  const using = state.subnets.filter(n => net.aclOf(state, n.id)?.id === id)
  return (
    <>
      <h1>Network ACLs</h1>
      <Panel title={`Network ACLs (${state.acls.length})`}>
        <Table head={['Name', 'Network ACL ID', 'VPC', 'Default', 'Rules']} empty="No network ACLs. Create a VPC first." rows={state.acls.map(a => ({ key: a.id, selected: a.id === id, onClick: () => setId(a.id), cells: [a.name, <Pick id={a.id} onPick={setId} />, vpcName(state, a.vpcId), a.isDefault ? 'Yes' : 'No', a.rules.length] }))} />
      </Panel>
      {acl && <Panel title={`Network ACL: ${acl.name}`} actions={!acl.isDefault && <button onClick={sure(`Delete ${acl.name}?`, () => perform('Network ACL deleted.', s => net.deleteAcl(s, id), 'ec2:DeleteNetworkAcl'))}>Delete network ACL</button>}>
        {[true, false].map(inbound => <div key={String(inbound)}><h3>{inbound ? 'Inbound' : 'Outbound'} rules</h3>
          <Table head={['Rule', 'Ports', inbound ? 'Source' : 'Destination', 'Allow or deny', 'Actions']} empty="" rows={[...acl.rules.filter(r => r.inbound === inbound).map(r => ({ key: String(r.number), cells: [r.number, r.from === 0 && r.to === 65535 ? 'All' : r.from === r.to ? r.from : `${r.from}-${r.to}`, r.cidr, r.allow ? 'Allow' : <b className="bad">Deny</b>, <button onClick={() => perform('Rule removed.', s => net.removeAclRule(s, id, r.number, inbound), 'ec2:DeleteNetworkAclEntry')}>Remove</button>] })), { key: '*', cells: ['*', 'All', '0.0.0.0/0', <b className="bad">Deny</b>, '–'] }]} /></div>)}
        <Form key={id} keep submit="Add ACL rule" onSubmit={d => run(s => net.addAclRule(s, id, { number: num(d, 'number'), inbound: text(d, 'way') === 'in', from: num(d, 'from'), to: num(d, 'to'), cidr: text(d, 'cidr'), allow: text(d, 'effect') === 'allow' }), 'ec2:CreateNetworkAclEntry')}>
          <Field label="Rule number" hint="The lowest matching number decides."><input name="number" type="number" defaultValue="90" /></Field>
          <Field label="Direction"><Options name="way" items={[['in', 'Inbound'], ['out', 'Outbound']]} /></Field>
          <Field label="First port"><input name="from" type="number" defaultValue="80" /></Field>
          <Field label="Last port"><input name="to" type="number" defaultValue="80" /></Field>
          <Field label="Source or destination"><input name="cidr" defaultValue="0.0.0.0/0" /></Field>
          <Field label="Effect"><Options name="effect" items={[['allow', 'Allow'], ['deny', 'Deny']]} /></Field>
        </Form>
        <h3>Subnets</h3>
        <p>{using.map(n => n.name).join(', ') || 'None'}</p>
        <Form submit="Associate subnet" onSubmit={d => run(s => net.associateAcl(s, id, text(d, 'subnet')), 'ec2:ReplaceNetworkAclAssociation')}><Field label="Subnet"><Options name="subnet" items={subnets(state, acl.vpcId)} /></Field></Form>
        <Note>Network ACLs are stateless. Replies need their own rule for ephemeral ports 1024-65535. Security groups are stateful and do not.</Note>
      </Panel>}
      <Panel title="Create network ACL">
        <Form submit="Create network ACL" onSubmit={d => run(s => net.createAcl(s, text(d, 'vpc'), text(d, 'name')), 'ec2:CreateNetworkAcl')}>
          <Field label="Name"><input name="name" defaultValue="web-acl" /></Field>
          <Field label="VPC"><Options name="vpc" items={vpcs(state)} /></Field>
        </Form>
        <Note>A new network ACL denies everything until you add rules.</Note>
      </Panel>
    </>
  )
}

function Peerings({ state }: { state: State }) {
  return (
    <>
      <h1>Peering connections</h1>
      <Panel title={`Peering connections (${state.peerings.length})`}>
        <Table head={['Name', 'Peering ID', 'Requester', 'Accepter', 'Status', 'Actions']} empty="No peering connections yet." rows={state.peerings.map(p => ({ key: p.id, cells: [p.name, p.id, vpcName(state, p.from), vpcName(state, p.to), <Status value={p.state} />,
          <span className="row">{p.state !== 'active' && <button onClick={() => perform('Peering accepted. Now add a route on both sides.', s => net.acceptPeering(s, p.id), 'ec2:AcceptVpcPeeringConnection')}>Accept</button>}<button onClick={sure(`Delete ${p.name}?`, () => perform('Peering connection deleted.', s => net.deletePeering(s, p.id), 'ec2:DeleteVpcPeeringConnection'))}>Delete</button></span>] }))} />
      </Panel>
      <Panel title="Create peering connection">
        <Form submit="Create peering connection" onSubmit={d => run(s => net.createPeering(s, text(d, 'name'), text(d, 'from'), text(d, 'to')), 'ec2:CreateVpcPeeringConnection')}>
          <Field label="Name"><input name="name" defaultValue="app-to-data" /></Field>
          <Field label="Requester VPC"><Options name="from" items={vpcs(state)} /></Field>
          <Field label="Accepter VPC"><Options name="to" items={vpcs(state)} /></Field>
        </Form>
        <Note>Peering is not transitive. If A peers with B and B peers with C, A still cannot reach C.</Note>
      </Panel>
    </>
  )
}

function Endpoints({ state }: { state: State }) {
  const [vpcId, setVpc] = useState(''), [choice, setService] = useState('s3'), service = choice.replace('*', ''), vpc = state.vpcs.find(v => v.id === vpcId) ?? state.vpcs[0], gateway = net.GATEWAY_SERVICES.includes(choice)
  return (
    <>
      <h1>Endpoints</h1>
      <Panel title={`Endpoints (${state.endpoints.length})`}>
        <Table head={['Endpoint ID', 'Service', 'Type', 'VPC', 'Attached to', 'Actions']} empty="No endpoints yet." rows={state.endpoints.map(e => ({ key: e.id, cells: [e.id, e.service, e.kind === 'gateway' ? 'Gateway' : 'Interface', vpcName(state, e.vpcId), e.kind === 'gateway' ? e.tableIds.map(t => state.routeTables.find(x => x.id === t)?.name).join(', ') : e.subnetIds.map(n => subnetName(state, n)).join(', '),
          <button onClick={sure(`Delete the ${e.service} endpoint?`, () => perform('Endpoint deleted.', s => net.deleteEndpoint(s, e.id), 'ec2:DeleteVpcEndpoints'))}>Delete</button>] }))} />
      </Panel>
      <Panel title="Create endpoint">
        <Form key={vpc?.id + choice} submit="Create endpoint" onSubmit={d => run(s => net.createEndpoint(s, { vpcId: vpc?.id ?? '', service, tableIds: all(d, 'table'), subnetIds: all(d, 'subnet'), groupId: text(d, 'group'), kind: gateway ? 'gateway' : 'interface' }), 'ec2:CreateVpcEndpoint')}>
          <Field label="VPC"><select value={vpc?.id ?? ''} onChange={e => setVpc(e.target.value)}>{vpcs(state).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></Field>
          <Field label="Service"><select value={choice} onChange={e => setService(e.target.value)}>{net.GATEWAY_SERVICES.map(x => <option key={x} value={x}>{x} · gateway, free</option>)}{net.GATEWAY_SERVICES.map(x => <option key={'*' + x} value={'*' + x}>{x} · interface, also works from your office</option>)}{net.INTERFACE_SERVICES.map(x => <option key={x} value={x}>{x} · interface, charged by the hour</option>)}</select></Field>
          {gateway ? <fieldset><legend>Route tables</legend>{state.routeTables.filter(t => t.vpcId === vpc?.id).map(t => <Check key={t.id} name="table" value={t.id} label={t.name} />)}</fieldset>
            : <><fieldset><legend>Subnets, one per zone</legend>{subnets(state, vpc?.id).map(([id, label]) => <Check key={id} name="subnet" value={id} label={label} />)}</fieldset>
              <Field label="Security group" hint="It must allow port 443 from your instances."><Options name="group" items={state.groups.filter(g => g.vpcId === vpc?.id).map(g => [g.id, g.name])} /></Field></>}
        </Form>
        <Note>A gateway endpoint is free and works through routes inside one VPC. An interface endpoint has a private address, costs money by the hour, and can be reached from your office over VPN or Direct Connect.</Note>
      </Panel>
      {state.endpoints.length > 0 && <Panel title="Endpoint policy">
        <Form keep submit="Save policy" onSubmit={d => run(s => net.setEndpointPolicy(s, text(d, 'endpoint'), text(d, 'policy')), 'ec2:ModifyVpcEndpoint')}>
          <Field label="Endpoint"><Options name="endpoint" items={state.endpoints.map(e => [e.id, `${e.service} · ${e.id}${e.policy ? ' · custom policy' : ''}`])} /></Field>
          <Field label="Policy (JSON)" hint="Empty means full access. It limits what can pass this endpoint and does not replace IAM or bucket policies."><textarea name="policy" className="code" rows={9} spellCheck={false} defaultValue={JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::my-company-*/*' }] }, null, 2)} /></Field>
        </Form>
        <Note>The policy applies to <code>aws s3</code> commands on instances that use the endpoint.</Note>
      </Panel>}
    </>
  )
}

function Reachability({ state }: { state: State }) {
  const [path, setPath] = useState<net.Path | null>(null)
  const instances = state.instances.filter(i => i.state !== 'terminated').map((i): Pair => [i.id, `${i.name} · ${i.id}`]), offices = net.offices(state).map((x): Pair => ['office:' + x, `Office network ${x}`])
  return (
    <>
      <h1>Reachability and flow logs</h1>
      <Panel title="Test a connection">
        <Form keep submit="Test connection" onSubmit={d => {
          let result: net.Path | null = null
          const error = run(s => { result = net.tracePath(s, text(d, 'from'), text(d, 'to'), num(d, 'port')); return net.recordFlows(s, result) }, 'ec2:StartNetworkInsightsAnalysis')
          setPath(result)
          return error
        }}>
          <Field label="From"><Options name="from" items={[['internet', `Internet (${net.TEST_IP})`], ...instances, ...offices]} /></Field>
          <Field label="To"><Options name="to" items={[...instances, ['internet', 'A website on the internet'], ...offices, ...[...net.GATEWAY_SERVICES, ...net.INTERFACE_SERVICES].map((x): Pair => [x, x + ' (AWS service)'])]} /></Field>
          <Field label="Port" hint="AWS services use 443."><input name="port" type="number" defaultValue="80" /></Field>
        </Form>
        {path && <div className="path" role="status"><Facts items={[['Result', <b className={path.ok ? 'good' : 'bad'}>{path.summary}</b>]]} />
          <ol>{path.steps.map((x, n) => <li key={n}><b className={x.ok ? 'good' : 'bad'}>{x.ok ? 'Pass' : 'Blocked'}</b> {x.text}</li>)}</ol></div>}
      </Panel>
      <Panel title="VPC flow logs">
        <Table head={['VPC', 'Flow log', 'Records', 'Actions']} empty="No VPCs yet." rows={state.vpcs.map(v => { const f = state.flowLogs.find(x => x.vpcId === v.id); return { key: v.id, cells: [v.name, f ? 'On' : 'Off', f?.records.length ?? '–', <button onClick={() => perform(f ? 'Flow log deleted.' : 'Flow log created. Test a connection to get records.', s => net.setFlowLog(s, v.id, !f), f ? 'ec2:DeleteFlowLogs' : 'ec2:CreateFlowLogs')}>{f ? 'Turn off' : 'Turn on'}</button>] } })} />
        {state.flowLogs.filter(f => f.records.length).map(f => <div key={f.vpcId}><h3>{vpcName(state, f.vpcId)}</h3><pre className="code">{'version account eni source destination srcport dstport protocol packets bytes start end action status\n' + f.records.join('\n')}</pre></div>)}
        <Note>Only tests on this page write records, and only for instances. ACCEPT and then REJECT on the reply points to a network ACL.</Note>
      </Panel>
    </>
  )
}
