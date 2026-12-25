import { parseAllDocuments, stringify } from 'yaml'
import { hash, need } from '../model'
import { clip, type Ctx, type Item } from './kit'

interface Deployment { name: string; n: number; image?: string; old?: string }
interface Release { name: string; chart: string; revision: number }
const table = (head: string[], rows: (string | number)[][]) => [head, ...rows].map(r => r.map((x, k) => String(x).padEnd(Math.max(...[head, ...rows].map(y => String(y[k]).length)) + 3)).join('').trimEnd()).join('\n')
const code = (x: string) => (hash(x) >>> 0).toString(36).slice(0, 5)
export const CHARTS: Record<string, { image: string; about: string }> = { 'bitnami/nginx': { image: 'nginx:1.29', about: 'Web server' }, 'bitnami/wordpress': { image: 'wordpress:6', about: 'Blog' }, 'prometheus-community/prometheus': { image: 'prometheus:3', about: 'Monitoring' }, 'eks/aws-load-balancer-controller': { image: 'aws-load-balancer-controller:2', about: 'Creates load balancers for Ingress and Service objects' } }
/** Runs one kubectl or helm command on a simulated cluster. */
export function kubectl(c: Ctx, id: string, line: string): string {
  const w = line.trim().match(/"[^"]*"|'[^']*'|\S+/g)?.map(x => x.replace(/^(["'])(.*)\1$/, '$2')) ?? [], tool = w.shift(), i = () => c.get(id)
  const flag = (k: string, or = '') => { const at = w.findIndex(x => x === '--' + k || x.startsWith(`--${k}=`)); if (at < 0) return or; const [x] = w.splice(at, 1); return x.includes('=') ? x.slice(x.indexOf('=') + 1) : w.splice(at, 1)[0] ?? '' }
  const pods = (): Deployment[] => i().d.pods, services = (): any[] => i().d.services ?? [], fargate = i().d.nodes === 'fargate', room = fargate ? 99 : i().d.count * 8
  const save = (list: Deployment[]) => { const used = list.reduce((a, p) => a + p.n, 0); need(used <= room, `FailedScheduling: 0/${i().d.count} nodes are available: too many pods. The nodes have room for ${room} pods here. Add nodes.`); c.patch(id, { pods: list }) }
  const names = (d: Deployment) => Array.from({ length: d.n }, (_, k) => `${d.name}-${code(d.name + (d.image ?? ''))}-${code(d.name + k + (d.image ?? ''))}`)
  const deployment = (name = '') => { const d = pods().find(x => x.name === name.replace(/^(deploy(ment)?(\.apps)?)\//, '')); need(d, `Error from server (NotFound): deployments.apps "${name}" not found`); return d! }
  const node = (k: number) => (fargate ? `fargate-ip-10-0-${k % 3}-${20 + k}` : `ip-10-0-${(k % i().d.count) + 1}-10.ap-south-1.compute.internal`)
  if (tool === 'helm') return helm()
  need(tool === 'kubectl' || tool === 'k', 'Start with kubectl or helm.')
  const out = flag('o') || (() => { const at = w.indexOf('-o'); return at < 0 ? '' : w.splice(at, 2)[1] })(), [verb, kind = '', name = ''] = [w[0], w[1], w[2]]
  switch (verb) {
    case 'get': {
      const all: Record<string, () => string> = {
        nodes: () => (fargate ? table(['NAME', 'STATUS', 'VERSION'], pods().flatMap(names).map((_p, k) => [node(k), 'Ready', 'v1.34'])) : table(['NAME', 'STATUS', 'ROLES', 'VERSION'], Array.from({ length: i().d.count }, (_, k) => [node(k), 'Ready', '<none>', 'v1.34']))),
        pods: () => { const list = pods().flatMap(d => names(d).map(p => [p, d] as const)); return list.length ? table(out === 'wide' ? ['NAME', 'READY', 'STATUS', 'NODE'] : ['NAME', 'READY', 'STATUS', 'RESTARTS'], list.map(([p], k) => [p, '1/1', 'Running', out === 'wide' ? node(k) : 0])) : 'No resources found in default namespace.' },
        deployments: () => (out === 'yaml' ? stringify(pods().filter(d => !name || d.name === name).map(d => ({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: d.name }, spec: { replicas: d.n, template: { spec: { containers: [{ name: d.name, image: d.image ?? 'coredns' }] } } } }))) : table(['NAME', 'READY', 'UP-TO-DATE', 'AVAILABLE'], pods().map(d => [d.name, `${d.n}/${d.n}`, d.n, d.n]))),
        services: () => table(['NAME', 'TYPE', 'CLUSTER-IP', 'EXTERNAL-IP', 'PORT(S)'], [['kubernetes', 'ClusterIP', '172.20.0.1', '<none>', '443/TCP'], ...services().map(x => [x.name, x.type, x.ip, x.type === 'LoadBalancer' ? x.host : '<none>', `${x.port}/TCP`])]),
        namespaces: () => table(['NAME', 'STATUS'], [['default', 'Active'], ['kube-system', 'Active']]), events: () => i().logs.slice(0, 10).join('\n') || 'No events found.',
      }
      const short: Record<string, string> = { no: 'nodes', node: 'nodes', po: 'pods', pod: 'pods', deploy: 'deployments', deployment: 'deployments', svc: 'services', service: 'services', ns: 'namespaces', all: 'all' }, k = short[kind] ?? kind
      if (k === 'all') return ['pods', 'services', 'deployments'].map(x => all[x]()).join('\n\n')
      need(all[k], `error: the server doesn't have a resource type "${kind}"`); return all[k]()
    }
    case 'create': case 'run': {
      if (verb === 'create' && !/^deploy/.test(kind)) throw new Error('Only "kubectl create deployment NAME --image=IMAGE" is simulated. Use apply for other objects.')
      const image = flag('image'), n = Number(flag('replicas', '1')), who = verb === 'run' ? w[1] : w[2]; need(who && image, 'error: required flag(s) "image" not set'); need(/^[a-z0-9-]+$/.test(who), 'The name must use lower case letters, digits and hyphens.'); need(!pods().some(x => x.name === who), `error: failed to create deployment: deployments.apps "${who}" already exists`); need(Number.isInteger(n) && n >= 0, 'Invalid replicas.')
      save([...pods(), { name: who, n, image }]); return `deployment.apps/${who} created`
    }
    case 'scale': { const n = Number(flag('replicas', 'x')), d = deployment(w[2] ?? w[1]); need(Number.isInteger(n) && n >= 0, 'error: --replicas=COUNT is required'); save(pods().map(x => (x === d ? { ...x, n } : x))); return `deployment.apps/${d.name} scaled` }
    case 'set': { const d = deployment(w[2]), image = (w[3] ?? '').split('=')[1]; need(kind === 'image' && image, 'Use: kubectl set image deployment/web web=nginx:1.29'); c.patch(id, { pods: pods().map(x => (x === d ? { ...x, image, old: x.image } : x)) }); return `deployment.apps/${d.name} image updated` }
    case 'rollout': { const d = deployment(w[2]); if (kind === 'status') return `deployment "${d.name}" successfully rolled out`; if (kind === 'undo') { need(d.old, 'error: no rollout history found'); c.patch(id, { pods: pods().map(x => (x === d ? { ...x, image: x.old, old: x.image } : x)) }); return `deployment.apps/${d.name} rolled back` } need(kind === 'restart', 'Use status, undo or restart.'); return `deployment.apps/${d.name} restarted` }
    case 'expose': { const type = flag('type', 'ClusterIP'), port = Number(flag('port', '80')); flag('target-port'); const d = deployment(w[2] ?? w[1]); need(!services().some(x => x.name === d.name), `Error: services "${d.name}" already exists`); add(d.name, type, port); return `service/${d.name} exposed` }
    case 'delete': {
      const [k, n] = kind.includes('/') ? kind.split('/') : [kind, name]
      if (/^(svc|service)/.test(k)) { need(services().some(x => x.name === n), `Error from server (NotFound): services "${n}" not found`); c.patch(id, { services: services().filter(x => x.name !== n) }); return `service "${n}" deleted` }
      if (/^po/.test(k)) { const d = pods().find(x => names(x).includes(n)); need(d, `Error from server (NotFound): pods "${n}" not found`); return `pod "${n}" deleted\nThe deployment ${d!.name} starts a new pod, because it wants ${d!.n}.` }
      const d = deployment(n); c.patch(id, { pods: pods().filter(x => x !== d) }); return `deployment.apps "${d.name}" deleted`
    }
    case 'logs': { const d = pods().find(x => x.name === kind.replace(/^deploy(ment)?\//, '') || names(x).includes(kind)); need(d, `error: pods "${kind}" not found`); return `${d!.image ?? 'coredns'} started\nListening on port 80\n10.0.1.20 - "GET / HTTP/1.1" 200` }
    case 'describe': { const d = pods().find(x => x.name === name || names(x).includes(name)); need(d, `Error from server (NotFound): "${name}" not found`); return `Name:       ${name}\nNamespace:  default\nImage:      ${d!.image ?? 'coredns'}\nReplicas:   ${d!.n} desired | ${d!.n} available\nEvents:     Scheduled, Pulled, Created, Started` }
    case 'top': return kind.startsWith('no') ? table(['NAME', 'CPU', 'MEMORY'], Array.from({ length: fargate ? 1 : i().d.count }, (_, k) => [node(k), 8 + (hash(node(k)) >>> 0) % 40 + '%', 20 + (hash(node(k) + 'm') >>> 0) % 50 + '%'])) : table(['NAME', 'CPU', 'MEMORY'], pods().flatMap(names).map(p => [p, (hash(p) >>> 0) % 90 + 'm', 20 + (hash(p + 'm') >>> 0) % 100 + 'Mi']))
    case 'version': return 'Client Version: v1.34\nServer Version: v1.34-eks'
    case 'apply': throw new Error('Use the "Apply manifest" action for YAML files.')
    default: throw new Error(`error: unknown command "${verb ?? ''}". Try: get, create deployment, scale, set image, rollout, expose, describe, logs, top, delete.`)
  }
  function add(n: string, type: string, port: number) { need(['ClusterIP', 'NodePort', 'LoadBalancer'].includes(type), 'The type must be ClusterIP, NodePort or LoadBalancer.'); c.patch(id, { services: [...services().filter(x => x.name !== n), { name: n, type, port, ip: `172.20.${(hash(n) >>> 0) % 250}.${(hash(n + 1) >>> 0) % 250}`, host: `k8s-${n}-${code(n)}.elb.ap-south-1.amazonaws.com` }] }) }
  function helm(): string {
    const list = (): Release[] => i().d.releases ?? [], [v, a, b] = w
    if (v === 'list' || v === 'ls') return table(['NAME', 'REVISION', 'STATUS', 'CHART'], list().map(r => [r.name, r.revision, 'deployed', r.chart]))
    if (v === 'search') return table(['CHART', 'DESCRIPTION'], Object.entries(CHARTS).map(([k, x]) => [k, x.about]))
    if (v === 'repo') return a === 'add' ? `"${b}" has been added to your repositories` : 'Update Complete. Happy Helming!'
    if (v === 'install' || v === 'upgrade') { need(a && CHARTS[b], `Error: chart "${b ?? ''}" not found. Try helm search repo.`); const old = list().find(r => r.name === a); need(v === 'upgrade' ? old : !old, v === 'upgrade' ? `Error: "${a}" has no deployed releases` : 'Error: INSTALLATION FAILED: cannot re-use a name that is still in use'); save([...pods().filter(x => x.name !== a), { name: a, n: 2, image: CHARTS[b].image }]); add(a, 'LoadBalancer', 80); c.patch(id, { releases: [...list().filter(r => r.name !== a), { name: a, chart: b, revision: (old?.revision ?? 0) + 1 }] }); return `NAME: ${a}\nSTATUS: deployed\nREVISION: ${(old?.revision ?? 0) + 1}` }
    if (v === 'uninstall' || v === 'delete') { need(list().some(r => r.name === a), `Error: uninstall: Release not loaded: ${a}`); c.patch(id, { releases: list().filter(r => r.name !== a), pods: pods().filter(x => x.name !== a), services: services().filter(x => x.name !== a) }); return `release "${a}" uninstalled` }
    throw new Error('Try: helm search repo, install NAME CHART, list, upgrade, uninstall.')
  }
}
/** kubectl apply -f: Deployments and Services. */
export function applyManifest(c: Ctx, i: Item, text: string): string {
  const out: string[] = []
  for (const doc of parseAllDocuments(text) as any[]) {
    need(!doc.errors?.length, 'error parsing the manifest: ' + clip(doc.errors?.[0]?.message.split('\n')[0] ?? '', 160)); const x = doc.toJS?.({ maxAliasCount: 20 }); if (!x) continue
    const name = x.metadata?.name; need(name && /^[a-z0-9-]+$/.test(name), 'error: metadata.name is required, in lower case.')
    const old = c.get(i.id).d
    if (x.kind === 'Deployment') { const had = old.pods.find((p: Deployment) => p.name === name), image = x.spec?.template?.spec?.containers?.[0]?.image, n = x.spec?.replicas ?? 1; need(image, 'error: spec.template.spec.containers[0].image is required.'); if (had) { kubectl(c, i.id, `kubectl scale deployment ${name} --replicas=${n}`); if (had.image !== image) kubectl(c, i.id, `kubectl set image deployment/${name} ${name}=${image}`.replace(`deployment/${name}`, `deployment/${name}`)) } else kubectl(c, i.id, `kubectl create deployment ${name} --image=${image} --replicas=${n}`); out.push(`deployment.apps/${name} ${had ? 'configured' : 'created'}`) }
    else if (x.kind === 'Service') { const target = x.spec?.selector?.app ?? name; if (!old.pods.some((p: Deployment) => p.name === target)) out.push(`Warning: no pods match the selector app=${target}.`); c.patch(i.id, { services: [...(old.services ?? []).filter((y: any) => y.name !== name), { name, type: x.spec?.type ?? 'ClusterIP', port: x.spec?.ports?.[0]?.port ?? 80, ip: '172.20.10.' + ((hash(name) >>> 0) % 250), host: `k8s-${name}-${code(name)}.elb.ap-south-1.amazonaws.com` }] }); out.push(`service/${name} ${(old.services ?? []).some((y: any) => y.name === name) ? 'configured' : 'created'}`) }
    else throw new Error(`error: the kind ${x.kind} is not simulated. Use Deployment or Service.`)
  }
  return out.join('\n') || 'error: no objects passed to apply'
}
export const MANIFEST = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: shop
spec:
  replicas: 3
  template:
    spec:
      containers:
        - name: shop
          image: nginx:1.29
---
apiVersion: v1
kind: Service
metadata:
  name: shop
spec:
  type: LoadBalancer
  selector:
    app: shop
  ports:
    - port: 80
`
