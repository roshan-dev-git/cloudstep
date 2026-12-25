import { groupsOf, AZS, allows, hash, log, must, need, wholeNumber, type State } from '../model'
import { evaluateRole } from './iam'
import { runSql } from '../svc/sql'
import { aclBlock } from './network'

export const ENGINES: Record<string, { port: number; replicas: boolean }> = {
  MySQL: { port: 3306, replicas: true }, PostgreSQL: { port: 5432, replicas: true }, MariaDB: { port: 3306, replicas: true }, 'SQL Server': { port: 1433, replicas: false }, Oracle: { port: 1521, replicas: true }, Db2: { port: 50000, replicas: false },
}
export const CLASSES = ['db.t3.micro', 'db.t3.medium', 'db.m6i.large', 'db.r6g.large']
export interface Row { id: number; text: string; at: number; /** When the row was deleted. Kept so a restore can go back before it. */ removed?: number }
export interface Database {
  id: string; engine: string; size: string; storage: number; maxStorage: number; used: number; multiAz: boolean; az: string; standbyAz: string
  vpcId: string; groupId: string; isPublic: boolean; encrypted: boolean; backupDays: number; protect: boolean; replicaOf: string; /** Another Region, for a cross-Region read replica. */ region?: string; /** Sign in with an IAM token instead of a password. */ iamAuth?: boolean
  state: 'creating' | 'available' | 'modifying' | 'rebooting' | 'stopping' | 'stopped' | 'starting' | 'deleting'; since: number; created: number
  rows: Row[]; endpoint: string
}
export interface DbSnapshot { id: string; databaseId: string; engine: string; storage: number; encrypted: boolean; state: 'creating' | 'available'; since: number; rows: Row[]; vpcId: string; groupId: string }
export const DB_MS: Partial<Record<Database['state'], number>> = { creating: 12000, modifying: 8000, rebooting: 6000, stopping: 6000, starting: 6000, deleting: 6000 }
export const LAG_MS = 5000, FAR_LAG_MS = 12000
export const REPLICA_REGIONS = ['eu-central-1', 'us-east-1', 'ap-southeast-1']

const NAME = /^[a-z](?!.*--)[a-z0-9-]{0,61}[a-z0-9]$/
function checkId(s: State, id: string) {
  need(NAME.test(id), 'Use lowercase letters, digits and single hyphens, starting with a letter.')
  need(!s.databases.some(d => d.id === id), 'DBInstanceAlreadyExists: choose another identifier.')
}
const endpoint = (id: string, region = 'ap-south-1') => `${id}.c${(hash(id) % 1e9).toString(36)}.${region}.rds.amazonaws.com`
const otherAz = (az: string) => AZS[(AZS.indexOf(az) + 1) % AZS.length]
/** The rows a client sees at a moment in time. */
export const rowsAt = (rows: Row[], at: number) => rows.filter(r => r.at <= at && !(r.removed !== undefined && r.removed <= at))

export type DbInput = Pick<Database, 'id' | 'engine' | 'size' | 'storage' | 'maxStorage' | 'multiAz' | 'vpcId' | 'groupId' | 'isPublic' | 'encrypted' | 'backupDays' | 'protect'>
function checkVpc(s: State, vpcId: string, groupId: string) {
  must(s.vpcs, v => v.id === vpcId, 'Choose a VPC.')
  need(new Set(s.subnets.filter(n => n.vpcId === vpcId).map(n => n.az)).size >= 2, 'DBSubnetGroupDoesNotCoverEnoughAZs: the VPC needs subnets in at least two Availability Zones.')
  need(s.groups.some(g => g.id === groupId && g.vpcId === vpcId), 'Choose a security group in the same VPC.')
}
export function createDatabase(s: State, input: DbInput, now = Date.now()): State {
  checkId(s, input.id)
  need(ENGINES[input.engine], 'Choose an engine.')
  need(CLASSES.includes(input.size), 'Choose an instance class.')
  wholeNumber(input.storage, 20, 65536, 'Storage in GiB')
  need(input.maxStorage === 0 || (Number.isInteger(input.maxStorage) && input.maxStorage > input.storage && input.maxStorage <= 65536), 'The maximum storage threshold must be larger than the allocated storage. Use 0 to turn off storage autoscaling.')
  wholeNumber(input.backupDays, 0, 35, 'Backup retention')
  checkVpc(s, input.vpcId, input.groupId)
  return log(insert(s, input, [], now), 'CreateDBInstance ' + input.id, now)
}
function insert(s: State, input: DbInput, rows: Row[], now: number, replicaOf = '', az?: string, region?: string): State {
  const zone = az ?? s.subnets.find(n => n.vpcId === input.vpcId)?.az ?? AZS[0]
  const db: Database = { ...input, az: zone, standbyAz: input.multiAz ? otherAz(zone) : '', replicaOf, used: 1, state: 'creating', since: now, created: now, rows, endpoint: endpoint(input.id, region), region }
  return { ...s, databases: [...s.databases, db] }
}
const change = (s: State, id: string, next: (d: Database) => Database): State => ({ ...s, databases: s.databases.map(d => (d.id === id ? next(d) : d)) })
const get = (s: State, id: string) => must(s.databases, d => d.id === id, 'Database not found.')
function available(s: State, id: string) {
  const d = get(s, id)
  need(d.state === 'available', `InvalidDBInstanceState: ${id} is ${d.state}.`)
  return d
}

export function modifyDatabase(s: State, id: string, input: Partial<Pick<Database, 'size' | 'storage' | 'maxStorage' | 'multiAz' | 'backupDays' | 'protect' | 'isPublic' | 'groupId' | 'iamAuth'>>, now = Date.now()): State {
  const old = available(s, id), d = { ...old, ...input }
  need(CLASSES.includes(d.size), 'Choose an instance class.')
  need(Number.isInteger(d.storage) && d.storage >= old.storage && d.storage <= 65536, 'Storage can only grow, up to 65536 GiB.')
  need(d.maxStorage === 0 || (Number.isInteger(d.maxStorage) && d.maxStorage > d.storage), 'The maximum storage threshold must be larger than the allocated storage.')
  wholeNumber(d.backupDays, 0, 35, 'Backup retention')
  need(!d.iamAuth || /MySQL|MariaDB|PostgreSQL/.test(d.engine), 'IAM database authentication works with MySQL, MariaDB and PostgreSQL.')
  need(d.backupDays > 0 || !s.databases.some(x => x.replicaOf === id), 'Automated backups must stay on while the database has read replicas.')
  need(s.groups.some(g => g.id === d.groupId && g.vpcId === d.vpcId), 'Choose a security group in the same VPC.')
  d.standbyAz = d.multiAz ? old.standbyAz || (old.region ? old.region + 'b' : otherAz(old.az)) : ''
  // Only these changes take the instance out of "available" for a while.
  const slow = d.size !== old.size || d.storage !== old.storage || d.multiAz !== old.multiAz
  return log(change(s, id, () => ({ ...d, ...(slow ? { state: 'modifying' as const, since: now } : {}) })), 'ModifyDBInstance ' + id, now)
}
export function stopDatabase(s: State, id: string, now = Date.now()): State {
  const d = available(s, id)
  need(!d.replicaOf && !s.databases.some(x => x.replicaOf === id), 'You cannot stop a read replica or a database that has read replicas.')
  return log(change(s, id, x => ({ ...x, state: 'stopping', since: now })), 'StopDBInstance ' + id, now)
}
export function startDatabase(s: State, id: string, now = Date.now()): State {
  need(get(s, id).state === 'stopped', 'The database is not stopped.')
  return log(change(s, id, x => ({ ...x, state: 'starting', since: now })), 'StartDBInstance ' + id, now)
}
/** With failover the standby takes over. The endpoint name and the data stay the same. */
export function rebootDatabase(s: State, id: string, failover: boolean, now = Date.now()): State {
  const d = available(s, id)
  need(!failover || d.multiAz, 'Reboot with failover needs a Multi-AZ database.')
  return log(change(s, id, x => ({ ...x, state: 'rebooting', since: now, ...(failover ? { az: x.standbyAz, standbyAz: x.az } : {}) })), 'RebootDBInstance ' + id + (failover ? ' with failover' : ''), now)
}
/** A name such as us-east-1 instead of a zone makes a cross-Region replica. */
export function createReplica(s: State, sourceId: string, id: string, az: string, now = Date.now()): State {
  const d = available(s, sourceId)
  checkId(s, id)
  need(ENGINES[d.engine].replicas, `This simulator does not offer read replicas for ${d.engine}.`)
  need(d.backupDays > 0, 'Automated backups are not enabled for this database. Turn them on before you create a read replica.')
  need(!d.replicaOf, 'Create the replica from the primary database.')
  const far = REPLICA_REGIONS.includes(az)
  need(far || AZS.includes(az), 'Choose an Availability Zone or another Region.')
  need(s.databases.filter(x => x.replicaOf === sourceId).length < 15, 'A database can have up to 15 read replicas.')
  return log(insert(s, { ...d, id, multiAz: false, backupDays: 0, protect: false }, [], now, sourceId, far ? az + 'a' : az, far ? az : undefined), 'CreateDBInstanceReadReplica ' + id, now)
}
/** A promoted replica becomes an independent database and stops receiving changes. */
export function promoteReplica(s: State, id: string, now = Date.now()): State {
  const d = available(s, id)
  need(d.replicaOf, 'This database is not a read replica.')
  return log(change(s, id, x => ({ ...x, rows: visibleRows(s, x, now), replicaOf: '', backupDays: 1, state: 'modifying', since: now })), 'PromoteReadReplica ' + id, now)
}
export function deleteDatabase(s: State, id: string, finalSnapshot: string, now = Date.now()): State {
  const d = get(s, id)
  need(!d.protect, 'Turn off deletion protection first.')
  need(d.state === 'available' || d.state === 'stopped', `InvalidDBInstanceState: ${id} is ${d.state}.`)
  need(!s.databases.some(x => x.replicaOf === id), 'Delete or promote the read replicas first.')
  const kept = finalSnapshot && !d.replicaOf ? addSnapshot(s, d, finalSnapshot, now) : s
  return log(change(kept, id, x => ({ ...x, state: 'deleting', since: now })), 'DeleteDBInstance ' + id, now)
}

// ---- Data ----
/** Replicas show the primary's data as it was a few seconds ago, because replication is asynchronous. */
export function visibleRows(s: State, d: Database, now = Date.now()): Row[] {
  const source = d.replicaOf ? s.databases.find(x => x.id === d.replicaOf) : undefined
  return source ? rowsAt(source.rows, now - (d.region ? FAR_LAG_MS : LAG_MS)) : rowsAt(d.rows, now)
}
export function insertRow(s: State, id: string, text: string, now = Date.now()): State {
  const d = available(s, id)
  need(!d.replicaOf, 'ERROR 1290 (HY000): the server is running with the --read-only option. Write to the primary instead.')
  need(text.trim() && text.length <= 100, 'Enter up to 100 characters.')
  need(d.rows.length < 200, 'This practice table is full.')
  return log(change(s, id, x => ({ ...x, rows: [...x.rows, { id: Math.max(0, ...x.rows.map(r => r.id)) + 1, text: text.trim(), at: now }] })), 'INSERT into ' + id, now)
}
export function removeRow(s: State, id: string, row: number, now = Date.now()): State {
  need(!available(s, id).replicaOf, 'ERROR 1290 (HY000): the server is running with the --read-only option.')
  return log(change(s, id, x => ({ ...x, rows: x.rows.map(r => (r.id === row && r.removed === undefined ? { ...r, removed: now } : r)) })), 'DELETE from ' + id, now)
}
/** SQL on the practice table orders(id, item, created). */
export function runQuery(s: State, id: string, text: string, now = Date.now()): { state: State; rows: any[]; note: string } {
  const d = available(s, id), seen = visibleRows(s, d, now), old = seen.map(r => ({ id: r.id, item: r.text, created: new Date(r.at).toISOString() }))
  const r = runSql(text, { orders: old })
  if (!r.write) return { state: s, rows: r.rows, note: r.note }
  need(!d.replicaOf, 'ERROR: cannot run this on a read replica. It is read-only.')
  need(r.table === 'orders' && r.tables.orders, 'This practice database has one table: orders (id, item, created). Aurora lets you create your own tables.')
  let next = Math.max(0, ...d.rows.map(x => x.id)); const rows = r.tables.orders, keep = rows.filter(x => old.includes(x)).map(x => x.id)
  const fresh = rows.filter(x => !old.includes(x)).map(x => ({ id: Number(x.id) || ++next, text: String(x.item ?? ''), at: now }))
  need(fresh.every(x => x.text && x.text.length <= 200), 'ERROR: column "item" needs a text of at most 200 characters.')
  need(!fresh.some(x => keep.includes(x.id)), 'ERROR: duplicate entry for key PRIMARY.'); need(rows.length <= 200, 'This practice table is full.')
  return { state: log(change(s, id, x => ({ ...x, rows: [...x.rows.map(y => (y.removed === undefined && !keep.includes(y.id) ? { ...y, removed: now } : y)), ...fresh] })), `${r.note} on ${id}`, now), rows: [], note: r.note }
}
/** Loads sample data. Storage autoscaling grows the disk when less than 10% is free. */
export function importData(s: State, id: string, gib: number, now = Date.now()): State {
  const d = available(s, id)
  need(!d.replicaOf, 'Load data into the primary database.')
  wholeNumber(gib, 1, 60000, 'Data size in GiB')
  const used = d.used + gib
  let storage = d.storage
  if (used > storage * 0.9 && d.maxStorage) storage = Math.min(d.maxStorage, Math.max(storage + 10, Math.ceil((used / 0.9) * 1.1)))
  need(used <= storage, `The disk is full: ${used} GiB needed and ${storage} GiB available. ${d.maxStorage ? 'Raise the maximum storage threshold.' : 'Turn on storage autoscaling or add storage.'}`)
  return log(change(s, id, x => ({ ...x, used, storage })), `Import ${gib} GiB into ${id}${storage > d.storage ? ` · storage grew to ${storage} GiB` : ''}`, now)
}
/** Checks the network path from an instance to the database port. */
export function testConnection(s: State, id: string, instanceId: string): string {
  const d = get(s, id), i = must(s.instances, x => x.id === instanceId, 'Choose an instance.')
  need(d.state === 'available', `Could not connect: the database is ${d.state}.`)
  need(!d.region, `Timed out: this replica is in ${d.region}. Connect from a VPC there, or connect the VPCs across Regions.`)
  need(i.state === 'running', 'Start the instance first.')
  need(s.subnets.find(n => n.id === i.subnetId)?.vpcId === d.vpcId, 'Timed out: the instance is in another VPC.')
  const port = ENGINES[d.engine].port
  need(allows(s, d.groupId, port, { cidr: i.privateIp + '/32', groupId: groupsOf(i) }), `Timed out: the database security group does not allow port ${port} from this instance. Add its security group as a source.`)
  const home = s.subnets.find(n => n.vpcId === d.vpcId && n.az === d.az), block = home && aclBlock(s, i.subnetId, home.id, port)
  need(!block, 'Timed out. ' + block)
  if (d.iamAuth) {
    const role = s.roles.find(r => r.name === i.role)
    need(role, 'Access denied: IAM database authentication is on, and the instance has no role to ask for a token.')
    const ok = evaluateRole(s, role!, 'rds-db:connect', `arn:aws:rds-db:ap-south-1:123456789012:dbuser:${d.id}/app`)
    need(ok.allowed, `Access denied: the role ${role!.name} does not allow rds-db:connect. ${ok.reason}.`)
    return `Connected to ${d.endpoint}:${port} over TLS with an IAM token that is valid for 15 minutes`
  }
  return `Connected to ${d.endpoint}:${port}`
}

// ---- Snapshots and restore ----
function addSnapshot(s: State, d: Database, id: string, now: number): State {
  need(NAME.test(id), 'Use lowercase letters, digits and hyphens for the snapshot name.')
  need(!s.dbSnapshots.some(x => x.id === id), 'A snapshot with this name already exists.')
  return { ...s, dbSnapshots: [...s.dbSnapshots, { id, databaseId: d.id, engine: d.engine, storage: d.storage, encrypted: d.encrypted, state: 'creating', since: now, rows: rowsAt(d.rows, now), vpcId: d.vpcId, groupId: d.groupId }] }
}
export function createDbSnapshot(s: State, databaseId: string, id: string, now = Date.now()): State {
  const d = available(s, databaseId)
  need(!d.replicaOf, 'Take the snapshot from the primary database.')
  return log(addSnapshot(s, d, id, now), 'CreateDBSnapshot ' + id, now)
}
/** Copying a snapshot is how an unencrypted database becomes encrypted. */
export function copyDbSnapshot(s: State, from: string, id: string, encrypted: boolean, now = Date.now()): State {
  const x = must(s.dbSnapshots, y => y.id === from, 'Snapshot not found.')
  need(x.state === 'available', 'Wait until the snapshot is available.')
  need(NAME.test(id) && !s.dbSnapshots.some(y => y.id === id), 'Use a new lowercase snapshot name.')
  return log({ ...s, dbSnapshots: [...s.dbSnapshots, { ...x, id, encrypted: encrypted || x.encrypted, state: 'creating', since: now }] }, 'CopyDBSnapshot ' + id, now)
}
export const deleteDbSnapshot = (s: State, id: string, now = Date.now()): State => log({ ...s, dbSnapshots: s.dbSnapshots.filter(x => x.id !== id) }, 'DeleteDBSnapshot ' + id, now)
/** Restoring always creates a new database with a new endpoint. */
export function restoreSnapshot(s: State, snapshotId: string, id: string, now = Date.now()): State {
  const x = must(s.dbSnapshots, y => y.id === snapshotId, 'Snapshot not found.')
  need(x.state === 'available', 'Wait until the snapshot is available.')
  checkId(s, id)
  checkVpc(s, x.vpcId, x.groupId)
  const input: DbInput = { id, engine: x.engine, size: CLASSES[0], storage: x.storage, maxStorage: 0, multiAz: false, vpcId: x.vpcId, groupId: x.groupId, isPublic: false, encrypted: x.encrypted, backupDays: 7, protect: false }
  return log(insert(s, input, x.rows, now), `RestoreDBInstanceFromDBSnapshot ${id}`, now)
}
export function restoreToTime(s: State, sourceId: string, id: string, at: number, now = Date.now()): State {
  const d = get(s, sourceId)
  need(d.backupDays > 0, 'Automated backups are off, so there is nothing to restore from.')
  need(!d.replicaOf, 'Restore from the primary database.')
  checkId(s, id)
  need(Number.isFinite(at) && at <= now && at >= Math.max(d.created, now - d.backupDays * 86400000), 'Choose a time after the database was created and inside the backup retention period.')
  return log(insert(s, { ...d, id, protect: false }, rowsAt(d.rows, at).map(({ removed: _, ...r }) => r), now), `RestoreDBInstanceToPointInTime ${id}`, now)
}

export function tickRds(s: State, now = Date.now()): State {
  const due = (d: Database) => now - d.since >= (DB_MS[d.state] ?? Infinity)
  const ready = (x: DbSnapshot) => x.state === 'creating' && now - x.since >= 6000
  if (!s.databases.some(due) && !s.dbSnapshots.some(ready)) return s
  return {
    ...s,
    databases: s.databases.flatMap(d => (!due(d) ? [d] : d.state === 'deleting' ? [] : [{ ...d, state: d.state === 'stopping' ? 'stopped' as const : 'available' as const, since: now }])),
    dbSnapshots: s.dbSnapshots.map(x => (ready(x) ? { ...x, state: 'available' } : x)),
  }
}
