import type { State } from '../model'
import { Facts, Panel, go } from '../ui'

export default function Home({ state }: { state: State }) {
  return (
    <>
      <h1>Console Home</h1>
      <Panel title="Account resources">
        <Facts items={[['Running instances', String(state.instances.filter(i => i.state === 'running').length)], ['Buckets', String(state.buckets.length)], ['VPCs', String(state.vpcs.length)], ['Subnets', String(state.subnets.length)]]} />
        <p className="row"><button onClick={() => go('ec2/launch')} className="primary">Launch instance</button><button onClick={() => go('s3')}>Open S3</button><button onClick={() => go('vpc')}>Open VPC</button></p>
      </Panel>
      <Panel title="Recent activity">
        {state.events.length ? <ul className="events">{state.events.slice(0, 10).map((e, i) => <li key={i}>{e}</li>)}</ul> : <p className="muted">No activity yet.</p>}
      </Panel>
    </>
  )
}
