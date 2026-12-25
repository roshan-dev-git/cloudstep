// What you see inside an instance: its disk, its software, user data at first boot, and a small set of Linux commands.
// Nothing runs on a computer. The CloudShell engine handles files, pipes and the AWS CLI.
import { INSTANCE_TYPES, act, groupsOf, must, need, type Instance, type State } from '../model'
import { sendRequests } from './balancing'
import { interfacesOf, zoneOfInstance } from './compute'
import { GATEWAY_SERVICES, INTERFACE_SERVICES, TEST_IP, endpointBlocks, tracePath } from './network'
import { evaluatePolicies } from './iam'
import { execute, newTerm, readFile, writeFile, pathOf, type Host, type Term } from './shell'

export interface Guest {
  files: Record<string, string>; dirs: string[]; history: string[]
  packages: string[]; /** Services that start at boot. */ enabled: string[]
  /** The instance's `since` value at its last boot. */ bootedAt: number; /** When the operating system started. */ up: number
  /** Device names that have a file system, and where they are mounted. */ formatted: string[]; mounts: Record<string, string>
  stressFrom?: number; stressUntil?: number; /** Copied from an AMI, so the first boot keeps the files. */ imaged?: boolean
}
const WEB_ROOT = '/var/www/html', INDEX = WEB_ROOT + '/index.html', CLOUD_LOG = '/var/log/cloud-init-output.log', IMDS = '169.254.169.254'
const TOKEN = 'SIMULATED-IMDSV2-TOKEN'
export const osOf = (s: State, i: Instance) => s.images.find(m => m.id === i.ami)?.base ?? i.ami
export const userOf = (s: State, i: Instance) => (osOf(s, i).startsWith('Ubuntu') ? 'ubuntu' : osOf(s, i).startsWith('Windows') ? 'Administrator' : 'ec2-user')
export const hostName = (i: Instance) => 'ip-' + i.privateIp.replace(/\./g, '-') + '.ap-south-1.compute.internal'
const find = (s: State, id: string) => must(s.instances, i => i.id === id, 'Instance not found.')

function makeGuest(s: State, i: Instance): Guest {
  const home = '/home/' + userOf(s, i)
  return { files: { '/etc/os-release': `NAME="${osOf(s, i)}"\n`, '/etc/fstab': '' }, dirs: ['/', '/home', home, '/root', '/etc', '/tmp', '/var', '/var/log', '/var/www', WEB_ROOT, '/data', '/mnt'], history: [], packages: i.web ? ['httpd'] : [], enabled: i.web ? ['httpd'] : [], bootedAt: 0, up: 0, formatted: [], mounts: {} }
}
const update = (s: State, id: string, change: Partial<Guest>): State => ({ ...s, instances: s.instances.map(i => (i.id === id ? { ...i, guest: { ...(i.guest ?? makeGuest(s, i)), ...change } } : i)) })

/** The web page an instance serves. */
export const pageOf = (i: Instance) => i.guest?.files[INDEX] ?? `<h1>It works!</h1><p>Test page from ${i.name}. Write your own to ${INDEX}.</p>`

export interface Visit { ok: boolean; title: string; detail: string; html: string }
/** Opens http://address as a visitor on the internet would. */
export function visitInstance(s: State, id: string, scheme: 'http' | 'https' = 'http', port = scheme === 'http' ? 80 : 443): Visit {
  const path = tracePath(s, 'internet', id, port), why = [...path.steps].reverse().find(x => !x.ok)?.text ?? ''
  if (path.summary === 'Timed out') return { ok: false, title: 'This site can’t be reached: took too long to respond', detail: `Timeout. ${why} A timeout points to the network: security group, public address, route table or network ACL.`, html: '' }
  if (!path.ok || port !== 80) return { ok: false, title: 'This site can’t be reached: refused to connect', detail: `Connection refused. ${port === 80 ? why : 'The web server has no TLS certificate, so nothing listens on port ' + port + '.'} The packet arrived, so this is an application problem and not a security group problem.`, html: '' }
  return { ok: true, title: '200 OK', detail: '', html: pageOf(find(s, id)) }
}

// ---- Connecting ----
export type Method = 'connect' | 'session-manager' | 'ssh'
/** Returns why a connection fails, or ''. */
export function connectProblem(s: State, id: string, method: Method): string {
  const i = find(s, id)
  if (i.state !== 'running') return `The instance is ${i.state}. Start it first.`
  if (osOf(s, i).startsWith('Windows')) return 'This is a Windows instance. Connect with Remote Desktop (RDP) on port 3389. The simulator has no Windows desktop.'
  if (method === 'session-manager') {
    const role = s.roles.find(r => r.name === i.role)
    if (!role || !evaluatePolicies(s, role.policies, 'ssm:UpdateInstanceInformation').allowed) return 'SSM Agent is not online. Attach a role with the AmazonSSMManagedInstanceCore policy to this instance.'
    const out = ['ssm', 'internet'].map(to => tracePath(s, id, to, 443))
    return out.some(p => p.ok) ? '' : 'SSM Agent is not online. The instance needs a way out on port 443: the internet, a NAT gateway or an ssm interface endpoint. No inbound rule is needed.'
  }
  const path = tracePath(s, 'internet', id, 22), why = [...path.steps].reverse().find(x => !x.ok)?.text
  return path.ok ? '' : `Failed to connect to your instance: ${path.summary.toLowerCase()} on port 22. ${why}`
}

/** A host that reads and writes the instance's own disk and calls AWS as the instance's role. */
const diskHost = (real: Host, id: string): Host => ({
  confirm: real.confirm,
  get: () => {
    const s = real.get(), i = find(s, id), g = i.guest ?? makeGuest(s, i)
    return { ...s, shell: { files: g.files, dirs: g.dirs, history: g.history, done: [] }, session: i.role ? { kind: 'role', name: i.role, from: i.id, mfa: false, expires: Infinity, back: { kind: 'root' } } : null }
  },
  set: next => { const now = real.get(); real.set(update({ ...next, session: now.session, shell: now.shell }, id, { files: next.shell.files, dirs: next.shell.dirs, history: next.shell.history })) },
})
export interface Session { term: Term; host: Host; /** Instance in use, or '' for your own computer. */ at: () => string }

function terminal(real: Host, id: string, root: boolean, leave: () => boolean, hop: (id: string) => void): { term: Term; host: Host } {
  const host = diskHost(real, id), first = find(real.get(), id), user = userOf(real.get(), first), home = '/home/' + user
  const term: Term = { ...newTerm(), home, cwd: root ? '/' : home, lines: [] }
  const name = (n: string) => { term.env = { HOME: n === 'root' ? '/root' : home, USER: n, AWS_REGION: 'ap-south-1' }; term.home = term.env.HOME }
  name(root ? 'root' : user)
  term.label = () => `[${term.env.USER}@${hostName(first).split('.')[0]} ${term.cwd === term.home ? '~' : term.cwd.split('/').pop() || '/'}]${term.env.USER === 'root' ? '#' : '$'}`
  term.guard = path => need(term.env.USER === 'root' || path.startsWith(home + '/') || path.startsWith('/tmp/'), `bash: ${path}: Permission denied`)
  const me = () => find(real.get(), id), guest = () => me().guest!, admin = (what: string) => need(term.env.USER === 'root', `${what}: Permission denied. Run it with sudo.`)
  const set = (change: Partial<Guest>, more: Partial<Instance> = {}) => { const s = update(real.get(), id, change); real.set({ ...s, instances: s.instances.map(i => (i.id === id ? { ...i, ...more } : i)) }) }
  const online = () => tracePath(real.get(), id, 'internet', 443)
  const disks = () => { const s = real.get(); return s.volumes.flatMap(v => v.attachments.filter(a => a.instanceId === id).map(a => ({ dev: a.device === '/dev/xvda' ? '/dev/xvda' : a.device.replace('/dev/sd', '/dev/xvd'), size: v.size }))) }
  const device = (d = '') => must(disks(), x => x.dev === d.replace('/dev/sd', '/dev/xvd'), `${d || 'device'}: No such device. Run lsblk to list the disks.`).dev

  function curl(a: string[]): string {
    const url = (a.find((v, n) => /^(https?:\/\/)?\w[\w.-]*(:\d+)?(\/|$)/.test(v) && !['-X', '-H', '-o'].includes(a[n - 1])) ?? '').replace(/^https?:\/\//, ''), slash = url.indexOf('/'), at = slash < 0 ? url : url.slice(0, slash), path = slash < 0 ? '/' : url.slice(slash), s = real.get(), i = me()
    need(at, 'curl: try curl http://localhost')
    if (at === IMDS) {
      if (path === '/latest/api/token') { need(a.includes('PUT'), 'HTTP 405: request the token with -X PUT'); return TOKEN }
      need(a.some((v, n) => a[n - 1] === '-H' && v.replace(/\s/g, '') === 'X-aws-ec2-metadata-token:' + TOKEN), 'HTTP 401 Unauthorized. IMDSv2 needs a token first:\nTOKEN=$(curl -X PUT http://169.254.169.254/latest/api/token -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")\ncurl -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/')
      if (path.startsWith('/latest/user-data')) return i.userData ?? fail404()
      const eth = interfacesOf(s, i), group = s.groups.filter(g => groupsOf(i).includes(g.id))
      const facts: Record<string, string> = {
        'ami-id': i.ami, hostname: hostName(i), 'instance-id': i.id, 'instance-type': i.type, 'instance-life-cycle': i.spot ? 'spot' : 'on-demand', 'local-ipv4': i.privateIp, mac: eth[0].mac, 'placement/availability-zone': zoneOfInstance(s, i), 'security-groups': group.map(g => g.name).join('\n'),
        ...(i.publicIp ? { 'public-ipv4': i.publicIp } : {}), ...(i.partition ? { 'placement/partition-number': String(i.partition) } : {}), ...(i.key ? { 'public-keys/': '0=' + i.key } : {}),
        ...(i.role ? { 'iam/security-credentials/': i.role, ['iam/security-credentials/' + i.role]: JSON.stringify({ Code: 'Success', Type: 'AWS-HMAC', AccessKeyId: 'SIMULATED', Token: 'SIMULATED', Expiration: 'rotated automatically' }, null, 2) } : {}),
      }
      const key = path.replace(/^\/latest\/meta-data\/?/, '')
      return key ? facts[key] ?? facts[key + '/'] ?? fail404() : Object.keys(facts).join('\n')
    }
    const [name, p = '80'] = at.split(':')
    if (['localhost', '127.0.0.1', i.privateIp].includes(name)) return i.web && p === '80' ? pageOf(i) : no(`curl: (7) Failed to connect to ${name} port ${p}: Connection refused`)
    const other = s.instances.find(x => x.privateIp === name && x.state === 'running') ?? s.instances.find(x => x.publicIp === name), lb = s.loadBalancers.find(l => l.dns === name)
    if (lb) { const r = sendRequests(s, lb.id, { port: 80, host: name, path, count: 1, client: i.privateIp }), hit = Object.keys(r.hits)[0]; return hit ? pageOf(find(s, hit)) : `${r.status}: ${r.detail}` }
    if (other) { const r = tracePath(s, other.publicIp === name ? 'internet' : id, other.id, Number(p)); return r.ok ? pageOf(other) : no(`curl: (${r.summary === 'Timed out' ? 28 : 7}) ${r.summary}. ${[...r.steps].reverse().find(x => !x.ok)?.text}`) }
    const out = online()
    return out.ok ? `<!doctype html><title>${name}</title> (the simulator does not contact real websites)` : no(`curl: (28) Connection timed out. ${[...out.steps].reverse().find(x => !x.ok)?.text}`)
  }
  const fail404 = (): never => { throw new Error('404 - Not Found') }, no = (text: string): never => { throw new Error(text) }

  function service(verb: string, unit: string): string {
    const n = unit.replace('.service', '').replace('apache2', 'httpd').replace('nginx', 'httpd'), i = me(), g = guest()
    need(n && g.packages.includes(n), `Failed to ${verb} ${unit || 'service'}: Unit ${unit}.service not found. Install it first.`)
    if (verb === 'status') return `● ${unit}.service\n   Loaded: loaded (${g.enabled.includes(n) ? 'enabled' : 'disabled'})\n   Active: ${i.web ? 'active (running)' : 'inactive (dead)'}`
    admin('systemctl')
    if (verb === 'start' || verb === 'restart') set({}, { web: true })
    else if (verb === 'stop') set({}, { web: false })
    else if (verb === 'enable') { set({ enabled: [...new Set([...g.enabled, n])] }); return `Created symlink /etc/systemd/system/multi-user.target.wants/${unit}.service.` }
    else if (verb === 'disable') set({ enabled: g.enabled.filter(x => x !== n) })
    else no('Use start, stop, restart, enable, disable or status.')
    return ''
  }
  function install(tool: string, a: string[]): string {
    const [verb, ...names] = a.filter(x => !x.startsWith('-')), right = osOf(real.get(), me()).startsWith('Ubuntu') ? 'apt' : 'dnf'
    if ((tool.startsWith('apt') ? 'apt' : 'dnf') !== right) no(`${tool}: command not found. This system uses ${right === 'apt' ? 'apt' : 'yum or dnf'}.`)
    admin(tool)
    if (['install', 'update', 'upgrade'].includes(verb)) { const out = online(); need(out.ok, `Cannot reach the package repository: timed out. ${[...out.steps].reverse().find(x => !x.ok)?.text}`) }
    if (verb === 'update' || verb === 'upgrade') return 'Metadata cache created. Nothing to do. Complete!'
    need((verb === 'install' || verb === 'remove') && names.length, `Use ${tool} update, or ${tool} install NAME`)
    const list = names.map(x => (['apache2', 'nginx', 'httpd'].includes(x) ? 'httpd' : x)), g = guest()
    // Ubuntu starts a web server as soon as it is installed. Amazon Linux waits for systemctl.
    const auto = right === 'apt' && list.includes('httpd')
    if (verb === 'remove') set({ packages: g.packages.filter(x => !list.includes(x)), enabled: g.enabled.filter(x => !list.includes(x)) }, list.includes('httpd') ? { web: false } : {})
    else set({ packages: [...new Set([...g.packages, ...list])], enabled: auto ? [...new Set([...g.enabled, 'httpd'])] : g.enabled }, auto ? { web: true } : {})
    return `${verb === 'install' ? 'Installed' : 'Removed'}:\n  ${names.join(' ')}\nComplete!`
  }

  term.extra = (op, a, input) => {
    const s = real.get(), i = me(), t = INSTANCE_TYPES[i.type]
    if (!guest()) set({})
    switch (op) {
      case 'help': return 'Instance commands: sudo, sudo su, exit, yum/dnf/apt install, systemctl, curl, lsblk, mkfs, mount, umount, df, free, nproc, uptime, uname, ip, hostname, ps, ping, ssh, stress, reboot\nFile commands: ls cd cat echo touch mkdir cp mv rm grep head tail wc, with >, >>, | and &&\nAWS CLI: works when the instance has an IAM role.\nTry: curl http://localhost'
      case 'sudo': {
        if (['su', '-i', '-s'].includes(a[0])) { name('root'); return '' }
        const old = term.env.USER
        name('root')
        try { return execute(term, host, a.map(quote).join(' ')) } finally { name(old) }
      }
      case 'bash': case 'sh': return a[0] === '-c' ? execute(term, host, a[1] ?? '') : readFile(host, pathOf(term, a[0] ?? '')).split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => execute(term, host, l)).filter(Boolean).join('\n')
      case 'exit': case 'logout': if (term.env.USER === 'root' && !root) { name(user); return '' } return leave() ? 'logout' : 'Session closed. Connect again to continue.'
      case 'whoami': return term.env.USER
      case 'id': return term.env.USER === 'root' ? 'uid=0(root)' : `uid=1000(${user}) groups=${user},wheel`
      case 'hostname': return hostName(i)
      case 'uname': return a[0] === '-a' ? `Linux ${hostName(i)} 6.1.0 x86_64 GNU/Linux` : 'Linux'
      case 'nproc': return String(t.cpu)
      case 'uptime': return `up ${Math.max(0, Math.floor((Date.now() - guest().up) / 1000))} seconds, load average: ${(guest().stressUntil ?? 0) > Date.now() ? t.cpu.toFixed(2) : '0.05'}`
      case 'free': return `       total   used   free\nMem:   ${t.memory}Gi     ${(t.memory * 0.2).toFixed(1)}Gi  ${(t.memory * 0.8).toFixed(1)}Gi`
      case 'ps': return ['PID  COMMAND', '1    systemd', '812  sshd', ...(i.web ? ['1024 httpd'] : []), ...((guest().stressUntil ?? 0) > Date.now() ? ['2048 stress'] : [])].join('\n')
      case 'ip': case 'ifconfig': return interfacesOf(s, i).map(e => `${e.device}: inet ${e.ip}  ether ${e.mac}`).join('\n') + '\nThe public IPv4 address is not shown here. The internet gateway translates it.'
      case 'yum': case 'dnf': case 'apt': case 'apt-get': return install(op, a)
      case 'systemctl': return service(a[0] ?? '', a[1] ?? '')
      case 'service': return service(a[1] ?? '', a[0] ?? '')
      case 'curl': case 'wget': return curl(a)
      case 'ping': { const out = online(); return out.ok || s.instances.some(x => x.privateIp === a[0]) ? `64 bytes from ${a[0]}: icmp_seq=1 time=12 ms (simulated)` : no('100% packet loss') }
      case 'chmod': case 'chown': case 'sleep': case 'sync': return ''
      case 'lsblk': return ['NAME   SIZE  MOUNTPOINT', ...disks().map(d => `${d.dev.slice(5)}   ${d.size}G   ${d.dev === '/dev/xvda' ? '/' : guest().mounts[d.dev] ?? ''}`), ...(t.store ? [`nvme1n1 ${t.store}G  (instance store, lost on stop)`] : [])].join('\n')
      case 'file': { const d = device(a.find(x => x.startsWith('/dev/'))); return `${d}: ${d === '/dev/xvda' || guest().formatted.includes(d) ? 'SGI XFS filesystem data' : 'data'}` }
      case 'mkfs': case 'mkfs.xfs': case 'mkfs.ext4': { admin(op); const d = device(a.find(x => x.startsWith('/dev/'))); need(d !== '/dev/xvda', d + ' is mounted; will not make a filesystem here!'); need(!guest().formatted.includes(d) || a.includes('-f'), d + ' already has a filesystem. Use -f to erase it.'); set({ formatted: [...new Set([...guest().formatted, d])] }); return 'Filesystem created on ' + d }
      case 'mount': {
        if (!a.length || a[0] === '-a') return Object.entries(guest().mounts).map(([d, p]) => `${d} on ${p}`).join('\n')
        const fsx = /^(fsx-[\w-]+)\.fsx\./.exec(a.find(x => x.includes('.fsx.')) ?? '')?.[1]
        if (fsx) { admin(op); const at = pathOf(term, a.at(-1)!), x = host.get().items.find(y => y.id === fsx); need(x, 'mount: failed to resolve the file system.'); need(x!.d.type !== 'windows', 'mount error: this file system uses SMB. Connect to it from Windows.'); need(guest().dirs.includes(at), `mount: ${at}: mount point does not exist.`); set({ mounts: { ...guest().mounts, [fsx]: at }, files: { ...guest().files, ...Object.fromEntries(Object.entries<string>(x!.d.data ?? {}).map(([k, v]) => [at + '/' + k, v])) } }); return '' }
        admin(op); const d = device(a[0]), p = pathOf(term, a[1] ?? ''); need(guest().formatted.includes(d), `mount: ${p}: wrong fs type. Create one with mkfs -t xfs ${d}`); need(guest().dirs.includes(p), `mount: ${p}: mount point does not exist.`)
        set({ mounts: { ...guest().mounts, [d]: p } }); return ''
      }
      case 'umount': admin(op); set({ mounts: Object.fromEntries(Object.entries(guest().mounts).filter(([d, p]) => d !== a[0] && p !== a[0])) }); return ''
      case 'df': return ['Filesystem  Size  Mounted on', ...disks().filter(d => d.dev === '/dev/xvda' || guest().mounts[d.dev]).map(d => `${d.dev}   ${d.size}G    ${guest().mounts[d.dev] ?? '/'}`)].join('\n')
      case 'stress': { const at = a.indexOf('--timeout'), sec = Math.min(600, Number(at < 0 ? 120 : a[at + 1]) || 120); set({ stressFrom: Date.now(), stressUntil: Date.now() + sec * 1000 }); return `stress: dispatching hogs. CPU is at 100% for ${sec} seconds. Watch the Monitoring tab.` }
      case 'reboot': admin(op); real.set(act(real.get(), id, 'reboot')); leave(); return 'Connection closed. The instance is rebooting.'
      case 'shutdown': case 'poweroff': admin(op); real.set(act(real.get(), id, 'stop')); leave(); return 'Connection closed. The instance is stopping.'
      case 'ssh': { hop(sshTarget(s, a, id)); return `Connected to ${a.find(x => x.includes('@'))}. Type exit to come back.` }
      case 'tee': { const p = pathOf(term, a.filter(x => x !== '-a')[0] ?? ''); term.guard!(p); writeFile(host, p, input, a.includes('-a')); return input }
      case 'aws': if (!i.role && !term.keyId && a[0] !== 'configure') no('Unable to locate credentials. Do not run aws configure with personal keys on an instance. Attach an IAM role to it instead.')
        if (a[0] !== 'configure') { const out = online(); const word = a[0] ?? '', service = word.startsWith('s3') ? 's3' : ({ cloudwatch: 'monitoring', stepfunctions: 'states' } as Record<string, string>)[word] ?? word, known = [...GATEWAY_SERVICES, ...INTERFACE_SERVICES].includes(service), private_ = known && tracePath(s, id, service, 443); if (!out.ok && !(private_ && private_.ok)) no(`Connect timeout on endpoint URL. ${[...out.steps].reverse().find(x => !x.ok)?.text}`)
          if (service === 's3' && a[1] !== 'mb') { const at = a.findIndex(x => x.startsWith('s3://')), way = a[1] === 'ls' ? 's3:ListBucket' : a[1] === 'rm' || a[1] === 'delete-object' ? 's3:DeleteObject' : /^(cp|sync|mv|presign)$/.test(a[1] ?? '') ? (at === 2 ? 's3:GetObject' : 's3:PutObject') : a[1] === 'put-object' ? 's3:PutObject' : 's3:GetObject', stop = endpointBlocks(s, id, 's3', way, 'arn:aws:s3:::' + (at > 0 ? a[at].slice(5) : '*')); if (stop) no(`An error occurred: ${stop}`) } }
    }
    return undefined
  }
  return { term, host }
}
const quote = (x: string) => (/^[\w./:=@%+-]+$/.test(x) ? x : "'" + x.replace(/'/g, '"') + "'")
/** Checks an ssh command and returns the instance it reaches. */
function sshTarget(s: State, a: string[], from: string): string {
  const [user, address] = (a.find((x, n) => x.includes('@') && a[n - 1] !== '-i') ?? '').split('@')
  need(address, 'usage: ssh -i key.pem user@address')
  const i = s.instances.find(x => x.publicIp === address || (from && x.privateIp === address) || (x.publicIp && address.startsWith('ec2-' + x.publicIp.replace(/\./g, '-'))))
  if (!i) throw new Error(`ssh: connect to host ${address} port 22: Connection timed out.${/^(10|172|192)\./.test(address) ? ' A private address only works from inside the VPC.' : ''}`)
  const path = tracePath(s, from && i.privateIp === address ? from : 'internet', i.id, 22)
  need(path.ok, `ssh: connect to host ${address} port 22: ${path.summary === 'Timed out' ? 'Connection timed out' : path.summary}\nHint: ${[...path.steps].reverse().find(x => !x.ok)?.text}`)
  const key = a[a.indexOf('-i') + 1], name = key?.split('/').pop()?.replace(/\.pem$/, '')
  need(a.includes('-i') && i.key && name === i.key, `${user}@${address}: Permission denied (publickey).${i.key ? ` This instance trusts the key pair ${i.key}.` : ' This instance was launched without a key pair.'}`)
  need(user === userOf(s, i), `${user}@${address}: Permission denied (publickey). The user name for this AMI is ${userOf(s, i)}.`)
  return i.id
}

/** Opens a session on an instance. With no id it starts on your own computer, which only has ssh and your key files. */
export function openSession(real: Host, id: string): Session {
  const stack: { id: string; term: Term; host: Host }[] = []
  const session: Session = { term: undefined!, host: undefined!, at: () => stack[stack.length - 1]?.id ?? '' }
  const show = () => { const x = stack[stack.length - 1]; session.term = x.term; session.host = x.host }
  const push = (to: string) => {
    if (to && !find(real.get(), to).guest) real.set(update(real.get(), to, {}))
    const x = to ? terminal(real, to, false, () => { if (stack.length < 2) return false; const old = stack.pop()!; show(); session.term.lines = [...old.term.lines]; return true }, push) : laptop()
    const lines = stack[stack.length - 1]?.term.lines ?? []
    stack.push({ id: to, ...x }); show()
    session.term.lines = [...lines, ...(to ? [[`   ,     #_\n   ~\\_  ####_        ${osOf(real.get(), find(real.get(), to))}\n  ~~  \\_#####\\\n  ~~     \\###|       Simulated session. Type help for commands.`, 'note'] as Term['lines'][number]] : [])]
  }
  function laptop(): { term: Term; host: Host } {
    let shell = { files: Object.fromEntries(real.get().keyPairs.map(k => [`/home/you/${k.name}.pem`, 'SIMULATED PRIVATE KEY\n'])), dirs: ['/', '/home', '/home/you'], history: [] as string[], done: [] as string[] }
    const safe = new Set<string>(), term: Term = { ...newTerm(), home: '/home/you', cwd: '/home/you', env: { HOME: '/home/you', USER: 'you' }, lines: [['This is your own computer, simulated. Your key files are here: type ls.', 'note']] }
    const host: Host = { confirm: real.confirm, get: () => ({ ...real.get(), shell }), set: next => { shell = next.shell } }
    term.label = () => 'you@laptop ~ %'
    term.extra = (op, a) => {
      if (op === 'help') return 'ls, cat, chmod 400 key.pem, ssh -i key.pem user@address, curl http://address'
      if (op === 'chmod') { readFile(host, pathOf(term, a[1] ?? '')); if (/^0?[46]00$/.test(a[0])) safe.add(pathOf(term, a[1])); else safe.delete(pathOf(term, a[1])); return '' }
      if (op === 'curl') { const s = real.get(), i = s.instances.find(x => x.publicIp && a.join(' ').includes(x.publicIp)); if (!i) throw new Error('curl: (28) Connection timed out'); const v = visitInstance(s, i.id); if (!v.ok) throw new Error('curl: ' + v.detail); return v.html }
      if (op === 'ssh') {
        const key = a[a.indexOf('-i') + 1]
        if (a.includes('-i')) { const k = pathOf(term, key ?? ''); readFile(host, k); need(safe.has(k), `WARNING: UNPROTECTED PRIVATE KEY FILE!\nPermissions 0644 for '${key}' are too open. This private key will be ignored.\nRun: chmod 400 ${key}`) }
        push(sshTarget(real.get(), a, '')); return ''
      }
      if (['aws', 'sudo', 'yum'].includes(op)) throw new Error(`${op}: this is your computer, not the instance. Connect with ssh first.`)
      return undefined
    }
    return { term, host }
  }
  push(id)
  return session
}

// ---- Boot ----
function runUserData(state: State, id: string): State {
  let s = state
  const real: Host = { get: () => s, set: next => { s = next }, confirm: () => true }, script = find(s, id).userData ?? '', out: string[] = []
  const { term, host } = terminal(real, id, true, () => false, () => { throw new Error('ssh is not available in user data.') })
  if (!script.trimStart().startsWith('#!')) out.push('Unhandled non-multipart (text/x-not-multipart) userdata: the script must start with #!/bin/bash')
  else for (const line of script.split('\n').slice(1).map(l => l.trim()).filter(l => l && !l.startsWith('#'))) {
    out.push('+ ' + line)
    try { const text = execute(term, host, line); if (text) out.push(text) } catch (e) { out.push((e as Error).message) }
  }
  const g = find(s, id).guest!
  return update(s, id, { files: { ...g.files, [CLOUD_LOG]: out.join('\n') + '\n' } })
}
/** Handles every start of the operating system: first boot runs user data, later boots start enabled services only. */
export function tickGuest(state: State, now = Date.now()): State {
  let s = state
  for (const i of state.instances) {
    if (i.state !== 'running' || i.guest?.bootedAt === i.since) continue
    const g = i.guest ?? makeGuest(s, i), first = !g.bootedAt
    if (i.hibernated) { s = { ...update(s, i.id, { bootedAt: i.since }) }; s = { ...s, instances: s.instances.map(x => (x.id === i.id ? { ...x, hibernated: undefined } : x)) }; continue }
    // Mounts made by hand are gone after a restart. Only the root volume mounts itself.
    s = update({ ...s, instances: s.instances.map(x => (x.id === i.id ? { ...x, web: first && !g.imaged ? x.web : g.enabled.includes('httpd') || (first && x.web) } : x)) }, i.id, { ...g, bootedAt: i.since, up: now, mounts: {}, stressUntil: undefined, imaged: undefined })
    if (first && i.userData) s = runUserData(s, i.id)
  }
  return s
}
/** Text shown by "Get system log". */
export function systemLog(s: State, i: Instance): string {
  if (!i.guest?.bootedAt) return 'No output yet. The instance has not finished its first boot.'
  return [`[    0.000000] Linux version 6.1.0 (${osOf(s, i)})`, `[    1.204000] ${i.type}: ${INSTANCE_TYPES[i.type].cpu} vCPU, ${INSTANCE_TYPES[i.type].memory} GiB memory`, `[    3.118000] cloud-init: ${i.userData ? 'user data ran once, at the first boot' : 'no user data'}`, i.guest.files[CLOUD_LOG] ?? '', `${hostName(i)} login:`].filter(Boolean).join('\n')
}
/** Average CPU in percent, 0 to 100. */
export function cpuOf(i: Instance, now = Date.now()): number {
  if (i.state !== 'running') return 0
  if ((i.guest?.stressUntil ?? 0) > now && (i.guest?.stressFrom ?? 0) <= now) return 99
  const seed = parseInt(i.id.slice(-2), 16)
  return Math.round(12 + 6 * Math.sin((now / 5000 + seed) / 4) + 3 * Math.sin((now / 5000) * 3 + seed))
}
export { TEST_IP }
