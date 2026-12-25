import { useState } from 'react'
import { createGroup, createPolicy, createRole, createUser, deleteGroup, deleteRole, deleteUser, evaluate, policies, updateUser, type State } from '../model'
import { run } from '../store'
import { Facts, Field, Form, Panel, Table } from '../ui'

const TABS = ['Users', 'User groups', 'Roles', 'Policies', 'Policy simulator'] as const

function Checks({ name, options }: { name: string; options: string[] }) {
  return <>{options.map(o => <label className="check" key={o}><input type="checkbox" name={name} value={o} /> {o}</label>)}</>
}
/** Checkbox list that applies each change immediately. */
function Toggles({ title, options, chosen, onChange }: { title: string; options: string[]; chosen: string[]; onChange: (next: string[]) => void }) {
  return (
    <fieldset><legend>{title}</legend>
      {options.length ? options.map(o => <label className="check" key={o}><input type="checkbox" checked={chosen.includes(o)} onChange={e => onChange(e.target.checked ? [...chosen, o] : chosen.filter(x => x !== o))} /> {o}</label>) : <p className="muted">None created yet.</p>}
    </fieldset>
  )
}

export default function Iam({ state }: { state: State }) {
  const [tab, setTab] = useState<(typeof TABS)[number]>('Users')
  const [selected, setSelected] = useState('')
  const [result, setResult] = useState<{ allowed: boolean; reason: string }>()
  const user = state.users.find(u => u.name === selected)
  const policyNames = policies(state).map(p => p.name)
  const remove = (label: string, change: (s: State) => State) => () => { if (confirm(`Delete ${label}?`)) run(change) }

  return (
    <>
      <h1>IAM</h1>
      <div className="tabs" role="tablist">{TABS.map(t => <button key={t} role="tab" aria-selected={t === tab} onClick={() => { setTab(t); setResult(undefined) }}>{t}</button>)}</div>

      {tab === 'Users' && <>
        <Panel title={`Users (${state.users.length})`}>
          <Table head={['User name', 'Groups', 'Console access', 'MFA', 'Actions']} empty="No IAM users."
            rows={state.users.map(u => ({ key: u.name, selected: u.name === selected, cells: [<button className="link" onClick={() => setSelected(u.name)}>{u.name}</button>, u.groups.join(', ') || '–', u.console ? 'Enabled' : 'Disabled', u.mfa ? 'Enabled' : 'Not enabled', <button onClick={remove(u.name, s => deleteUser(s, u.name))}>Delete</button>] }))} />
        </Panel>
        {user && <Panel title={`User: ${user.name}`}>
          <Facts items={[['ARN', `arn:aws:iam::123456789012:user/${user.name}`], ['Created', new Date(user.created).toLocaleString()]]} />
          <label className="check"><input type="checkbox" checked={user.mfa} onChange={e => run(s => updateUser(s, user.name, { mfa: e.target.checked }))} /> MFA enabled (simulated)</label>
          <label className="check"><input type="checkbox" checked={user.console} onChange={e => run(s => updateUser(s, user.name, { console: e.target.checked }))} /> Console access</label>
          <Toggles title="Groups" options={state.userGroups.map(g => g.name)} chosen={user.groups} onChange={groups => run(s => updateUser(s, user.name, { groups }))} />
          <Toggles title="Permissions policies" options={policyNames} chosen={user.policies} onChange={next => run(s => updateUser(s, user.name, { policies: next }))} />
        </Panel>}
        <Panel title="Create user">
          <Form submit="Create user" onSubmit={d => run(s => createUser(s, String(d.get('name')), d.has('console')))}>
            <Field label="User name"><input name="name" placeholder="developer-1" /></Field>
            <label className="check"><input type="checkbox" name="console" /> Provide console access</label>
          </Form>
        </Panel>
      </>}

      {tab === 'User groups' && <>
        <Panel title={`User groups (${state.userGroups.length})`}>
          <Table head={['Group', 'Users', 'Policies', 'Actions']} empty="No user groups." rows={state.userGroups.map(g => ({ key: g.name, cells: [g.name, state.users.filter(u => u.groups.includes(g.name)).length, g.policies.join(', ') || '–', <button onClick={remove(g.name, s => deleteGroup(s, g.name))}>Delete</button>] }))} />
        </Panel>
        <Panel title="Create user group">
          <Form submit="Create group" onSubmit={d => run(s => createGroup(s, String(d.get('name')), d.getAll('policy').map(String)))}>
            <Field label="Group name"><input name="name" placeholder="developers" /></Field>
            <Checks name="policy" options={policyNames} />
          </Form>
        </Panel>
      </>}

      {tab === 'Roles' && <>
        <Panel title={`Roles (${state.roles.length})`}>
          <Table head={['Role', 'Trusted service', 'Policies', 'Actions']} empty="No roles." rows={state.roles.map(r => ({ key: r.name, cells: [r.name, r.service, r.policies.join(', ') || '–', <button onClick={remove(r.name, s => deleteRole(s, r.name))}>Delete</button>] }))} />
        </Panel>
        <Panel title="Create role">
          <Form submit="Create role" onSubmit={d => run(s => createRole(s, String(d.get('name')), String(d.get('service')), d.getAll('policy').map(String)))}>
            <Field label="Role name"><input name="name" placeholder="ec2-s3-reader" /></Field>
            <Field label="Trusted service"><select name="service"><option>ec2.amazonaws.com</option><option>lambda.amazonaws.com</option></select></Field>
            <Checks name="policy" options={policyNames} />
          </Form>
        </Panel>
      </>}

      {tab === 'Policies' && <>
        <Panel title="Policies">
          <Table head={['Policy', 'Type', 'Statements']} empty="" rows={policies(state).map(p => ({ key: p.name, cells: [p.name, p.managed ? 'AWS managed' : 'Customer managed', p.statements.map(t => `${t.effect} ${t.action}`).join(', ')] }))} />
        </Panel>
        <Panel title="Create policy">
          <Form submit="Create policy" onSubmit={d => run(s => createPolicy(s, String(d.get('name')), d.get('effect') as 'Allow' | 'Deny', String(d.get('action'))))}>
            <Field label="Policy name"><input name="name" placeholder="deny-s3-delete" /></Field>
            <Field label="Effect"><select name="effect"><option>Allow</option><option>Deny</option></select></Field>
            <Field label="Action"><input name="action" defaultValue="s3:DeleteObject" /></Field>
          </Form>
        </Panel>
      </>}

      {tab === 'Policy simulator' && <Panel title="Test a permission">
        <Form submit="Run simulation" onSubmit={d => { try { setResult(evaluate(state, String(d.get('user')), String(d.get('action')))); return '' } catch (e) { setResult(undefined); return (e as Error).message } }}>
          <Field label="User"><select name="user">{state.users.map(u => <option key={u.name}>{u.name}</option>)}</select></Field>
          <Field label="Action"><input name="action" defaultValue="s3:GetObject" /></Field>
        </Form>
        {result && <p className={result.allowed ? 'success' : 'error'} role="status">{result.allowed ? 'Allowed' : 'Denied'} · {result.reason}</p>}
      </Panel>}
    </>
  )
}
