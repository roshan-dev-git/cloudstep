import { useState } from 'react'
import { AZS, createSubnet, createVpc, type State } from '../model'
import { run } from '../store'
import { Field, Form, Note, Panel, Table } from '../ui'

export default function Vpc({ state }: { state: State }) {
  const [picked, setPicked] = useState('')
  const vpc = state.vpcs.find(v => v.id === picked) ?? state.vpcs[state.vpcs.length - 1]
  // Suggest the first /24 inside the chosen VPC that no subnet uses yet.
  const [a, b] = (vpc?.cidr ?? '10.0.0.0/16').split('.')
  const taken = new Set(state.subnets.filter(n => n.vpcId === vpc?.id).map(n => Number(n.cidr.split('.')[2])))
  let third = 1
  while (taken.has(third) || (vpc?.name === 'default' && third < 16)) third++
  return (
    <>
      <h1>VPC</h1>
      <Note>Route tables, gateways, NAT, network ACLs, peering and endpoints are not built here yet. The original app has them.</Note>
      <Panel title={`Your VPCs (${state.vpcs.length})`}>
        <Table head={['Name', 'VPC ID', 'IPv4 CIDR']} empty="No VPCs yet." rows={state.vpcs.map(v => ({ key: v.id, cells: [v.name, v.id, v.cidr] }))} />
      </Panel>
      <Panel title={`Subnets (${state.subnets.length})`}>
        <Table head={['Name', 'Subnet ID', 'IPv4 CIDR', 'Availability Zone']} empty="No subnets yet." rows={state.subnets.map(n => ({ key: n.id, cells: [n.name, n.id, n.cidr, n.az] }))} />
      </Panel>
      <Panel title="Create VPC">
        <Form submit="Create VPC" onSubmit={d => run(s => createVpc(s, String(d.get('name')), String(d.get('cidr'))), 'ec2:CreateVpc')}>
          <Field label="Name"><input name="name" defaultValue="lab-vpc" /></Field>
          <Field label="IPv4 CIDR"><input name="cidr" defaultValue="10.0.0.0/16" /></Field>
        </Form>
      </Panel>
      <Panel title="Create subnet">
        <Form submit="Create subnet" onSubmit={d => run(s => createSubnet(s, String(d.get('vpc')), String(d.get('name')), String(d.get('cidr')), String(d.get('az'))), 'ec2:CreateSubnet')}>
          <Field label="VPC"><select name="vpc" value={vpc?.id ?? ''} onChange={e => setPicked(e.target.value)}>{state.vpcs.map(v => <option key={v.id} value={v.id}>{v.name} · {v.cidr}</option>)}</select></Field>
          <Field label="Name"><input name="name" defaultValue="web-a" /></Field>
          <Field label="IPv4 CIDR"><input name="cidr" key={`${vpc?.id}-${third}`} defaultValue={`${a}.${b}.${third}.0/24`} /></Field>
          <Field label="Availability Zone"><select name="az">{AZS.map(a => <option key={a}>{a}</option>)}</select></Field>
        </Form>
      </Panel>
    </>
  )
}
