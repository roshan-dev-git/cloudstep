import type { State } from '../model'
import { SERVICES } from '../services'
import { Facts, Panel, go } from '../ui'

export default function Home({ state }: { state: State }) {
  const running = state.instances.filter(i => i.state === 'running').length
  return (
    <>
      <h1>Console Home</h1>
      <Panel title="Course path" actions={<button className="primary" onClick={() => go('learn/course')}>Open course path</button>}><p>Practise in the order of the Solutions Architect Associate course. Each step opens the right page and is ticked when you have done it.</p></Panel>
      <Panel title={`Services (${SERVICES.length})`}>{[...new Set(SERVICES.map(s => s.group))].map(g => <div key={g}><h3>{g}</h3><div className="tiles">{SERVICES.filter(s => s.group === g).map(s => <button key={s.key} onClick={() => go(s.key)}><b>{s.name}</b><small>{s.about}</small></button>)}</div></div>)}</Panel>
      <Panel title="Account resources" actions={<button onClick={() => go('ec2/launch')} className="primary">Launch instance</button>}>
        <Facts items={[['Running instances', String(running)], ['Volumes', String(state.volumes.length)], ['Load balancers', String(state.loadBalancers.length)], ['Auto Scaling groups', String(state.asgs.length)], ['Databases', String(state.databases.length)], ['Buckets', String(state.buckets.length)], ['VPCs', String(state.vpcs.length)], ['Hosted zones', String(state.zones.length)], ['Other resources', String(state.items.length)]]} />
      </Panel>
      <Panel title="Learn" actions={<button onClick={() => go('learn')}>Open labs</button>}><p>13 labs, 76 guided workflows, 32 section exercises and a 65 question mock exam follow the course order.</p></Panel>
      <Panel title="Recent activity">
        {state.events.length ? <ul className="events">{state.events.slice(0, 12).map((e, i) => <li key={i}>{e}</li>)}</ul> : <p className="muted">No activity yet.</p>}
      </Panel>
    </>
  )
}
