import { AZS, allows, groupsOf, log, must, need, newId, wholeNumber, type State } from '../model'
import { aclBlock } from './network'
import type { Guest } from './guest'

export type VolumeType = 'gp3' | 'gp2' | 'io2' | 'io1' | 'st1' | 'sc1'
export interface Attachment { instanceId: string; device: string; deleteOnTermination: boolean }
export interface Volume {
  id: string; name: string; az: string; type: VolumeType; size: number; iops: number; encrypted: boolean; multiAttach: boolean
  state: 'creating' | 'available' | 'in-use'; since: number; snapshotId?: string; attachments: Attachment[]
}
export interface Snapshot {
  id: string; name: string; volumeId: string; size: number; encrypted: boolean; web?: boolean
  state: 'pending' | 'completed'; tier: 'standard' | 'archive' | 'restoring'; since: number; deleted?: number; /** 'public' or an account ID. */ shared?: string
}
export interface Image { id: string; name: string; base: string; snapshotId: string; web?: boolean; /** Software and files copied from the source instance. */ disk?: Guest; state: 'pending' | 'available'; since: number; shared?: string }
export interface MountTarget { subnetId: string; groupId: string }
export interface FileSystem { id: string; name: string; oneZone: string; performance: 'generalPurpose' | 'maxIO'; throughput: 'elastic' | 'bursting' | 'provisioned'; encrypted: boolean; iaDays: number; targets: MountTarget[]; mounts: string[]; files: { name: string; by: string }[] }

/** Limits as taught in the course slides. IOPS of 0 means the type does not let you choose. */
export const VOLUME_TYPES: Record<VolumeType, { label: string; min: number; max: number; boot: boolean; iops: (size: number) => [number, number]; use: string }> = {
  gp3: { label: 'General Purpose SSD (gp3)', min: 1, max: 16384, boot: true, iops: size => [3000, Math.max(3000, Math.min(16000, size * 500))], use: 'Most workloads. IOPS are set separately from size.' },
  gp2: { label: 'General Purpose SSD (gp2)', min: 1, max: 16384, boot: true, iops: size => { const n = Math.min(16000, Math.max(100, size * 3)); return [n, n] }, use: 'IOPS grow with size at 3 per GiB, up to 16,000.' },
  io2: { label: 'Provisioned IOPS SSD (io2)', min: 4, max: 65536, boot: true, iops: size => [100, Math.min(256000, size * 1000)], use: 'Critical databases that need sustained IOPS.' },
  io1: { label: 'Provisioned IOPS SSD (io1)', min: 4, max: 16384, boot: true, iops: size => [100, Math.min(64000, size * 50)], use: 'Older provisioned IOPS type.' },
  st1: { label: 'Throughput Optimized HDD (st1)', min: 125, max: 16384, boot: false, iops: () => [500, 500], use: 'Big data and log processing. Cannot be a boot volume.' },
  sc1: { label: 'Cold HDD (sc1)', min: 125, max: 16384, boot: false, iops: () => [250, 250], use: 'Lowest cost, rarely read data. Cannot be a boot volume.' },
}
export const CREATE_MS = 4000, SNAPSHOT_MS = 8000, ARCHIVE_MS = 15000
const azOf = (s: State, instanceId: string) => s.subnets.find(n => n.id === s.instances.find(i => i.id === instanceId)?.subnetId)?.az

export interface VolumeInput { name: string; type: VolumeType; size: number; iops: number; az: string; encrypted: boolean; multiAttach: boolean; snapshotId?: string }
export function checkVolume(type: VolumeType, size: number, iops: number): number {
  const t = VOLUME_TYPES[type]
  need(t, 'Choose a volume type.')
  wholeNumber(size, t.min, t.max, `Size in GiB for ${type}`)
  const [low, high] = t.iops(size)
  if (low === high) return low
  need(Number.isInteger(iops) && iops >= low && iops <= high, `${type} at ${size} GiB supports ${low} to ${high} IOPS.`)
  return iops
}
export function createVolume(s: State, input: VolumeInput, now = Date.now()): State {
  need(AZS.includes(input.az), 'Choose an Availability Zone.')
  const source = input.snapshotId ? must(s.snapshots, x => x.id === input.snapshotId && !x.deleted, 'Snapshot not found.') : undefined
  if (source) {
    need(source.state === 'completed', 'Wait until the snapshot is completed.')
    need(source.tier === 'standard', 'Restore this snapshot from the archive tier first.')
    need(input.size >= source.size, `The volume must be at least ${source.size} GiB, the size of the snapshot.`)
  }
  const iops = checkVolume(input.type, input.size, input.iops)
  need(!input.multiAttach || input.type === 'io1' || input.type === 'io2', 'Multi-Attach needs an io1 or io2 volume.')
  const volume: Volume = { id: newId('vol'), name: input.name.trim(), az: input.az, type: input.type, size: input.size, iops, encrypted: input.encrypted || !!source?.encrypted, multiAttach: input.multiAttach, state: 'creating', since: now, snapshotId: source?.id, attachments: [] }
  return log({ ...s, volumes: [...s.volumes, volume] }, 'CreateVolume ' + volume.id, now)
}
const change = (s: State, id: string, next: (v: Volume) => Volume): State => ({ ...s, volumes: s.volumes.map(v => (v.id === id ? next(v) : v)) })

export function attachVolume(s: State, id: string, instanceId: string, now = Date.now()): State {
  const v = must(s.volumes, x => x.id === id, 'Volume not found.')
  const i = must(s.instances, x => x.id === instanceId, 'Choose an instance.')
  need(v.state === 'available' || (v.state === 'in-use' && v.multiAttach), v.state === 'in-use' ? 'VolumeInUse: this volume is already attached. Only Multi-Attach volumes allow more.' : 'Wait until the volume is available.')
  need(i.state === 'running' || i.state === 'stopped', 'IncorrectState: the instance must be running or stopped.')
  need(azOf(s, instanceId) === v.az, `InvalidVolume.ZoneMismatch: the volume is in ${v.az} and the instance is in ${azOf(s, instanceId)}. Use a snapshot to move it.`)
  need(!v.attachments.some(a => a.instanceId === instanceId), 'Already attached to this instance.')
  need(v.attachments.length < 16, 'Multi-Attach supports up to 16 instances.')
  const used = new Set(s.volumes.flatMap(x => x.attachments.filter(a => a.instanceId === instanceId).map(a => a.device)))
  const device = [...'fghijklmnop'].map(c => '/dev/sd' + c).find(d => !used.has(d))
  need(device, 'No free device names on this instance.')
  return log(change(s, id, x => ({ ...x, state: 'in-use', attachments: [...x.attachments, { instanceId, device: device!, deleteOnTermination: false }] })), `AttachVolume ${id} to ${instanceId}`, now)
}
export function detachVolume(s: State, id: string, instanceId: string, now = Date.now()): State {
  const v = must(s.volumes, x => x.id === id, 'Volume not found.')
  const a = must(v.attachments, x => x.instanceId === instanceId, 'This volume is not attached to that instance.')
  need(a.device !== '/dev/xvda' || s.instances.find(i => i.id === instanceId)?.state === 'stopped', 'Stop the instance before you detach its root volume.')
  const attachments = v.attachments.filter(x => x !== a)
  return log(change(s, id, x => ({ ...x, attachments, state: attachments.length ? 'in-use' : 'available' })), `DetachVolume ${id} from ${instanceId}`, now)
}
export function setDeleteOnTermination(s: State, id: string, instanceId: string, value: boolean, now = Date.now()): State {
  return log(change(s, id, v => ({ ...v, attachments: v.attachments.map(a => (a.instanceId === instanceId ? { ...a, deleteOnTermination: value } : a)) })), `ModifyInstanceAttribute ${instanceId}`, now)
}
/** Volumes can grow while attached. They can never shrink. */
export function modifyVolume(s: State, id: string, type: VolumeType, size: number, iops: number, now = Date.now()): State {
  const v = must(s.volumes, x => x.id === id, 'Volume not found.')
  need(size >= v.size, 'A volume can only grow. To shrink data, copy it to a new smaller volume.')
  need(!v.multiAttach || type === v.type, 'Keep the type of a Multi-Attach volume.')
  need(VOLUME_TYPES[type]?.boot || !v.attachments.some(a => a.device === '/dev/xvda'), type + ' cannot be a boot volume.')
  const final = checkVolume(type, size, iops)
  return log(change(s, id, x => ({ ...x, type, size, iops: final })), 'ModifyVolume ' + id, now)
}
export function deleteVolume(s: State, id: string, now = Date.now()): State {
  need(!s.volumes.find(v => v.id === id)?.attachments.length, 'VolumeInUse: detach the volume first.')
  return log({ ...s, volumes: s.volumes.filter(v => v.id !== id) }, 'DeleteVolume ' + id, now)
}

// ---- Snapshots and the recycle bin ----
export function createSnapshot(s: State, volumeId: string, name: string, now = Date.now()): State {
  const v = must(s.volumes, x => x.id === volumeId, 'Choose a volume.')
  need(v.state !== 'creating', 'Wait until the volume is available.')
  const root = v.attachments.find(a => a.device === '/dev/xvda')
  const snapshot: Snapshot = { id: newId('snap'), name: name.trim(), volumeId, size: v.size, encrypted: v.encrypted, web: s.instances.find(i => i.id === root?.instanceId)?.web, state: 'pending', tier: 'standard', since: now }
  return log({ ...s, snapshots: [...s.snapshots, snapshot] }, 'CreateSnapshot ' + snapshot.id, now)
}
/** Copying is how an unencrypted snapshot becomes encrypted. */
export function copySnapshot(s: State, id: string, encrypted: boolean, now = Date.now()): State {
  const from = must(s.snapshots, x => x.id === id && !x.deleted, 'Snapshot not found.')
  need(from.state === 'completed' && from.tier === 'standard', 'The snapshot must be completed and in the standard tier.')
  const copy: Snapshot = { ...from, id: newId('snap'), name: 'Copy of ' + (from.name || from.id), shared: undefined, encrypted: encrypted || from.encrypted, state: 'pending', since: now }
  return log({ ...s, snapshots: [...s.snapshots, copy] }, `CopySnapshot ${id} to ${copy.id}`, now)
}
const inSnapshot = (s: State, id: string, next: (x: Snapshot) => Snapshot): State => ({ ...s, snapshots: s.snapshots.map(x => (x.id === id ? next(x) : x)) })
export function archiveSnapshot(s: State, id: string, now = Date.now()): State {
  need(s.snapshots.find(x => x.id === id)?.state === 'completed', 'Wait until the snapshot is completed.')
  need(!s.images.some(m => m.snapshotId === id), 'This snapshot backs an AMI and cannot be archived.')
  return log(inSnapshot(s, id, x => ({ ...x, tier: 'archive', since: now })), 'ModifySnapshotTier ' + id, now)
}
export function restoreTier(s: State, id: string, now = Date.now()): State {
  need(s.snapshots.find(x => x.id === id)?.tier === 'archive', 'This snapshot is not in the archive tier.')
  return log(inSnapshot(s, id, x => ({ ...x, tier: 'restoring', since: now })), 'RestoreSnapshotTier ' + id, now)
}
export function deleteSnapshot(s: State, id: string, now = Date.now()): State {
  need(!s.images.some(m => m.snapshotId === id), 'InvalidSnapshot.InUse: deregister the AMI that uses this snapshot first.')
  return log(s.binDays ? inSnapshot(s, id, x => ({ ...x, deleted: now })) : { ...s, snapshots: s.snapshots.filter(x => x.id !== id) }, 'DeleteSnapshot ' + id, now)
}
export const recoverSnapshot = (s: State, id: string, now = Date.now()): State => log(inSnapshot(s, id, x => ({ ...x, deleted: undefined })), 'RestoreSnapshotFromRecycleBin ' + id, now)
export function setRecycleBin(s: State, days: number, now = Date.now()): State {
  wholeNumber(days, 0, 365, 'Retention')
  return log({ ...s, binDays: days }, 'CreateRule · recycle bin ' + days + ' days', now)
}

// ---- AMIs ----
/** Shares an AMI or a snapshot with an account, with everyone ('public') or with nobody (''). */
export function share(s: State, id: string, to: string, now = Date.now()): State {
  const image = s.images.find(m => m.id === id), snap = must(s.snapshots, x => x.id === (image?.snapshotId ?? id), 'Not found.')
  need(!to || to === 'public' || /^\d{12}$/.test(to), 'Enter a 12-digit account ID, or public.')
  need(to !== 'public' || !snap.encrypted, 'InvalidParameter: encrypted snapshots and their AMIs cannot be public.')
  const next = { shared: to || undefined }
  return log(image ? { ...s, images: s.images.map(m => (m.id === id ? { ...m, ...next } : m)) } : { ...s, snapshots: s.snapshots.map(x => (x.id === id ? { ...x, ...next } : x)) }, `${image ? 'ModifyImageAttribute' : 'ModifySnapshotAttribute'} ${id} · ${to || 'private'}`, now)
}
export function createImage(s: State, instanceId: string, name: string, now = Date.now()): State {
  const i = must(s.instances, x => x.id === instanceId, 'Choose an instance.')
  need(i.state === 'running' || i.state === 'stopped', 'The instance must be running or stopped.')
  need(name.trim().length >= 3 && !s.images.some(m => m.name === name.trim()), 'Use a unique AMI name of at least 3 characters.')
  const root = must(s.volumes, v => v.attachments.some(a => a.instanceId === instanceId && a.device === '/dev/xvda'), 'This instance has no root volume.')
  const next = createSnapshot(s, root.id, 'Created by CreateImage', now), snapshotId = next.snapshots[next.snapshots.length - 1].id
  const image: Image = { id: newId('ami'), name: name.trim(), base: s.images.find(m => m.id === i.ami)?.base ?? i.ami, snapshotId, web: i.web, disk: i.guest, state: 'pending', since: now }
  return log({ ...next, images: [...next.images, image] }, 'CreateImage ' + image.id, now)
}
export function deregisterImage(s: State, id: string, now = Date.now()): State {
  need(!s.templates.some(t => t.ami === id), 'A launch template uses this AMI.')
  return log({ ...s, images: s.images.filter(m => m.id !== id) }, 'DeregisterImage ' + id, now)
}

// ---- EFS ----
export function createFileSystem(s: State, input: Pick<FileSystem, 'name' | 'oneZone' | 'performance' | 'throughput' | 'encrypted' | 'iaDays'>, now = Date.now()): State {
  need(input.name.trim(), 'Enter a name.')
  need(!input.oneZone || AZS.includes(input.oneZone), 'Choose an Availability Zone.')
  need(!(input.performance === 'maxIO' && (input.throughput === 'elastic' || input.oneZone)), 'Max I/O works only with regional file systems and not with Elastic throughput.')
  const fs: FileSystem = { ...input, name: input.name.trim(), id: newId('fs'), targets: [], mounts: [], files: [] }
  return log({ ...s, fileSystems: [...s.fileSystems, fs] }, 'CreateFileSystem ' + fs.id, now)
}
const inFs = (s: State, id: string, next: (f: FileSystem) => FileSystem): State => ({ ...s, fileSystems: s.fileSystems.map(f => (f.id === id ? next(f) : f)) })
export function addMountTarget(s: State, id: string, subnetId: string, groupId: string, now = Date.now()): State {
  const f = must(s.fileSystems, x => x.id === id, 'File system not found.'), subnet = must(s.subnets, n => n.id === subnetId, 'Choose a subnet.')
  const group = must(s.groups, g => g.id === groupId, 'Choose a security group.')
  need(group.vpcId === subnet.vpcId, 'The security group and subnet must be in the same VPC.')
  need(!f.oneZone || f.oneZone === subnet.az, `This One Zone file system lives in ${f.oneZone}.`)
  const others = f.targets.map(t => s.subnets.find(n => n.id === t.subnetId))
  need(!others.some(n => n?.az === subnet.az), 'There is already a mount target in ' + subnet.az + '.')
  need(!others.some(n => n?.vpcId !== subnet.vpcId), 'All mount targets must be in the same VPC.')
  return log(inFs(s, id, x => ({ ...x, targets: [...x.targets, { subnetId, groupId }] })), 'CreateMountTarget ' + id, now)
}
/** Mounting needs Linux, a mount target in the instance's zone and NFS (2049) open to the instance. */
export function mountFileSystem(s: State, id: string, instanceId: string, now = Date.now()): State {
  const f = must(s.fileSystems, x => x.id === id, 'File system not found.'), i = must(s.instances, x => x.id === instanceId, 'Choose an instance.')
  need(i.state === 'running', 'Start the instance first.')
  need(!(s.images.find(m => m.id === i.ami)?.base ?? i.ami).startsWith('Windows'), 'EFS works with Linux only. Use FSx for Windows File Server on Windows.')
  need(!f.mounts.includes(instanceId), 'Already mounted.')
  const subnet = s.subnets.find(n => n.id === i.subnetId)
  const target = f.targets.find(t => { const n = s.subnets.find(x => x.id === t.subnetId); return n?.az === subnet?.az && n?.vpcId === subnet?.vpcId })
  need(target, `No mount target in ${subnet?.az} for this VPC. Create one first.`)
  need(allows(s, target!.groupId, 2049, { cidr: i.privateIp + '/32', groupId: groupsOf(i) }), 'mount.nfs4: Connection timed out. The mount target’s security group must allow TCP 2049 from this instance.')
  const block = aclBlock(s, i.subnetId, target!.subnetId, 2049)
  need(!block, 'mount.nfs4: Connection timed out. ' + block)
  return log(inFs(s, id, x => ({ ...x, mounts: [...x.mounts, instanceId] })), `Mount ${id} on ${instanceId}`, now)
}
export const unmountFileSystem = (s: State, id: string, instanceId: string, now = Date.now()): State => log(inFs(s, id, x => ({ ...x, mounts: x.mounts.filter(m => m !== instanceId) })), `Unmount ${id} from ${instanceId}`, now)
export function writeSharedFile(s: State, id: string, instanceId: string, name: string, now = Date.now()): State {
  const f = must(s.fileSystems, x => x.id === id, 'File system not found.')
  need(f.mounts.includes(instanceId) && s.instances.find(i => i.id === instanceId)?.state === 'running', 'Choose a running instance that has mounted this file system.')
  need(/^[\w.-]{1,60}$/.test(name), 'Use a simple file name such as report.txt.')
  return log(inFs(s, id, x => ({ ...x, files: [...x.files.filter(y => y.name !== name), { name, by: instanceId }] })), `Write ${name} to ${id}`, now)
}
export function deleteFileSystem(s: State, id: string, now = Date.now()): State {
  need(!s.fileSystems.find(f => f.id === id)?.mounts.length, 'Unmount the file system from every instance first.')
  return log({ ...s, fileSystems: s.fileSystems.filter(f => f.id !== id) }, 'DeleteFileSystem ' + id, now)
}

export function tickStorage(s: State, now = Date.now()): State {
  let changed = false
  const move = <T extends { since: number }>(list: T[], due: (x: T) => Partial<T> | null | undefined): T[] => list.flatMap(x => {
    const next = due(x)
    if (next === undefined) return [x]
    changed = true
    return next === null ? [] : [{ ...x, ...next }]
  })
  const volumes = move<Volume>(s.volumes, v => (v.state === 'creating' && now - v.since >= CREATE_MS ? { state: 'available' } : undefined))
  const snapshots = move<Snapshot>(s.snapshots, x => {
    if (x.deleted) return now - x.deleted >= s.binDays * 86400000 ? null : undefined
    if (x.state === 'pending' && now - x.since >= SNAPSHOT_MS) return { state: 'completed' }
    return x.tier === 'restoring' && now - x.since >= ARCHIVE_MS ? { tier: 'standard' } : undefined
  })
  const images = move<Image>(s.images, m => (m.state === 'pending' && now - m.since >= SNAPSHOT_MS ? { state: 'available' } : undefined))
  return changed ? { ...s, volumes, snapshots, images } : s
}
