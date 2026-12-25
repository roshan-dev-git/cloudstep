import { useState } from 'react'
import { AMIS, TYPES, launch, type State } from '../model'
import { isPublic } from '../sim/network'
import { notify, run } from '../store'
import { Check, Field, Form, Note, Options, Panel, go, num, text } from '../ui'

export default function Launch({ state }: { state: State }) {
  const [group, setGroup] = useState('')
  return (
    <>
      <h1>Launch an instance</h1>
      <Panel title="Settings">
        <Form keep submit="Launch instance" onSubmit={d => {
          const error = run(s => launch(s, {
            name: text(d, 'name'), type: text(d, 'type'), ami: text(d, 'ami'), subnetId: text(d, 'subnet'), allowSsh: d.has('ssh'), allowHttp: d.has('http'), count: num(d, 'count'),
            groupId: group || undefined, web: d.has('web'), key: text(d, 'key') || undefined, autoPublic: text(d, 'ip') ? text(d, 'ip') === 'yes' : undefined,
          }), 'ec2:RunInstances')
          if (!error) { notify('Launch started.'); go('ec2') }
          return error
        }}>
          <Field label="Name"><input name="name" defaultValue="web-server" /></Field>
          <Field label="Application and OS image"><Options name="ami" items={[...AMIS.map((a): [string, string] => [a, a]), ...state.images.filter(m => m.state === 'available').map((m): [string, string] => [m.id, m.name + ' (my AMI)'])]} /></Field>
          <Field label="Instance type"><Options name="type" items={TYPES.map(t => [t, t])} /></Field>
          <Field label="Key pair"><Options name="key" none="Proceed without a key pair" items={state.keyPairs.map(k => [k.name, k.name])} /></Field>
          <Field label="Subnet"><Options name="subnet" none="Default VPC" items={state.subnets.map(n => [n.id, `${n.name} · ${n.az} · ${n.cidr} · ${isPublic(state, n.id) ? 'public' : 'private'}`])} /></Field>
          <Field label="Auto-assign public IPv4"><Options name="ip" none="Use the subnet setting" items={[['yes', 'Enable'], ['no', 'Disable']]} /></Field>
          <Field label="Security group"><select value={group} onChange={e => setGroup(e.target.value)}><option value="">Create a new one</option>{state.groups.map(g => <option key={g.id} value={g.id}>{g.name} · {state.vpcs.find(v => v.id === g.vpcId)?.name}</option>)}</select></Field>
          {!group && <><Check name="ssh" label="Allow SSH from my test IP" on /><Check name="http" label="Allow HTTP from anywhere" /></>}
          <Check name="web" label="Install a web server with user data" />
          <Field label="Number of instances"><input name="count" type="number" min="1" max="10" defaultValue="1" /></Field>
        </Form>
        <Note>Each instance gets an unencrypted gp3 root volume, unless your AMI is encrypted. It is deleted when the instance terminates. Change this under Volumes.</Note>
      </Panel>
    </>
  )
}
