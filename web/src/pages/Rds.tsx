import { useState } from 'react'
import { AZS, type State } from '../model'
import { CLASSES, runQuery, DB_MS, ENGINES, REPLICA_REGIONS, copyDbSnapshot, createDatabase, createDbSnapshot, createReplica, deleteDatabase, deleteDbSnapshot, importData, insertRow, modifyDatabase, promoteReplica, rebootDatabase, removeRow, restoreSnapshot, restoreToTime, startDatabase, stopDatabase, testConnection, visibleRows, type Database } from '../sim/rds'
import { can, notify, perform, run, useNow } from '../store'
import { Actions, Check, Facts, Field, Form, Note, Options, Panel, Status, Table, Tabs, go, num, text } from '../ui'

const groupOptions = (s: State, vpcId?: string) => s.groups.filter(g => !vpcId || g.vpcId === vpcId).map((g): [string, string] => [g.id, `${g.name} · ${s.vpcs.find(v => v.id === g.vpcId)?.name}`])

export default function Rds({ state, page }: { state: State; page: string }) {
  return page === 'create' ? <Create state={state} /> : page === 'snapshots' ? <DbSnapshots state={state} /> : <Databases state={state} />
}

function Create({ state }: { state: State }) {
  return (
    <>
      <h1>Create database</h1>
      <Panel title="Settings">
        <Form keep submit="Create database" onSubmit={d => {
          const error = run(s => createDatabase(s, { id: text(d, 'id'), engine: text(d, 'engine'), size: text(d, 'size'), storage: num(d, 'storage'), maxStorage: num(d, 'max'), multiAz: d.has('multi'), vpcId: text(d, 'vpc'), groupId: text(d, 'group'), isPublic: d.has('public'), encrypted: d.has('encrypted'), backupDays: num(d, 'backup'), protect: d.has('protect') }), 'rds:CreateDBInstance')
          if (!error) { notify('Creating the database. This takes 12 seconds here and several minutes in AWS.'); go('rds') }
          return error
        }}>
          <Field label="Engine"><Options name="engine" items={Object.keys(ENGINES).map(e => [e, e])} /></Field>
          <Field label="DB instance identifier"><input name="id" defaultValue="orders-db" autoCapitalize="off" /></Field>
          <Field label="Instance class"><Options name="size" items={CLASSES.map(c => [c, c])} /></Field>
          <Field label="Allocated storage (GiB)"><input name="storage" type="number" defaultValue="20" /></Field>
          <Field label="Maximum storage threshold (GiB)" hint="Storage autoscaling grows the disk up to this size. 0 turns it off."><input name="max" type="number" defaultValue="100" /></Field>
          <Check name="multi" label="Multi-AZ: keep a standby in another zone" />
          <Field label="VPC" hint="It needs subnets in at least two zones."><Options name="vpc" items={state.vpcs.map(v => [v.id, `${v.name} · ${new Set(state.subnets.filter(n => n.vpcId === v.id).map(n => n.az)).size} zones`])} /></Field>
          <Field label="Security group"><Options name="group" items={groupOptions(state)} /></Field>
          <Field label="Backup retention (days)" hint="0 turns off automated backups."><input name="backup" type="number" defaultValue="7" /></Field>
          <Check name="encrypted" label="Encrypt at rest. This cannot be changed later." on /><Check name="public" label="Publicly accessible" /><Check name="protect" label="Deletion protection" />
        </Form>
        <Note>No password is asked for, because the simulator has no real database login.</Note>
      </Panel>
    </>
  )
}

const TABS = ['Connectivity', 'Data', 'Replicas', 'Backups', 'Modify'] as const
function Databases({ state }: { state: State }) {
  const [answer, setAnswer] = useState<ReturnType<typeof runQuery>>()
  const now = useNow(), [selected, setSelected] = useState(''), [tab, setTab] = useState<(typeof TABS)[number]>('Connectivity')
  const d = state.databases.find(x => x.id === selected) ?? state.databases[0]
  const role = (x: Database) => (x.replicaOf ? 'Replica' : state.databases.some(y => y.replicaOf === x.id) ? 'Primary' : 'Instance')
  const act = (text: string, change: (s: State) => State, action: string) => perform(text, change, 'rds:' + action)
  function remove(x: Database) {
    const typed = x.replicaOf ? '' : window.prompt('Name for a final snapshot. Leave it empty to delete without one.', x.id + '-final')
    if (typed === null || !confirm(`Delete ${x.id}${typed ? '' : ' without a final snapshot'}?`)) return
    act('Deleting the database.', s => deleteDatabase(s, x.id, typed), 'DeleteDBInstance')
  }
  return (
    <>
      <h1>Databases</h1>
      <Panel title={`Databases (${state.databases.length})`} actions={<>
        <Actions disabled={!d} items={d ? [
          ['Stop', () => act('Stopping. You still pay for storage while it is stopped.', s => stopDatabase(s, d.id), 'StopDBInstance'), d.state !== 'available'],
          ['Start', () => act('Starting.', s => startDatabase(s, d.id), 'StartDBInstance'), d.state !== 'stopped'],
          ['Reboot', () => act('Rebooting.', s => rebootDatabase(s, d.id, false), 'RebootDBInstance'), d.state !== 'available'],
          ['Reboot with failover', () => act('Failing over to the standby. The endpoint stays the same.', s => rebootDatabase(s, d.id, true), 'RebootDBInstance'), d.state !== 'available' || !d.multiAz],
          ['Promote read replica', () => act('Promoting to a standalone database.', s => promoteReplica(s, d.id), 'PromoteReadReplica'), !d.replicaOf || d.state !== 'available'],
          ['Delete', () => remove(d)],
        ] : []} /><button className="primary" onClick={() => go('rds/create')}>Create database</button></>}>
        <Table head={['Identifier', 'Role', 'Engine', 'Status', 'Zone', 'Multi-AZ', 'Class']} empty="No databases." rows={state.databases.map(x => ({ key: x.id, selected: x === d, onClick: () => setSelected(x.id), cells: [<button className="link">{x.id}</button>, role(x), x.engine, <Status value={x.state} />, x.az, x.multiAz ? 'Yes' : 'No', x.size] }))} />
      </Panel>
      {d && <Panel title={`Database: ${d.id}`}>
        {DB_MS[d.state] && <p className="muted">{d.state} · about {Math.max(0, Math.ceil((DB_MS[d.state]! - (now - d.since)) / 1000))} seconds left</p>}
        <Tabs tabs={TABS} value={tab} onChange={setTab} />
        {tab === 'Connectivity' && <>
          <Facts items={[['Endpoint', d.endpoint], ['Port', String(ENGINES[d.engine].port)], ['Primary zone', d.az], ['Standby zone', d.standbyAz && d.standbyAz + ' (cannot serve reads)'], ['Security group', state.groups.find(g => g.id === d.groupId)?.name], ['Encryption', d.encrypted ? 'Encrypted' : 'Not encrypted'], ['Storage', `${d.used} of ${d.storage} GiB used`], ['Storage autoscaling', d.maxStorage ? `Up to ${d.maxStorage} GiB` : 'Off'], ['Public access', d.isPublic ? 'Yes' : 'No'], ['Deletion protection', d.protect ? 'On' : 'Off'], ['IAM database authentication', d.iamAuth ? 'On' : 'Off']]} />
          <h3>Test the connection</h3>
          <Form keep submit="Connect" onSubmit={f => { try { notify(testConnection(state, d.id, text(f, 'instance'))); return '' } catch (e) { return (e as Error).message } }}><Field label="From instance"><Options name="instance" items={state.instances.filter(i => i.state !== 'terminated').map(i => [i.id, i.name])} /></Field></Form>
        </>}
        {tab === 'Data' && (d.state !== 'available' ? <p className="muted">The database is {d.state}, so it cannot answer queries.</p> : <>
          <p>{d.replicaOf ? `Read-only copy of ${d.replicaOf}. New rows arrive about ${d.region ? 12 : 5} seconds late, because replication is asynchronous.` : 'Table orders. Every committed row is copied to the standby at once and to read replicas a few seconds later.'}</p>
          <Table head={['id', 'item', 'created', 'Actions']} empty="The table is empty." rows={visibleRows(state, d, now).map(r => ({ key: String(r.id), cells: [r.id, r.text, new Date(r.at).toLocaleTimeString(), <button onClick={() => act('Row deleted.', s => removeRow(s, d.id, r.id), 'ExecuteStatement')}>Delete</button>] }))} />
          <h3>Run SQL</h3>
          <Form keep submit="Run SQL" onSubmit={f => { let out: ReturnType<typeof runQuery> | undefined; const e = run(s => { out = runQuery(s, d.id, text(f, 'sql')); return out.state }, 'rds:ExecuteStatement'); setAnswer(e || !out ? undefined : out); return e }}><Field label="Statement" hint="The table is orders (id, item, created). SELECT, INSERT, UPDATE and DELETE work."><textarea name="sql" rows={3} spellCheck={false} defaultValue="SELECT count(*) AS orders, max(created) AS newest FROM orders" /></Field></Form>
          {answer && <div className="path result" role="status">{answer.rows.length ? <Table head={Object.keys(answer.rows[0])} empty="Empty set" rows={answer.rows.slice(0, 100).map((r, n) => ({ key: String(n), cells: Object.values(r).map(x => String(x ?? 'NULL')) }))} /> : <p>{answer.note}</p>}</div>}
          <h3>Insert a row</h3>
          <Form submit="INSERT row" onSubmit={f => run(s => insertRow(s, d.id, text(f, 'item')))}><Field label="Item"><input name="item" defaultValue="Order: 2 coffees" /></Field></Form><br />
          <Form submit="Import data" onSubmit={f => run(s => importData(s, d.id, num(f, 'gib')))}><Field label="Import sample data (GiB)" hint="Fill the disk to see storage autoscaling."><input name="gib" type="number" defaultValue="10" /></Field></Form>
        </>)}
        {tab === 'Replicas' && <>
          <Table head={['Replica', 'Zone', 'Status', 'Endpoint']} empty={d.replicaOf ? `This is a replica of ${d.replicaOf}.` : 'No read replicas.'} rows={state.databases.filter(x => x.replicaOf === d.id).map(x => ({ key: x.id, cells: [x.id, x.az, <Status value={x.state} />, x.endpoint] }))} />
          {!d.replicaOf && <Form submit="Create read replica" onSubmit={f => run(s => createReplica(s, d.id, text(f, 'id'), text(f, 'az')), 'rds:CreateDBInstanceReadReplica')}><Field label="Replica identifier"><input name="id" defaultValue={d.id + '-read-1'} /></Field><Field label="Zone or Region" hint="Traffic to a replica in the same Region is free. Traffic to another Region costs money."><Options name="az" items={[...AZS.map((a): [string, string] => [a, a]), ...REPLICA_REGIONS.map((r): [string, string] => [r, r + ' (another Region)'])]} /></Field></Form>}
          <Note>Replicas scale reads. Multi-AZ gives availability. A replica in another Region serves users there and helps after a disaster.</Note>
        </>}
        {tab === 'Backups' && <>
          <Facts items={[['Automated backups', d.backupDays ? `Kept for ${d.backupDays} days` : 'Off'], ['Earliest restore time', d.backupDays ? new Date(Math.max(d.created, now - d.backupDays * 86400000)).toLocaleString() : '–']]} />
          <h3>Take a snapshot</h3><Form submit="Take snapshot" onSubmit={f => run(s => createDbSnapshot(s, d.id, text(f, 'id')), 'rds:CreateDBSnapshot')}><Field label="Snapshot name"><input name="id" defaultValue={d.id + '-snap'} /></Field></Form>
          <h3>Restore to a point in time</h3><Form keep submit="Restore to a new database" onSubmit={f => run(s => restoreToTime(s, d.id, text(f, 'id'), Date.now() - num(f, 'ago') * 1000), 'rds:RestoreDBInstanceToPointInTime')}>
            <Field label="How many seconds ago" hint="AWS restores to within the last 5 minutes. The simulator accepts any time since creation."><input name="ago" type="number" defaultValue="30" /></Field><Field label="New database identifier"><input name="id" defaultValue={d.id + '-restored'} /></Field></Form>
        </>}
        {tab === 'Modify' && <Form key={d.id + d.state} keep submit="Apply immediately" onSubmit={f => run(s => modifyDatabase(s, d.id, { size: text(f, 'size'), storage: num(f, 'storage'), maxStorage: num(f, 'max'), multiAz: f.has('multi'), backupDays: num(f, 'backup'), protect: f.has('protect'), iamAuth: f.has('iam'), groupId: text(f, 'group') }), 'rds:ModifyDBInstance')}>
          <Field label="Instance class"><Options name="size" value={d.size} items={CLASSES.map(c => [c, c])} /></Field><Field label="Storage (GiB)"><input name="storage" type="number" defaultValue={d.storage} /></Field><Field label="Maximum storage threshold (GiB)"><input name="max" type="number" defaultValue={d.maxStorage} /></Field>
          <Field label="Backup retention (days)"><input name="backup" type="number" defaultValue={d.backupDays} /></Field><Field label="Security group"><Options name="group" value={d.groupId} items={groupOptions(state, d.vpcId)} /></Field>
          <Check name="multi" label="Multi-AZ. Turning it on needs no downtime." on={d.multiAz} /><Check name="protect" label="Deletion protection" on={d.protect} /><Check name="iam" label="IAM database authentication" on={d.iamAuth} /></Form>}
      </Panel>}
      <Note><a href="#/aurora">Aurora and RDS Proxy</a> and <a href="#/elasticache">ElastiCache</a> have their own pages. <a href="#/rds-more">RDS extras</a> has RDS Custom, event notifications, Babelfish and encryption steps.</Note>
    </>
  )
}

function DbSnapshots({ state }: { state: State }) {
  const [selected, setSelected] = useState('')
  const x = state.dbSnapshots.find(y => y.id === selected) ?? state.dbSnapshots[0]
  if (!can(state, 'rds:DescribeDBSnapshots')) return <p className="error">You are not authorized to perform: rds:DescribeDBSnapshots.</p>
  return (
    <>
      <h1>Snapshots</h1>
      <Panel title={`Manual snapshots (${state.dbSnapshots.length})`} actions={<Actions disabled={!x} items={x ? [['Delete snapshot', () => { if (confirm(`Delete ${x.id}?`)) perform('Snapshot deleted.', s => deleteDbSnapshot(s, x.id), 'rds:DeleteDBSnapshot') }]] : []} />}>
        <Table head={['Snapshot', 'Database', 'Engine', 'Status', 'Encryption', 'Rows']} empty="No snapshots. Take one from a database’s Backups tab." rows={state.dbSnapshots.map(y => ({ key: y.id, selected: y === x, onClick: () => setSelected(y.id), cells: [<button className="link">{y.id}</button>, y.databaseId, y.engine, <Status value={y.state} />, y.encrypted ? 'Encrypted' : 'Not encrypted', y.rows.length] }))} />
      </Panel>
      {x && <Panel title={`Snapshot: ${x.id}`} key={x.id}>
        <h3>Restore</h3><Form submit="Restore to a new database" onSubmit={d => { const e = run(s => restoreSnapshot(s, x.id, text(d, 'id')), 'rds:RestoreDBInstanceFromDBSnapshot'); if (!e) go('rds'); return e }}><Field label="New database identifier"><input name="id" defaultValue={x.databaseId + '-copy'} /></Field></Form>
        <h3>Copy</h3><Form submit="Copy snapshot" onSubmit={d => run(s => copyDbSnapshot(s, x.id, text(d, 'id'), d.has('encrypted')), 'rds:CopyDBSnapshot')}><Field label="New snapshot name"><input name="id" defaultValue={x.id + '-encrypted'} /></Field><Check name="encrypted" label="Encrypt the copy" on /></Form>
        <Note>To encrypt an existing database, copy its snapshot with encryption and restore the copy.</Note>
      </Panel>}
    </>
  )
}
