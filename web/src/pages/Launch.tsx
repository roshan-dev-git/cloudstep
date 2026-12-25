import { useState } from 'react'
import { AMIS, INSTANCE_TYPES, TYPES, type State } from '../model'
import { familyOf, launchInstances, requestSpot, type FullLaunch } from '../sim/compute'
import { isPublic } from '../sim/network'
import { notify, run } from '../store'
import { Check, Field, Form, Note, Options, Panel, go, num, text } from '../ui'

const WEB_SCRIPT = `#!/bin/bash
# Runs once, as root, at the first boot
yum update -y
yum install -y httpd
systemctl start httpd
systemctl enable httpd
echo "<h1>Hello from $(hostname -f)</h1>" > /var/www/html/index.html`

export default function Launch({ state, preset }: { state: State; preset?: string }) {
  const [group, setGroup] = useState(''), [type, setType] = useState(preset && TYPES.includes(preset) ? preset : TYPES[0]), [script, setScript] = useState('')
  const t = INSTANCE_TYPES[type]
  return (
    <>
      <h1>Launch an instance</h1>
      <Form keep submit="Launch instance" onSubmit={d => {
        const tenancy = text(d, 'tenancy'), spot = d.has('spot')
        const input: FullLaunch = {
          name: text(d, 'name'), type, ami: text(d, 'ami'), subnetId: text(d, 'subnet'), allowSsh: d.has('ssh'), allowHttp: d.has('http'), count: num(d, 'count'),
          groupId: group || undefined, web: d.has('web'), key: text(d, 'key') || undefined, autoPublic: text(d, 'ip') ? text(d, 'ip') === 'yes' : undefined,
          root: { size: text(d, 'size') ? num(d, 'size') : undefined, type: text(d, 'volume') as 'gp3', encrypted: d.has('encrypted'), keep: d.has('keep') }, role: text(d, 'role') || undefined, userData: script.trim() || undefined,
          hibernation: d.has('hibernation'), protect: d.has('protect'), placement: text(d, 'placement') || undefined, partition: text(d, 'partition') ? num(d, 'partition') : undefined,
          tenancy: tenancy === 'dedicated' ? 'dedicated' : tenancy ? 'host' : undefined, hostId: tenancy.startsWith('h-') ? tenancy : undefined,
        }
        const error = run(s => (spot ? requestSpot(s, input, { persistent: false, onInterrupt: 'terminate' }) : launchInstances(s, input)), spot ? 'ec2:RequestSpotInstances' : 'ec2:RunInstances', '*', { 'ec2:InstanceType': type })
        if (!error) { notify(spot ? 'Spot request created.' : 'Launch started.'); go('ec2') }
        return error
      }}>
        <Panel title="Name and image">
          <Field label="Name"><input name="name" defaultValue="web-server" /></Field>
          <Field label="Application and OS image"><Options name="ami" items={[...AMIS.map((a): [string, string] => [a, a]), ...state.images.filter(m => m.state === 'available').map((m): [string, string] => [m.id, m.name + ' (my AMI)'])]} /></Field>
        </Panel>
        <Panel title="Instance type and key pair">
          <Field label="Instance type" hint={<>{t.family} · {t.cpu} vCPU · {t.memory} GiB memory · {t.network}{t.store ? ` · ${t.store} GB instance store` : ''} · ${t.price} per hour. <a href="#/ec2/types">Compare types</a></>}><select name="type" value={type} onChange={e => setType(e.target.value)}>{TYPES.map(x => <option key={x}>{x}</option>)}</select></Field>
          <Field label="Key pair" hint={<>Needed for SSH. <a href="#/ec2/key-pairs">Create a key pair</a></>}><Options name="key" none="Proceed without a key pair" items={state.keyPairs.map(k => [k.name, k.name])} /></Field>
        </Panel>
        <Panel title="Network settings">
          <Field label="Subnet"><Options name="subnet" none="Default VPC" items={state.subnets.map(n => [n.id, `${n.name} · ${n.az} · ${n.cidr} · ${isPublic(state, n.id) ? 'public' : 'private'}`])} /></Field>
          <Field label="Auto-assign public IPv4"><Options name="ip" none="Use the subnet setting" items={[['yes', 'Enable'], ['no', 'Disable']]} /></Field>
          <Field label="Security group"><select value={group} onChange={e => setGroup(e.target.value)}><option value="">Create a new one</option>{state.groups.map(g => <option key={g.id} value={g.id}>{g.name} · {state.vpcs.find(v => v.id === g.vpcId)?.name}</option>)}</select></Field>
          {!group && <><Check name="ssh" label="Allow SSH from my test IP" on /><Check name="http" label="Allow HTTP from anywhere" /></>}
        </Panel>
        <Panel title="Storage">
          <Field label="Root volume size (GiB)" hint="Leave empty for the AMI default: 8 on Linux, 30 on Windows."><input name="size" type="number" /></Field>
          <Field label="Root volume type"><Options name="volume" items={[['gp3', 'gp3 General Purpose SSD'], ['gp2', 'gp2 General Purpose SSD']]} /></Field>
          <Check name="encrypted" label="Encrypt the root volume" /><Check name="keep" label="Keep the root volume when the instance terminates" />
        </Panel>
        <Panel title="User data">
          <Check name="web" label="Start with a web server already installed" />
          <Field label="User data script" hint="Commands for the first boot. They run once, as root, and the output appears in the system log."><textarea name="userData" rows={7} value={script} onChange={e => setScript(e.target.value)} spellCheck={false} /></Field>
          <p><button type="button" onClick={() => setScript(WEB_SCRIPT)}>Insert web server example</button></p>
        </Panel>
        <details className="panel drawer"><summary>Advanced details</summary>
          <Field label="IAM instance profile"><Options name="role" none="No role" items={state.roles.filter(r => r.service === 'ec2.amazonaws.com').map(r => [r.name, r.name])} /></Field>
          <Check name="spot" label="Request a Spot Instance at up to the On-Demand price" />
          <Check name="hibernation" label="Enable hibernation (needs an encrypted root volume)" /><Check name="protect" label="Termination protection" />
          <Field label="Tenancy"><Options name="tenancy" none="Shared hardware" items={[['dedicated', 'Dedicated Instance'], ...state.hosts.map((h): [string, string] => [h.id, `Dedicated Host ${h.id.slice(0, 9)} · ${h.family} · ${h.az}`])]} /></Field>
          <Field label="Placement group"><Options name="placement" none="None" items={state.placements.map(p => [p.id, `${p.name} · ${p.strategy}`])} /></Field>
          <Field label="Partition number" hint="Partition groups only. Leave empty to spread evenly."><input name="partition" type="number" /></Field>
        </details>
        <Panel title="Summary">
          <Field label="Number of instances"><input name="count" type="number" min="1" max="10" defaultValue="1" /></Field>
          <Note>{familyOf(type)} family at ${t.price} per hour each, as an example price. The root volume is gp3 and is deleted with the instance unless you keep it.</Note>
        </Panel>
      </Form>
    </>
  )
}
