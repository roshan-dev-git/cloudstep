import { useState } from 'react'
import { AMIS, TYPES, type State } from '../model'
import { AHEAD_MS, COOLDOWN_MS, DAY_MS, forecast, machineOf, putScalingPolicy, removeScalingPolicy, startRefresh, addListener, addListenerRule, averageCpu, balancersOf, createAsg, createLoadBalancer, createTargetGroup, createTemplate, deleteAsg, deleteLoadBalancer, deleteTargetGroup, deleteTemplate, deregisterTarget, members, registerTarget, removeListener, removeListenerRule, sendRequests, setCrossZone, setWebServer, targetHealth, updateAsg, updateTargetGroup, type Listener, type Reply } from '../sim/balancing'
import { perform, run, useNow } from '../store'
import { Actions, Check, Drawer, Facts, Field, Form, Note, Options, Panel, Status, Table, Tabs, all, go, num, text } from '../ui'

const nameOf = (s: State, id: string) => [...s.instances, ...s.items, ...s.loadBalancers].find(i => i.id === id)?.name ?? id
const zoneOf = (s: State, id: string) => s.subnets.find(n => n.id === s.instances.find(i => i.id === id)?.subnetId)?.az
const subnetChecks = (s: State) => s.subnets.map(n => <Check key={n.id} name="subnet" value={n.id} label={`${n.name} · ${n.az} · ${s.vpcs.find(v => v.id === n.vpcId)?.name}`} />)
const amiOptions = (s: State): [string, string][] => [...AMIS.map((a): [string, string] => [a, a]), ...s.images.filter(m => m.state === 'available').map((m): [string, string] => [m.id, `${m.name} (my AMI)`])]

export function LoadBalancers({ state }: { state: State }) {
  const now = useNow()
  const [selected, setSelected] = useState(''), [tab, setTab] = useState<'Listeners' | 'Send requests' | 'Details'>('Listeners'), [reply, setReply] = useState<Reply>(), [type, setType] = useState('application')
  const lb = state.loadBalancers.find(l => l.id === selected) ?? state.loadBalancers[0], group = (id: string) => state.targetGroups.find(g => g.id === id)?.name ?? id
  const groupsFor = (kind: string) => state.targetGroups.filter(g => (g.protocol === 'HTTP') === (kind === 'application')).map((g): [string, string] => [g.id, g.name])
  const alb = lb?.type === 'application'
  return (
    <>
      <h1>Load balancers</h1>
      <Panel title={`Load balancers (${state.loadBalancers.length})`} actions={<Actions disabled={!lb} items={lb ? [
        [lb.crossZone ? 'Turn off cross-zone load balancing' : 'Turn on cross-zone load balancing', () => perform('Attributes updated.', s => setCrossZone(s, lb.id, !lb.crossZone), 'elasticloadbalancing:ModifyLoadBalancerAttributes')],
        ['Delete load balancer', () => { if (confirm(`Delete ${lb.name}?`)) perform('Load balancer deleted.', s => deleteLoadBalancer(s, lb.id), 'elasticloadbalancing:DeleteLoadBalancer') }],
      ] : []} />}>
        <Table head={['Name', 'Type', 'Scheme', 'State', 'Zones']} empty="No load balancers. Create a target group first, then a load balancer." rows={state.loadBalancers.map(l => ({ key: l.id, selected: l === lb, onClick: () => { setSelected(l.id); setReply(undefined) }, cells: [<button className="link">{l.name}</button>, l.type, l.scheme, <Status value={l.state} />, l.subnetIds.map(id => state.subnets.find(n => n.id === id)?.az).join(', ')] }))} />
      </Panel>
      {lb && <Panel title={`Load balancer: ${lb.name}`}>
        <Tabs tabs={['Listeners', 'Send requests', 'Details'] as const} value={tab} onChange={setTab} />
        {tab === 'Details' && <Facts items={[['DNS name', lb.dns], ['Security group', state.groups.find(g => g.id === lb.groupId)?.name ?? 'None'], ['Cross-zone load balancing', lb.crossZone ? 'On' : 'Off'], ['VPC', state.vpcs.find(v => v.id === lb.vpcId)?.name], ['Static IP per zone', alb ? 'No. Use the DNS name' : 'Yes']]} />}
        {tab === 'Listeners' && <>
          {lb.listeners.map(l => <div className="sub" key={l.port}>
            <h3>{l.protocol}:{l.port} {l.certificate && <small>certificate {l.certificate}</small>} {l.auth && <small>· sign-in with {nameOf(state, l.auth)}</small>}</h3>
            <Table head={['Priority', 'If', 'Then', 'Actions']} empty="" rows={[...l.rules.map((r, i) => ({ key: r.id, cells: [i + 1, [r.host && 'host is ' + r.host, r.path && 'path is ' + r.path].filter(Boolean).join(' and '), 'Forward to ' + group(r.groupId), <button onClick={() => perform('Rule deleted.', s => removeListenerRule(s, lb.id, l.port, r.id), 'elasticloadbalancing:DeleteRule')}>Delete rule</button>] })),
              { key: 'default', cells: ['Default', 'No other rule matches', l.action === 'redirect' ? 'Redirect to HTTPS (301)' : 'Forward to ' + group(l.action), <button onClick={() => { if (confirm(`Delete the listener on port ${l.port}?`)) perform('Listener deleted.', s => removeListener(s, lb.id, l.port), 'elasticloadbalancing:DeleteListener') }}>Delete listener</button>] }]} />
          </div>)}
          {!lb.listeners.length && <p className="muted">No listeners, so the load balancer refuses every connection.</p>}
          {alb && lb.listeners.length > 0 && <details><summary>Add rule</summary><Form submit="Add rule" onSubmit={d => run(s => addListenerRule(s, lb.id, num(d, 'port'), { path: text(d, 'path'), host: text(d, 'host'), groupId: text(d, 'group') }), 'elasticloadbalancing:CreateRule')}>
            <Field label="Listener"><Options name="port" items={lb.listeners.map(l => [String(l.port), `${l.protocol}:${l.port}`])} /></Field>
            <Field label="Path pattern"><input name="path" defaultValue="/api/*" /></Field><Field label="Host name" hint="Leave empty to match any host."><input name="host" placeholder="api.example.com" /></Field>
            <Field label="Forward to"><Options name="group" items={groupsFor(lb.type)} /></Field></Form></details>}
          <details><summary>Add listener</summary><Form submit="Add listener" onSubmit={d => run(s => addListener(s, lb.id, { port: num(d, 'port'), protocol: text(d, 'protocol') as Listener['protocol'], certificate: ['HTTPS', 'TLS'].includes(text(d, 'protocol')) ? text(d, 'certificate') : undefined, auth: text(d, 'auth') || undefined, action: text(d, 'action') }), 'elasticloadbalancing:CreateListener')}>
            <Field label="Protocol"><Options name="protocol" items={alb ? [['HTTPS', 'HTTPS'], ['HTTP', 'HTTP']] : [['TCP', 'TCP'], ['TLS', 'TLS, decrypted here'], ['UDP', 'UDP']]} /></Field><Field label="Port"><input name="port" type="number" defaultValue={alb ? 443 : 8080} /></Field>
            <Field label={`Certificate domains (${alb ? 'HTTPS' : 'TLS'})`} hint="Several certificates, separated by commas, work on one listener through SNI. A Classic Load Balancer can hold only one."><input name="certificate" defaultValue="www.example.com" /></Field>
            {alb && <Field label="Sign users in with Cognito (HTTPS)"><Options name="auth" none="No sign-in" items={state.items.filter(i => i.kind === 'pool').map(i => [i.id, i.name])} /></Field>}
            <Field label="Default action"><Options name="action" items={[...groupsFor(lb.type).map(([id, n]): [string, string] => [id, 'Forward to ' + n]), ...(alb ? [['redirect', 'Redirect HTTP to HTTPS'] as [string, string]] : [])]} /></Field></Form></details>
        </>}
        {tab === 'Send requests' && <>
          <Form keep submit="Send requests" onSubmit={d => { try { setReply(sendRequests(state, lb.id, { port: num(d, 'port'), host: text(d, 'host'), path: text(d, 'path'), count: num(d, 'count'), client: text(d, 'client'), token: text(d, 'token') })); return '' } catch (e) { setReply(undefined); return (e as Error).message } }}>
            <Field label="Port"><input name="port" type="number" defaultValue={lb.listeners[0]?.port ?? 80} /></Field>
            {alb && <><Field label="Host header"><input name="host" defaultValue="www.example.com" /></Field><Field label="Path"><input name="path" defaultValue="/" /></Field></>}
            {!alb && <><input type="hidden" name="path" value="/" /><input type="hidden" name="host" value="" /></>}
            <Field label="Number of requests"><input name="count" type="number" defaultValue="100" /></Field><Field label="Client" hint="With sticky sessions, one client stays on one target."><input name="client" defaultValue="browser-1" /></Field>
            {lb.listeners.some(l => l.auth) && <Field label="Cognito ID token"><input name="token" autoCapitalize="off" /></Field>}
          </Form>
          {reply && <div role="status"><p className={reply.ok ? 'success' : 'error'}><b>{reply.status}</b> · {reply.detail}{reply.group && ` · ${reply.group}`}</p>
            <Table head={['Target', 'Zone', 'Requests']} empty="No target answered." rows={Object.entries(reply.hits).map(([id, n]) => ({ key: id, cells: [nameOf(state, id) + ' · ' + id, zoneOf(state, id), <span className="bar"><i style={{ width: `${(n / Math.max(...Object.values(reply.hits))) * 100}px` }} />{n}</span>] }))} /></div>}
        </>}
        {lb.state === 'provisioning' && <p className="muted">Ready in {Math.max(0, Math.ceil((8000 - (now - lb.since)) / 1000))} seconds.</p>}
      </Panel>}
      <Drawer title="Create load balancer" open={!lb && state.targetGroups.length > 0}>
        <Form submit="Create load balancer" onSubmit={d => run(s => createLoadBalancer(s, { name: text(d, 'name'), type: type as 'application' | 'network', scheme: text(d, 'scheme') as 'internal' | 'internet-facing', subnetIds: all(d, 'subnet'), groupId: text(d, 'sg'), targetGroupId: text(d, 'group') }), 'elasticloadbalancing:CreateLoadBalancer')}>
          <Field label="Type" hint={type === 'application' ? 'Layer 7. Routes HTTP by path and host.' : 'Layer 4. Very fast TCP with a static IP per zone.'}><select value={type} onChange={e => setType(e.target.value)}><option value="application">Application Load Balancer</option><option value="network">Network Load Balancer</option></select></Field>
          <Field label="Name"><input name="name" defaultValue="web-lb" /></Field><Field label="Scheme"><Options name="scheme" items={[['internet-facing', 'Internet-facing'], ['internal', 'Internal']]} /></Field>
          <fieldset><legend>Subnets, one per zone</legend>{state.subnets.length ? subnetChecks(state) : <p className="muted">Create subnets in VPC first.</p>}</fieldset><br />
          {type === 'application' && <Field label="Security group"><Options name="sg" items={state.groups.map(g => [g.id, `${g.name} · ${state.vpcs.find(v => v.id === g.vpcId)?.name}`])} /></Field>}
          <Field label={`Port 80 forwards to`}><Options name="group" items={groupsFor(type)} /></Field>
        </Form>
      </Drawer>
      <Note>Gateway and Classic Load Balancers are in <a href="#/elb-more">Load balancing extras</a>.</Note>
    </>
  )
}

export function TargetGroups({ state }: { state: State }) {
  const now = useNow(), [selected, setSelected] = useState('')
  const g = state.targetGroups.find(x => x.id === selected) ?? state.targetGroups[0]
  return (
    <>
      <h1>Target groups</h1>
      <Panel title={`Target groups (${state.targetGroups.length})`} actions={<Actions disabled={!g} items={g ? [['Delete target group', () => { if (confirm(`Delete ${g.name}?`)) perform('Target group deleted.', s => deleteTargetGroup(s, g.id), 'elasticloadbalancing:DeleteTargetGroup') }]] : []} />}>
        <Table head={['Name', 'Protocol', 'Port', 'Healthy', 'Load balancer']} empty="No target groups." rows={state.targetGroups.map(x => ({ key: x.id, selected: x === g, onClick: () => setSelected(x.id), cells: [<button className="link">{x.name}</button>, x.protocol, x.port, `${x.targets.filter(t => targetHealth(state, x, t, now).state === 'healthy').length} of ${x.targets.length}`, balancersOf(state, x.id).map(l => l.name).join(', ') || '–'] }))} />
      </Panel>
      {g && <Panel title={`Targets: ${g.name}`}>
        <Table head={['Target', 'Zone', 'Health', 'Details', 'Actions']} empty="No registered targets." rows={g.targets.map(t => { const h = targetHealth(state, g, t, now), i = machineOf(state, g, t); return { key: t.instanceId, cells: [nameOf(state, t.instanceId), zoneOf(state, t.instanceId), <Status value={h.state} />, h.reason || '–', <span className="row"><button disabled={!!t.draining} onClick={() => perform(`Draining for ${g.delay} seconds.`, s => deregisterTarget(s, g.id, t.instanceId), 'elasticloadbalancing:DeregisterTargets')}>Deregister</button>{i && <button onClick={() => perform(i.web ? 'Web server stopped.' : 'Web server started.', s => setWebServer(s, i.id, !i.web))}>{i.web ? 'Stop' : 'Start'} web server</button>}</span>] } })} />
        {g.kind ? <Form submit="Register target" onSubmit={d => run(s => registerTarget(s, g.id, text(d, 'instance')), 'elasticloadbalancing:RegisterTargets')}>{g.kind === 'ip' ? <Field label="Private IPv4 address" hint="An instance, a container, or a server in your office over VPN or Direct Connect."><input name="instance" placeholder="192.168.0.20" /></Field> : <Field label={g.kind === 'lambda' ? 'Lambda function' : 'Application Load Balancer'}><Options name="instance" items={g.kind === 'lambda' ? state.items.filter(i => i.kind === 'function').map(i => [i.id, i.name]) : state.loadBalancers.filter(l => l.type === 'application').map(l => [l.id, l.name])} /></Field>}</Form>
        : <Form submit="Register target" onSubmit={d => run(s => registerTarget(s, g.id, text(d, 'instance')), 'elasticloadbalancing:RegisterTargets')}><Field label="Register instance"><Options name="instance" items={state.instances.filter(i => i.state !== 'terminated' && i.state !== 'shutting-down' && !g.targets.some(t => t.instanceId === i.id && !t.draining)).map(i => [i.id, `${i.name} · ${zoneOf(state, i.id)} · ${i.state}`])} /></Field></Form>}
        <h3>Attributes</h3>
        <Form key={g.id} keep submit="Save attributes" onSubmit={d => run(s => updateTargetGroup(s, g.id, { path: g.protocol === 'HTTP' ? text(d, 'path') : g.path, sticky: d.has('sticky'), delay: num(d, 'delay') }), 'elasticloadbalancing:ModifyTargetGroupAttributes')}>
          {g.protocol === 'HTTP' && <Field label="Health check path" hint="The simulated web server answers /, /health and /index.html."><input name="path" defaultValue={g.path} /></Field>}
          <Field label="Deregistration delay (seconds)" hint="AWS uses 300 by default. The simulator starts at 10."><input name="delay" type="number" defaultValue={g.delay} /></Field><Check name="sticky" label="Sticky sessions" on={g.sticky} />
        </Form>
      </Panel>}
      <Drawer title="Create target group" open={!g}>
        <Form submit="Create target group" onSubmit={d => run(s => createTargetGroup(s, { name: text(d, 'name'), vpcId: text(d, 'vpc'), kind: (text(d, 'kind') || undefined) as undefined, protocol: text(d, 'protocol') as 'HTTP' | 'TCP', port: num(d, 'port'), path: text(d, 'path') }), 'elasticloadbalancing:CreateTargetGroup')}>
          <Field label="Name"><input name="name" defaultValue="web-targets" /></Field><Field label="Protocol"><Options name="protocol" items={[['HTTP', 'HTTP, for an Application Load Balancer'], ['TCP', 'TCP, for a Network Load Balancer'], ['UDP', 'UDP, for a Network Load Balancer']]} /></Field><Field label="Target type"><Options name="kind" none="Instances" items={[['ip', 'IP addresses'], ['lambda', 'Lambda function (HTTP only)'], ['alb', 'Application Load Balancer (TCP only)']]} /></Field>
          <Field label="Port"><input name="port" type="number" defaultValue="80" /></Field><Field label="Health check path"><input name="path" defaultValue="/" /></Field>
          <Field label="VPC"><Options name="vpc" items={state.vpcs.map(v => [v.id, `${v.name} · ${v.cidr}`])} /></Field>
        </Form>
      </Drawer>
      <Note>Put an Application Load Balancer behind a Network Load Balancer to get fixed IP addresses and HTTP routing together.</Note>
    </>
  )
}

export const Templates = ({ state }: { state: State }) => (
  <>
    <h1>Launch templates</h1>
    <Panel title={`Launch templates (${state.templates.length})`}>
      <Table head={['Name', 'AMI', 'Type', 'Security group', 'Web server', 'Actions']} empty="No launch templates." rows={state.templates.map(t => ({ key: t.id, cells: [t.name, state.images.find(m => m.id === t.ami)?.name ?? t.ami, t.type, state.groups.find(g => g.id === t.groupId)?.name, t.web ? 'Yes' : 'No', <button onClick={() => { if (confirm(`Delete ${t.name}?`)) perform('Launch template deleted.', s => deleteTemplate(s, t.id), 'ec2:DeleteLaunchTemplate') }}>Delete</button>] }))} />
    </Panel>
    <Drawer title="Create launch template" open={!state.templates.length}>
      <Form submit="Create launch template" onSubmit={d => run(s => createTemplate(s, { name: text(d, 'name'), ami: text(d, 'ami'), type: text(d, 'type'), groupId: text(d, 'group'), web: d.has('web'), key: text(d, 'key') || undefined, role: text(d, 'role') || undefined, userData: text(d, 'userData') || undefined }), 'ec2:CreateLaunchTemplate')}>
        <Field label="Name"><input name="name" defaultValue="web-template" /></Field><Field label="AMI"><Options name="ami" items={amiOptions(state)} /></Field><Field label="Instance type"><Options name="type" items={TYPES.map(t => [t, t])} /></Field>
        <Field label="Security group"><Options name="group" items={state.groups.map(g => [g.id, g.name])} /></Field><Field label="Key pair"><Options name="key" none="None" items={state.keyPairs.map(k => [k.name, k.name])} /></Field><Field label="IAM role"><Options name="role" none="None" items={state.roles.filter(r => r.service === 'ec2.amazonaws.com').map(r => [r.name, r.name])} /></Field>
        <Check name="web" on label="Start with a web server already installed" /><Field label="User data" hint="Optional script for the first boot of every instance."><textarea name="userData" rows={4} /></Field>
      </Form>
    </Drawer>
  </>
)

export function AutoScaling({ state }: { state: State }) {
  const now = useNow(), [selected, setSelected] = useState('')
  const a = state.asgs.find(x => x.id === selected) ?? state.asgs[0], group = state.targetGroups.find(g => g.id === a?.targetGroupId)
  const cooldown = a ? Math.ceil((a.cooldownUntil - now) / 1000) : 0
  return (
    <>
      <h1>Auto Scaling groups</h1>
      <Panel title={`Auto Scaling groups (${state.asgs.length})`} actions={<Actions disabled={!a} items={a ? [['Delete group and instances', () => { if (confirm(`Delete ${a.name} and terminate its instances?`)) perform('Deleting the group and its instances.', s => deleteAsg(s, a.id), 'autoscaling:DeleteAutoScalingGroup') }]] : []} />}>
        <Table head={['Name', 'Instances', 'Desired', 'Min', 'Max', 'Status']} empty="No Auto Scaling groups. Create a launch template first." rows={state.asgs.map(x => ({ key: x.id, selected: x === a, onClick: () => setSelected(x.id), cells: [<button className="link">{x.name}</button>, members(state, x).length, x.desired, x.min, x.max, x.deleting ? 'Deleting' : members(state, x).filter(i => i.state === 'running').length === x.desired ? <Status value="active" /> : <Status value="updating capacity" />] }))} />
      </Panel>
      {a && <Panel title={`Auto Scaling group: ${a.name}`}>
        <Facts items={[['Average CPU (simulated)', averageCpu(state, a) + '%'], ['Scaling policy', a.target ? `Target tracking at ${a.target}% CPU` : 'None'], ['Cooldown', cooldown > 0 ? cooldown + ' seconds left' : 'None'], ['Health check', a.health], ['Launch template', state.templates.find(t => t.id === a.templateId)?.name], ['Target group', group?.name]]} />
        <h3>Load generator</h3>
        <Form key={'load' + a.id} keep submit="Apply load" onSubmit={d => run(s => updateAsg(s, a.id, { load: num(d, 'load') }))}><Field label="Requests per second" hint="One instance reaches 100% CPU at 100 requests per second."><input name="load" type="number" defaultValue={a.load} /></Field></Form>
        <h3>Instances</h3>
        <Table head={['Instance ID', 'Zone', 'State', 'Load balancer health']} empty="No instances." rows={state.instances.filter(i => i.asg === a.id).map(i => { const t = group?.targets.find(x => x.instanceId === i.id); return { key: i.id, cells: [i.id, zoneOf(state, i.id), <Status value={i.state} />, group && t ? <Status value={targetHealth(state, group, t, now).state} /> : '–'] } })} />
        <h3>Activity</h3>{a.activity.length ? <ul className="events">{a.activity.map((x, i) => <li key={i}>{x}</li>)}</ul> : <p className="muted">No activity yet.</p>}
        <h3>More scaling policies</h3>
        <Table head={['Policy', 'Type', 'Rule', 'Actions']} empty="Only target tracking, if it is on." rows={(a.policies ?? []).map(p => ({ key: p.id, cells: [p.name, p.type, p.type === 'step' ? p.steps!.map(x => `${x.above !== undefined ? 'over ' + x.above : 'under ' + x.below}%: ${x.change > 0 ? '+' : ''}${x.change}`).join(', ') : p.type === 'scheduled' ? `${new Date(p.at!).toLocaleString()}${p.daily ? ', every day' : ''}: ${p.min} / ${p.desired} / ${p.max}` : `plan for ${p.target}% CPU, forecast ${forecast(a, now) ?? 'still learning'}`, <button onClick={() => perform('Policy deleted.', s => removeScalingPolicy(s, a.id, p.id), 'autoscaling:DeletePolicy')}>Delete</button>] }))} />
        <details><summary>Add step scaling</summary><Form submit="Add step policy" onSubmit={d => run(s => putScalingPolicy(s, a.id, { name: text(d, 'name'), type: 'step', steps: [{ above: num(d, 'high'), change: num(d, 'add') }, { above: num(d, 'higher'), change: num(d, 'more') }, { below: num(d, 'low'), change: -num(d, 'less') }] }), 'autoscaling:PutScalingPolicy')}>
          <Field label="Name"><input name="name" defaultValue="cpu-steps" /></Field><Field label="CPU over (%)"><input name="high" type="number" defaultValue="60" /></Field><Field label="Add instances"><input name="add" type="number" defaultValue="1" /></Field><Field label="CPU far over (%)"><input name="higher" type="number" defaultValue="85" /></Field><Field label="Add instances instead"><input name="more" type="number" defaultValue="3" /></Field><Field label="CPU under (%)"><input name="low" type="number" defaultValue="20" /></Field><Field label="Remove instances"><input name="less" type="number" defaultValue="1" /></Field></Form></details>
        <details><summary>Add scheduled action</summary><Form submit="Add scheduled action" onSubmit={d => run(s => putScalingPolicy(s, a.id, { name: text(d, 'name'), type: 'scheduled', at: Date.now() + num(d, 'in') * 1000, daily: d.has('daily'), min: num(d, 'min'), desired: num(d, 'desired'), max: num(d, 'max') }), 'autoscaling:PutScheduledUpdateGroupAction')}>
          <Field label="Name"><input name="name" defaultValue="evening-rush" /></Field><Field label="Start in (seconds)" hint="AWS takes a date or a cron expression."><input name="in" type="number" defaultValue="30" /></Field><Check name="daily" label="Repeat every day" /><Field label="Minimum"><input name="min" type="number" defaultValue="2" /></Field><Field label="Desired"><input name="desired" type="number" defaultValue="4" /></Field><Field label="Maximum"><input name="max" type="number" defaultValue="6" /></Field></Form></details>
        <details><summary>Add predictive scaling</summary><Form submit="Add predictive policy" onSubmit={d => run(s => putScalingPolicy(s, a.id, { name: text(d, 'name'), type: 'predictive', target: num(d, 'target') }), 'autoscaling:PutScalingPolicy')}>
          <Field label="Name"><input name="name" defaultValue="learn-traffic" /></Field><Field label="Plan for CPU (%)"><input name="target" type="number" defaultValue="50" /></Field></Form><p className="muted">A practice day lasts {DAY_MS / 60000} minutes. Change the load above, and the group repeats what it learned one practice day later, {AHEAD_MS / 1000} seconds early.</p></details>
        <h3>Instance refresh</h3>
        <p className="muted">Replaces every instance, one by one, for example after you change the launch template or AMI.</p>
        <button disabled={!!a.refresh} onClick={() => perform('Instance refresh started.', s => startRefresh(s, a.id), 'autoscaling:StartInstanceRefresh')}>{a.refresh ? 'Refreshing…' : 'Start instance refresh'}</button>
        <h3>Edit capacity and policy</h3>
        <Form key={`${a.id}${a.min}${a.max}${a.desired}${a.target}`} keep submit="Update group" onSubmit={d => run(s => updateAsg(s, a.id, { min: num(d, 'min'), max: num(d, 'max'), desired: num(d, 'desired'), target: num(d, 'target'), health: text(d, 'health') as 'EC2' | 'ELB' }), 'autoscaling:UpdateAutoScalingGroup')}>
          <Sizes a={a} /></Form>
      </Panel>}
      <Drawer title="Create Auto Scaling group" open={!a && state.templates.length > 0}>
        <Form submit="Create Auto Scaling group" onSubmit={d => run(s => createAsg(s, { name: text(d, 'name'), templateId: text(d, 'template'), subnetIds: all(d, 'subnet'), targetGroupId: text(d, 'group'), min: num(d, 'min'), max: num(d, 'max'), desired: num(d, 'desired'), health: text(d, 'health') as 'EC2' | 'ELB', target: num(d, 'target') }), 'autoscaling:CreateAutoScalingGroup')}>
          <Field label="Name"><input name="name" defaultValue="web-asg" /></Field><Field label="Launch template"><Options name="template" items={state.templates.map(t => [t.id, t.name])} /></Field>
          <fieldset><legend>Subnets</legend>{state.subnets.length ? subnetChecks(state) : <p className="muted">Create subnets in VPC first.</p>}</fieldset><br />
          <Field label="Target group"><Options name="group" none="No load balancer" items={state.targetGroups.map(g => [g.id, g.name])} /></Field>
          <Sizes a={{ min: 1, max: 4, desired: 2, target: 50, health: 'EC2' }} />
        </Form>
        {!state.templates.length && <button onClick={() => go('ec2/templates')}>Create a launch template</button>}
      </Drawer>
      <Note>The cooldown is {COOLDOWN_MS / 1000} seconds here and 300 in AWS. See a whole day in one table, for each policy type, in <a href="#/elb-more/scaling">Auto Scaling policies</a>.</Note>
    </>
  )
}
const Sizes = ({ a }: { a: { min: number; max: number; desired: number; target: number; health: string } }) => <>
  <Field label="Minimum"><input name="min" type="number" defaultValue={a.min} /></Field><Field label="Desired capacity"><input name="desired" type="number" defaultValue={a.desired} /></Field><Field label="Maximum" hint="Up to 20 in the simulator."><input name="max" type="number" defaultValue={a.max} /></Field>
  <Field label="Target average CPU (%)" hint="0 turns off target tracking."><input name="target" type="number" defaultValue={a.target} /></Field><Field label="Health check type"><Options name="health" value={a.health} items={[['EC2', 'EC2 status'], ['ELB', 'EC2 and load balancer health']]} /></Field></>
