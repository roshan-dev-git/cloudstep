import { AMIS, TYPES, launch, type State } from '../model'
import { run } from '../store'
import { Field, Form, Panel, go } from '../ui'

export default function Launch({ state }: { state: State }) {
  return (
    <>
      <h1>Launch an instance</h1>
      <Panel title="Settings">
        <Form submit="Launch instance" onSubmit={d => {
          const error = run(s => launch(s, {
            name: String(d.get('name')), type: String(d.get('type')), ami: String(d.get('ami')), subnetId: String(d.get('subnet')),
            allowSsh: d.has('ssh'), allowHttp: d.has('http'), count: Number(d.get('count')),
          }))
          if (!error) go('ec2')
          return error
        }}>
          <Field label="Name"><input name="name" defaultValue="web-server" /></Field>
          <Field label="Application and OS image"><select name="ami">{AMIS.map(a => <option key={a}>{a}</option>)}</select></Field>
          <Field label="Instance type"><select name="type">{TYPES.map(t => <option key={t}>{t}</option>)}</select></Field>
          <Field label="Subnet"><select name="subnet"><option value="">Default VPC</option>{state.subnets.map(n => <option key={n.id} value={n.id}>{n.name} · {n.cidr}</option>)}</select></Field>
          <label className="check"><input type="checkbox" name="ssh" defaultChecked /> Allow SSH from my test IP</label>
          <label className="check"><input type="checkbox" name="http" /> Allow HTTP from anywhere</label>
          <Field label="Number of instances"><input name="count" type="number" min="1" max="10" defaultValue="1" /></Field>
        </Form>
      </Panel>
    </>
  )
}
