import { useState } from 'react'
import { AZS, addRule, createKeyPair, createSecurityGroup, deleteSecurityGroup, removeRule, setEgress, type State } from '../model'
import { VOLUME_TYPES, archiveSnapshot, attachVolume, copySnapshot, createImage, createSnapshot, createVolume, deleteSnapshot, deleteVolume, deregisterImage, detachVolume, modifyVolume, recoverSnapshot, restoreTier, setDeleteOnTermination, setRecycleBin, share, type VolumeType } from '../sim/storage'
import { perform, run } from '../store'
import { Actions, Check, Drawer, Facts, Field, Form, Note, Options, Panel, Status, Table, all, go, num, text } from '../ui'

const instanceName = (s: State, id: string) => s.instances.find(i => i.id === id)?.name ?? id
const TYPE_OPTIONS = Object.entries(VOLUME_TYPES).map(([k, t]): [string, string] => [k, t.label])

/** The ports worth knowing by heart. */
const PORTS: [string, string][] = [['22', 'SSH and SFTP (22)'], ['21', 'FTP (21)'], ['80', 'HTTP (80)'], ['443', 'HTTPS (443)'], ['3389', 'RDP (3389)'], ['2049', 'NFS for EFS (2049)'], ['3306', 'MySQL/Aurora (3306)'], ['5432', 'PostgreSQL (5432)'], ['1521', 'Oracle (1521)'], ['1433', 'Microsoft SQL Server (1433)'], ['6379', 'Redis (6379)']]

export function Volumes({ state }: { state: State }) {
  const [selected, setSelected] = useState(''), [type, setType] = useState<VolumeType>('gp3'), [size, setSize] = useState('10')
  const v = state.volumes.find(x => x.id === selected), usable = state.instances.filter(i => i.state === 'running' || i.state === 'stopped')
  const [low, high] = VOLUME_TYPES[type].iops(Number(size) || 0)
  const snapshots = state.snapshots.filter(x => !x.deleted && x.state === 'completed' && x.tier === 'standard')
  return (
    <>
      <h1>Volumes</h1>
      <Panel title={`Volumes (${state.volumes.length})`} actions={<Actions disabled={!v} items={v ? [
        ['Create snapshot', () => { if (perform('Snapshot started.', s => createSnapshot(s, v.id, v.name), 'ec2:CreateSnapshot')) go('ec2/snapshots') }],
        ['Delete volume', () => { if (confirm(`Delete ${v.id}? Its data is lost.`)) perform('Volume deleted.', s => deleteVolume(s, v.id), 'ec2:DeleteVolume') }, v.attachments.length > 0],
      ] : []} />}>
        <Table head={['Name', 'Volume ID', 'Type', 'Size', 'IOPS', 'State', 'Zone', 'Attached to']} empty="No volumes. Launch an instance or create one below."
          rows={state.volumes.map(x => ({ key: x.id, selected: x.id === selected, onClick: () => setSelected(x.id), cells: [x.name || '–', <button className="link">{x.id}</button>, x.type, x.size + ' GiB', x.iops.toLocaleString(), <Status value={x.state} />, x.az, x.attachments.map(a => instanceName(state, a.instanceId)).join(', ') || '–'] }))} />
      </Panel>
      {v && <Panel title={`Volume: ${v.name || v.id}`}>
        <Facts items={[['Volume ID', v.id], ['Encryption', v.encrypted ? 'Encrypted' : 'Not encrypted'], ['Multi-Attach', v.multiAttach ? 'Enabled' : 'No'], ['Snapshot', v.snapshotId], ['Availability Zone', v.az], ['Good for', VOLUME_TYPES[v.type].use]]} />
        <h3>Attachments</h3>
        <Table head={['Instance', 'Device', 'Delete on termination', 'Actions']} empty="Not attached." rows={v.attachments.map(a => ({ key: a.instanceId, cells: [instanceName(state, a.instanceId), a.device + (a.device === '/dev/xvda' ? ' (root)' : ''),
          <input type="checkbox" aria-label="Delete on termination" checked={a.deleteOnTermination} onChange={e => perform('Attachment updated.', s => setDeleteOnTermination(s, v.id, a.instanceId, e.target.checked), 'ec2:ModifyInstanceAttribute')} />,
          <button onClick={() => perform('Volume detached.', s => detachVolume(s, v.id, a.instanceId), 'ec2:DetachVolume')}>Detach</button>] }))} />
        <Form submit="Attach volume" onSubmit={d => run(s => attachVolume(s, v.id, text(d, 'instance')), 'ec2:AttachVolume')}>
          <Field label="Attach to instance" hint={`Only instances in ${v.az} can use this volume.`}><Options name="instance" items={usable.map(i => [i.id, `${i.name} · ${state.subnets.find(n => n.id === i.subnetId)?.az} · ${i.state}`])} /></Field>
        </Form>
        <h3>Modify</h3>
        <Form key={v.id + v.type + v.size + v.iops} keep submit="Modify volume" onSubmit={d => run(s => modifyVolume(s, v.id, text(d, 'type') as VolumeType, num(d, 'size'), num(d, 'iops')), 'ec2:ModifyVolume')}>
          <Field label="Type"><Options name="type" items={TYPE_OPTIONS} value={v.type} /></Field>
          <Field label="Size (GiB)" hint="A volume can grow but never shrink."><input name="size" type="number" defaultValue={v.size} /></Field>
          <Field label="IOPS" hint="Ignored by gp2, st1 and sc1."><input name="iops" type="number" defaultValue={v.iops} /></Field>
        </Form>
      </Panel>}
      <Drawer title="Create volume">
        <Form keep submit="Create volume" onSubmit={d => run(s => createVolume(s, { name: text(d, 'name'), type, size: Number(size), iops: num(d, 'iops'), az: text(d, 'az'), encrypted: d.has('encrypted'), multiAttach: d.has('multi'), snapshotId: text(d, 'snapshot') || undefined }), 'ec2:CreateVolume')}>
          <Field label="Name"><input name="name" defaultValue="data" /></Field>
          <Field label="Volume type" hint={VOLUME_TYPES[type].use}><select value={type} onChange={e => setType(e.target.value as VolumeType)}>{TYPE_OPTIONS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
          <Field label="Size (GiB)" hint={`${VOLUME_TYPES[type].min} to ${VOLUME_TYPES[type].max.toLocaleString()}`}><input type="number" value={size} onChange={e => setSize(e.target.value)} /></Field>
          <Field label="IOPS" hint={low === high ? `Fixed at ${low.toLocaleString()} for this type and size.` : `${low.toLocaleString()} to ${high.toLocaleString()} at this size.`}><input name="iops" type="number" key={type + low} defaultValue={Math.min(high, Math.max(low, 3000))} disabled={low === high} /></Field>
          <Field label="Availability Zone"><Options name="az" items={AZS.map(a => [a, a])} /></Field>
          <Field label="Snapshot"><Options name="snapshot" none="Empty volume" items={snapshots.map(x => [x.id, `${x.name || x.id} · ${x.size} GiB`])} /></Field>
          <Check name="encrypted" label="Encrypt this volume" />
          <Check name="multi" label="Enable Multi-Attach (io1 and io2 only)" />
        </Form>
      </Drawer>
      <Note>Limits follow the course slides. AWS has since raised some of them.</Note>
    </>
  )
}

const askShare = (id: string, now?: string) => {
  const to = prompt('Share with an account ID (the practice partner is 210987654321), or type public. Leave empty to stop sharing.', now ?? '210987654321')
  if (to !== null) perform(to.trim() ? 'Sharing updated. For an encrypted copy, share the KMS key too.' : 'Sharing stopped.', s => share(s, id, to.trim()), id.startsWith('ami') ? 'ec2:ModifyImageAttribute' : 'ec2:ModifySnapshotAttribute')
}
export function Snapshots({ state }: { state: State }) {
  const [selected, setSelected] = useState('')
  const live = state.snapshots.filter(x => !x.deleted), bin = state.snapshots.filter(x => x.deleted), x = live.find(y => y.id === selected)
  return (
    <>
      <h1>Snapshots</h1>
      <Panel title={`Snapshots (${live.length})`} actions={<Actions disabled={!x} items={x ? [
        ['Create volume from snapshot', () => go('ec2/volumes')],
        ['Share snapshot', () => askShare(x.id, x.shared)],
        ['Copy snapshot, encrypted', () => perform('Encrypted copy started.', s => copySnapshot(s, x.id, true), 'ec2:CopySnapshot')],
        ['Copy snapshot', () => perform('Copy started.', s => copySnapshot(s, x.id, false), 'ec2:CopySnapshot')],
        ['Archive snapshot', () => perform('Snapshot archived.', s => archiveSnapshot(s, x.id), 'ec2:ModifySnapshotTier'), x.tier !== 'standard'],
        ['Restore from archive', () => perform('Restore started. AWS takes 24 to 72 hours. The simulator takes 15 seconds.', s => restoreTier(s, x.id), 'ec2:RestoreSnapshotTier'), x.tier !== 'archive'],
        ['Delete snapshot', () => { if (confirm(`Delete ${x.id}?`)) perform(state.binDays ? 'Moved to the recycle bin.' : 'Snapshot deleted.', s => deleteSnapshot(s, x.id), 'ec2:DeleteSnapshot') }],
      ] : []} />}>
        <Table head={['Name', 'Snapshot ID', 'Size', 'State', 'Tier', 'Encryption', 'Started']} empty="No snapshots." rows={live.map(y => ({ key: y.id, selected: y.id === selected, onClick: () => setSelected(y.id), cells: [(y.name || '–') + (y.shared ? ` (shared: ${y.shared})` : ''), <button className="link">{y.id}</button>, y.size + ' GiB', <Status value={y.state} />, <Status value={y.tier} />, y.encrypted ? 'Encrypted' : 'Not encrypted', new Date(y.since).toLocaleString()] }))} />
      </Panel>
      <Drawer title="Create snapshot">
        <Form submit="Create snapshot" onSubmit={d => run(s => createSnapshot(s, text(d, 'volume'), text(d, 'name')), 'ec2:CreateSnapshot')}>
          <Field label="Volume"><Options name="volume" items={state.volumes.map(v => [v.id, `${v.name || v.id} · ${v.size} GiB`])} /></Field>
          <Field label="Description"><input name="name" defaultValue="nightly" /></Field>
        </Form>
      </Drawer>
      <Panel title={`Recycle Bin (${bin.length})`}>
        <Form keep submit="Save rule" onSubmit={d => run(s => setRecycleBin(s, num(d, 'days')), 'rbin:CreateRule')}><Field label="Keep deleted snapshots (days)" hint="0 deletes snapshots at once."><input name="days" type="number" min="0" max="365" defaultValue={state.binDays} /></Field></Form><br />
        <Table head={['Snapshot ID', 'Deleted', 'Actions']} empty="The recycle bin is empty." rows={bin.map(y => ({ key: y.id, cells: [y.id, new Date(y.deleted!).toLocaleString(), <button onClick={() => perform('Snapshot recovered.', s => recoverSnapshot(s, y.id), 'rbin:RestoreResource')}>Recover</button>] }))} />
      </Panel>
    </>
  )
}

export function Images({ state }: { state: State }) {
  return (
    <>
      <h1>Amazon Machine Images (AMIs)</h1>
      <Panel title={`Owned by me (${state.images.length})`}>
        <Table head={['Name', 'AMI ID', 'Based on', 'State', 'Snapshot', 'Actions']} empty="No AMIs yet. Create one from an instance." rows={state.images.map(m => ({ key: m.id, cells: [m.name + (m.shared ? ` (shared: ${m.shared})` : ''), m.id, m.base, <Status value={m.state} />, m.snapshotId,
          <span className="row"><button onClick={() => askShare(m.id, m.shared)}>Share</button><button onClick={() => { if (confirm(`Deregister ${m.name}? Its snapshot stays.`)) perform('AMI deregistered.', s => deregisterImage(s, m.id), 'ec2:DeregisterImage') }}>Deregister</button></span>] }))} />
      </Panel>
      <Drawer title="Create image from instance" open={!state.images.length}>
        <Form submit="Create image" onSubmit={d => run(s => createImage(s, text(d, 'instance'), text(d, 'name')), 'ec2:CreateImage')}>
          <Field label="Instance"><Options name="instance" items={state.instances.filter(i => i.state === 'running' || i.state === 'stopped').map(i => [i.id, `${i.name} · ${i.state}`])} /></Field>
          <Field label="Image name"><input name="name" defaultValue="web-golden-image" /></Field>
        </Form>
        <Note>AWS reboots a running instance by default to keep the image consistent. The simulator does not.</Note>
      </Drawer>
    </>
  )
}

export function SecurityGroups({ state }: { state: State }) {
  const [selected, setSelected] = useState('')
  const g = state.groups.find(x => x.id === selected), label = (id: string) => state.groups.find(x => x.id === id)?.name
  return (
    <>
      <h1>Security groups</h1>
      <Panel title={`Security groups (${state.groups.length})`} actions={<Actions disabled={!g} items={g ? [['Delete security group', () => { if (confirm(`Delete ${g.name}?`)) perform('Security group deleted.', s => deleteSecurityGroup(s, g.id), 'ec2:DeleteSecurityGroup') }]] : []} />}>
        <Table head={['Name', 'Group ID', 'VPC', 'Inbound rules']} empty="No security groups." rows={state.groups.map(x => ({ key: x.id, selected: x.id === selected, onClick: () => setSelected(x.id), cells: [x.name, <button className="link">{x.id}</button>, state.vpcs.find(v => v.id === x.vpcId)?.name, String(x.rules.length)] }))} />
      </Panel>
      {g && <Panel title={`Inbound rules: ${g.name}`}>
        <Table head={['Protocol', 'Port', 'Source', 'Actions']} empty="No inbound rules, so nothing can connect." rows={g.rules.map(r => ({ key: r.port + r.source, cells: [r.port ? 'TCP' : 'All traffic', r.port || 'All', r.source + (label(r.source) ? ` (${label(r.source)})` : ''), <button onClick={() => perform('Rule removed.', s => removeRule(s, g.id, r), 'ec2:RevokeSecurityGroupIngress')}>Remove</button>] }))} />
        <Form submit="Add rule" onSubmit={d => run(s => addRule(s, g.id, text(d, 'type') ? num(d, 'type') : num(d, 'port'), text(d, 'group') || text(d, 'from') || text(d, 'cidr')), 'ec2:AuthorizeSecurityGroupIngress')}>
          <Field label="Type" hint="The usual port for each protocol."><Options name="type" none="Custom TCP, use the port below" items={PORTS} /></Field>
          <Field label="TCP port" hint="0 means all ports."><input name="port" type="number" defaultValue="80" /></Field>
          <Field label="Source"><Options name="from" none="Custom, use the range below" items={[['0.0.0.0/0', 'Anywhere IPv4'], ['203.0.113.10/32', 'My IP (203.0.113.10)'], ['::/0', 'Anywhere IPv6'], ['192.168.0.0/24', 'Office network (192.168.0.0/24)']]} /></Field>
          <Field label="Source range"><input name="cidr" defaultValue="0.0.0.0/0" /></Field>
          <Field label="Or allow members of a security group"><Options name="group" none="Use the range above" items={state.groups.filter(x => x.vpcId === g.vpcId).map(x => [x.id, `${x.name} · ${x.id}`])} /></Field>
        </Form>
        <Note>Security groups hold allow rules only and are stateful, so replies are always allowed. With no inbound rule nothing can connect. A blocked port causes a timeout. A connection refused means the packet arrived but no program listens.</Note>
        <h3>Outbound rules</h3>
        <Table head={['Protocol', 'Port', 'Destination', 'Actions']} empty="No outbound rules, so instances in this group cannot start any connection." rows={(g.egress ?? [{ port: 0, source: '0.0.0.0/0' }]).map(r => ({ key: r.port + r.source, cells: [r.port ? 'TCP' : 'All traffic', r.port || 'All', r.source, <button onClick={() => perform('Outbound rule removed.', s => setEgress(s, g.id, (g.egress ?? []).filter(x => x !== r)), 'ec2:RevokeSecurityGroupEgress')}>Remove</button>] }))} />
        <Form submit="Add outbound rule" onSubmit={d => run(s => setEgress(s, g.id, [...(g.egress ?? []), { port: num(d, 'port'), source: text(d, 'cidr') }]), 'ec2:AuthorizeSecurityGroupEgress')}>
          <Field label="Outbound port" hint="0 means all ports."><input name="port" type="number" defaultValue="443" /></Field><Field label="Destination range"><input name="cidr" defaultValue="0.0.0.0/0" /></Field>
        </Form>
      </Panel>}
      <Drawer title="Create security group" open={!state.groups.some(x => !x.isDefault)}>
        <Form submit="Create security group" onSubmit={d => { const http = all(d, 'open'); return run(s => { let n = createSecurityGroup(s, text(d, 'vpc'), text(d, 'name')); const id = n.groups.find(x => !s.groups.includes(x))!.id; for (const p of http) n = addRule(n, id, Number(p), '0.0.0.0/0'); return n }, 'ec2:CreateSecurityGroup') }}>
          <Field label="Name"><input name="name" defaultValue="web-sg" /></Field>
          <Field label="VPC"><Options name="vpc" items={state.vpcs.map(v => [v.id, `${v.name} · ${v.cidr}`])} /></Field>
          <Check name="open" value="80" label="Allow HTTP (80) from anywhere" /><Check name="open" value="443" label="Allow HTTPS (443) from anywhere" />
        </Form>
      </Drawer>
    </>
  )
}

export const KeyPairs = ({ state }: { state: State }) => (
  <>
    <h1>Key pairs</h1>
    <Panel title={`Key pairs (${state.keyPairs.length})`}><Table head={['Name', 'ID']} empty="No key pairs." rows={state.keyPairs.map(k => ({ key: k.id, cells: [k.name, k.id] }))} /></Panel>
    <Panel title="Create key pair"><Form submit="Create key pair" onSubmit={d => run(s => createKeyPair(s, text(d, 'name')), 'ec2:CreateKeyPair')}><Field label="Name"><input name="name" defaultValue="demo-key" /></Field></Form><Note>The simulated .pem file appears on your computer in the SSH client tab under Connect to an instance. AWS shows a private key only once, so keep the file safe.</Note></Panel>
  </>
)
