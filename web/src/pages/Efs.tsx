import { useState } from 'react'
import { AZS, type State } from '../model'
import { addMountTarget, createFileSystem, deleteFileSystem, mountFileSystem, unmountFileSystem, writeSharedFile, type FileSystem } from '../sim/storage'
import { perform, run } from '../store'
import { Actions, Check, Drawer, Facts, Field, Form, Note, Options, Panel, Table, num, text } from '../ui'

export default function Efs({ state }: { state: State }) {
  const [selected, setSelected] = useState('')
  const f = state.fileSystems.find(x => x.id === selected) ?? state.fileSystems[0], name = (id: string) => state.instances.find(i => i.id === id)?.name ?? id
  const running = state.instances.filter(i => i.state === 'running')
  return (
    <>
      <h1>Amazon EFS</h1>
      <Panel title={`File systems (${state.fileSystems.length})`} actions={<Actions disabled={!f} items={f ? [['Delete file system', () => { if (confirm(`Delete ${f.name}?`)) perform('File system deleted.', s => deleteFileSystem(s, f.id), 'elasticfilesystem:DeleteFileSystem') }]] : []} />}>
        <Table head={['Name', 'File system ID', 'Type', 'Mount targets', 'Mounted by']} empty="No file systems." rows={state.fileSystems.map(x => ({ key: x.id, selected: x === f, onClick: () => setSelected(x.id), cells: [x.name, <button className="link">{x.id}</button>, x.oneZone ? 'One Zone' : 'Regional', x.targets.length, x.mounts.length + ' instances'] }))} />
      </Panel>
      {f && <Panel title={`File system: ${f.name}`}>
        <Facts items={[['Performance mode', f.performance === 'maxIO' ? 'Max I/O' : 'General Purpose'], ['Throughput mode', f.throughput], ['Encryption', f.encrypted ? 'Encrypted' : 'Not encrypted'], ['Lifecycle', f.iaDays ? `Infrequent Access after ${f.iaDays} days` : 'Off'], ['Availability', f.oneZone || 'Multiple zones']]} />
        <h3>Mount targets</h3>
        <Table head={['Zone', 'Subnet', 'Security group']} empty="No mount targets. Add one in each zone that has instances." rows={f.targets.map(t => ({ key: t.subnetId, cells: [state.subnets.find(n => n.id === t.subnetId)?.az, state.subnets.find(n => n.id === t.subnetId)?.name, state.groups.find(g => g.id === t.groupId)?.name] }))} />
        <Form submit="Add mount target" onSubmit={d => run(s => addMountTarget(s, f.id, text(d, 'subnet'), text(d, 'group')), 'elasticfilesystem:CreateMountTarget')}>
          <Field label="Subnet"><Options name="subnet" items={state.subnets.map(n => [n.id, `${n.name} · ${n.az}`])} /></Field>
          <Field label="Security group" hint="It must allow TCP 2049 (NFS) from your instances."><Options name="group" items={state.groups.map(g => [g.id, g.name])} /></Field>
        </Form>
        <h3>Mounts</h3>
        <Table head={['Instance', 'Actions']} empty="No instance has mounted this file system." rows={f.mounts.map(m => ({ key: m, cells: [name(m), <button onClick={() => perform('Unmounted.', s => unmountFileSystem(s, f.id, m))}>Unmount</button>] }))} />
        <Form submit="Mount" onSubmit={d => run(s => mountFileSystem(s, f.id, text(d, 'instance')), 'elasticfilesystem:ClientMount')}><Field label="Mount on instance"><Options name="instance" items={running.map(i => [i.id, i.name + ' · ' + i.ami])} /></Field></Form>
        <h3>Shared files</h3>
        <Table head={['File', 'Written by', 'Visible on']} empty="No files yet." rows={f.files.map(x => ({ key: x.name, cells: [x.name, name(x.by), f.mounts.map(name).join(', ') || '–'] }))} />
        <Form submit="Write file" onSubmit={d => run(s => writeSharedFile(s, f.id, text(d, 'instance'), text(d, 'file')), 'elasticfilesystem:ClientWrite')}>
          <Field label="From instance"><Options name="instance" items={f.mounts.map(m => [m, name(m)])} /></Field><Field label="File name"><input name="file" defaultValue="shared.txt" /></Field>
        </Form>
      </Panel>}
      <Drawer title="Create file system" open={!f}>
        <Form submit="Create file system" onSubmit={d => run(s => createFileSystem(s, { name: text(d, 'name'), oneZone: text(d, 'zone'), performance: text(d, 'performance') as FileSystem['performance'], throughput: text(d, 'throughput') as FileSystem['throughput'], encrypted: d.has('encrypted'), iaDays: num(d, 'ia') }), 'elasticfilesystem:CreateFileSystem')}>
          <Field label="Name"><input name="name" defaultValue="shared-files" /></Field>
          <Field label="File system type"><Options name="zone" none="Regional (multiple zones)" items={AZS.map(a => [a, 'One Zone · ' + a])} /></Field>
          <Field label="Performance mode"><Options name="performance" items={[['generalPurpose', 'General Purpose'], ['maxIO', 'Max I/O']]} /></Field>
          <Field label="Throughput mode"><Options name="throughput" items={[['elastic', 'Elastic'], ['bursting', 'Bursting'], ['provisioned', 'Provisioned']]} /></Field>
          <Field label="Move to Infrequent Access"><Options name="ia" value="30" items={[['0', 'Never'], ['7', 'After 7 days'], ['30', 'After 30 days'], ['90', 'After 90 days']]} /></Field>
          <Check name="encrypted" label="Encrypt data at rest" on />
        </Form>
      </Drawer>
      <Note>EFS is a shared POSIX file system for Linux. Lifecycle moves are a setting here and do not run.</Note>
    </>
  )
}
