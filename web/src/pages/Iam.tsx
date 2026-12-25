import { useState } from 'react'
import { ACCOUNT, THIS_ACCOUNT, TRUST, accessAdvisor, setRoleBoundary, createAccessKey, createGroup, createPolicyJson, createRole, createUser, credentialReport, deleteAccessKey, deleteGroup, deletePolicy, deleteRole, deleteUser, evaluate, passwordProblems, policies, policyDocument, resetPassword, roleArn, setKeyActive, setPasswordPolicy, updateUser, userArn, type Decision } from '../sim/iam'
import { type State } from '../model'
import { perform, run, useNow } from '../store'
import { Check, Drawer, Facts, Field, Form, Note, Options, Panel, Status, Table, all, download, num, text } from '../ui'

export default function Iam({ state, page }: { state: State; page: string }) {
  const Page = { groups: Groups, roles: Roles, policies: Policies, simulator: Simulator, account: Account, report: Report }[page] ?? Users
  return <Page state={state} />
}
const names = (s: State) => policies(s).map(p => p.name)
const Checks = ({ options }: { options: string[] }) => <fieldset><legend>Permissions policies</legend>{options.map(o => <Check key={o} name="policy" value={o} label={o} />)}</fieldset>
const remove = (label: string, change: (s: State) => State, action: string, arn = '*') => { if (confirm(`Delete ${label}?`)) perform(label + ' deleted.', change, action, arn) }

/** Checkbox list that applies each change immediately. */
function Toggles({ title, options, chosen, onChange }: { title: string; options: string[]; chosen: string[]; onChange: (next: string[]) => void }) {
  return (
    <fieldset><legend>{title}</legend>
      {options.length ? options.map(o => <label className="check" key={o}><input type="checkbox" checked={chosen.includes(o)} onChange={e => onChange(e.target.checked ? [...chosen, o] : chosen.filter(x => x !== o))} /> <span>{o}</span></label>) : <p className="muted">None created yet.</p>}
    </fieldset>
  )
}

const Boundary = ({ state, value, onChange }: { state: State; value?: string; onChange: (v: string) => void }) => <Field label="Permissions boundary" hint="The most this identity can ever do. It grants nothing by itself."><select value={value ?? ''} onChange={e => onChange(e.target.value)}><option value="">None</option>{names(state).map(x => <option key={x}>{x}</option>)}</select></Field>
const Advisor = ({ state, of }: { state: State; of: State['users'][number] | State['roles'][number] }) => <><h3>Access Advisor</h3><Table head={['Service', 'Allowed by', 'Last used']} empty="No permissions yet." rows={accessAdvisor(state, of).map(r => ({ key: r.service, cells: [r.service, r.from, r.last ? new Date(r.last).toLocaleString() : 'Not used. Consider removing it.'] }))} /></>

function Users({ state }: { state: State }) {
  const now = useNow(), [selected, setSelected] = useState(''), [secret, setSecret] = useState<{ user: string; id: string; secret: string }>()
  const user = state.users.find(u => u.name === selected), keys = state.accessKeys.filter(k => k.user === selected)
  const change = (what: Parameters<typeof updateUser>[2], action: string) => perform('User updated.', s => updateUser(s, selected, what), 'iam:' + action, userArn(selected))
  function newKey() {
    let made: typeof secret
    if (perform('Access key created. Copy the secret now.', s => { const r = createAccessKey(s, selected); made = { user: selected, id: r.id, secret: r.secret }; return r.state }, 'iam:CreateAccessKey', userArn(selected))) setSecret(made)
  }
  const age = (t: number) => Math.max(0, Math.floor((now - t) / 86400000))
  return (
    <>
      <h1>Users</h1>
      <Panel title={`Users (${state.users.length})`}>
        <Table head={['User name', 'Groups', 'Console access', 'MFA', 'Access keys', 'Last sign-in', 'Actions']} empty="No IAM users."
          rows={state.users.map(u => ({ key: u.name, selected: u.name === selected, onClick: () => { if (u.name !== selected) setSecret(undefined); setSelected(u.name) }, cells: [<button className="link">{u.name}</button>, u.groups.join(', ') || '–', u.console ? 'Enabled' : 'Disabled', u.mfa ? 'Enabled' : 'Not enabled', state.accessKeys.filter(k => k.user === u.name && k.active).length + ' active', u.lastSignIn ? new Date(u.lastSignIn).toLocaleString() : 'Never', <button onClick={e => { e.stopPropagation(); remove(u.name, s => deleteUser(s, u.name), 'iam:DeleteUser', userArn(u.name)) }}>Delete</button>] }))} />
      </Panel>
      {user && <Panel title={`User: ${user.name}`}>
        <Facts items={[['ARN', userArn(user.name)], ['Created', new Date(user.created).toLocaleString()], ['Sign-in account ID', ACCOUNT], ['Practice password', user.console ? <code>{user.password}</code> : 'Console access is off']]} />
        <div className="row"><button onClick={() => perform('New practice password set.', s => resetPassword(s, user.name), 'iam:UpdateLoginProfile', userArn(user.name))}>Reset password</button></div>
        <p className="muted">AWS shows a password only once. The simulator keeps it here so you can practise signing in. Use the account menu to sign out, then sign in as this user.</p>
        <label className="check"><input type="checkbox" checked={user.console} onChange={e => change({ console: e.target.checked }, e.target.checked ? 'CreateLoginProfile' : 'DeleteLoginProfile')} /> <span>Console access</span></label>
        <label className="check"><input type="checkbox" checked={user.mfa} onChange={e => change({ mfa: e.target.checked }, e.target.checked ? 'EnableMFADevice' : 'DeactivateMFADevice')} /> <span>MFA device (simulated authenticator)</span></label>
        <h3>Access keys ({keys.length} of 2)</h3>
        <Table head={['Access key ID', 'Status', 'Age', 'Last used', 'Actions']} empty="No access keys." rows={keys.map(k => ({ key: k.id, cells: [k.id, <Status value={k.active ? 'active' : 'inactive'} />, `${age(k.created)} days${age(k.created) >= 90 ? ' · rotate it' : ''}`, k.lastUsed ? `${new Date(k.lastUsed).toLocaleString()} · ${k.lastService}` : 'Never',
          <span className="row"><button onClick={() => perform(k.active ? 'Key deactivated.' : 'Key activated.', s => setKeyActive(s, k.id, !k.active), 'iam:UpdateAccessKey', userArn(user.name))}>{k.active ? 'Deactivate' : 'Activate'}</button><button disabled={k.active} onClick={() => remove(k.id, s => deleteAccessKey(s, k.id), 'iam:DeleteAccessKey', userArn(user.name))}>Delete</button></span>] }))} />
        <button onClick={newKey}>Create access key</button>
        {secret?.user === user.name && <div className="note"><p><b>Save this secret now.</b> It is not stored and cannot be shown again.</p><Facts items={[['Access key ID', <code>{secret.id}</code>], ['Secret access key', <code>{secret.secret}</code>]]} />
          <p>To use it in CloudShell:</p><pre>{`aws configure set aws_access_key_id ${secret.id}\naws configure set aws_secret_access_key ${secret.secret}\naws sts get-caller-identity`}</pre>
          <div className="row"><button onClick={() => download(user.name + '_accessKeys.csv', `Access key ID,Secret access key\n${secret.id},${secret.secret}\n`)}>Download .csv file</button><button onClick={() => setSecret(undefined)}>Done</button></div></div>}
        <Toggles title="Groups" options={state.userGroups.map(g => g.name)} chosen={user.groups} onChange={groups => change({ groups }, groups.length > user.groups.length ? 'AddUserToGroup' : 'RemoveUserFromGroup')} />
        <Boundary state={state} value={user.boundary} onChange={b => change({ boundary: b || undefined }, b ? 'PutUserPermissionsBoundary' : 'DeleteUserPermissionsBoundary')} />
        <Advisor state={state} of={user} />
        <Toggles title="Permissions policies" options={names(state)} chosen={user.policies} onChange={next => change({ policies: next }, next.length > user.policies.length ? 'AttachUserPolicy' : 'DetachUserPolicy')} />
      </Panel>}
      <Drawer title="Create user" open={!state.users.length}>
        <Form submit="Create user" onSubmit={d => { const name = text(d, 'name'), e = run(s => createUser(s, name, d.has('console')), 'iam:CreateUser', userArn(name)); if (!e) setSelected(name); return e }}>
          <Field label="User name"><input name="name" placeholder="developer-1" autoCapitalize="off" /></Field><Check name="console" label="Provide console access with a generated practice password" on />
        </Form>
      </Drawer>
    </>
  )
}

const Groups = ({ state }: { state: State }) => (
  <>
    <h1>User groups</h1>
    <Panel title={`User groups (${state.userGroups.length})`}><Table head={['Group', 'Users', 'Policies', 'Actions']} empty="No user groups." rows={state.userGroups.map(g => ({ key: g.name, cells: [g.name, state.users.filter(u => u.groups.includes(g.name)).length, g.policies.join(', ') || '–', <button onClick={() => remove(g.name, s => deleteGroup(s, g.name), 'iam:DeleteGroup')}>Delete</button>] }))} /></Panel>
    <Panel title="Create user group"><Form submit="Create group" onSubmit={d => run(s => createGroup(s, text(d, 'name'), all(d, 'policy')), 'iam:CreateGroup')}><Field label="Group name"><input name="name" placeholder="developers" autoCapitalize="off" /></Field><Checks options={names(state)} /><br /></Form></Panel>
  </>
)

function Roles({ state }: { state: State }) {
  const [selected, setSelected] = useState(''), role = state.roles.find(r => r.name === selected)
  return <>
    <h1>Roles</h1>
    <Panel title={`Roles (${state.roles.length})`}><Table head={['Role', 'Trusted entity', 'Policies', 'Actions']} empty="No roles." rows={state.roles.map(r => ({ key: r.name, selected: r === role, onClick: () => setSelected(r.name), cells: [<button className="link">{r.name}</button>, r.service === THIS_ACCOUNT ? 'This account' : r.service, r.policies.join(', ') || '–', <button onClick={e => { e.stopPropagation(); remove(r.name, s => deleteRole(s, r.name), 'iam:DeleteRole', roleArn(r.name)) }}>Delete</button>] }))} /></Panel>
    {role && <Panel title={`Role: ${role.name}`}><Facts items={[['ARN', roleArn(role.name)], ['Maximum session', '1 hour']]} /><Boundary state={state} value={role.boundary} onChange={b => perform('Boundary changed.', s => setRoleBoundary(s, role.name, b), 'iam:PutRolePermissionsBoundary', roleArn(role.name))} /><h3>Trust policy</h3><pre className="code">{JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: role.service.startsWith('arn') ? { AWS: role.service } : { Service: role.service }, Action: 'sts:AssumeRole' }] }, null, 2)}</pre><Advisor state={state} of={role} /></Panel>}
    <Panel title="Create role"><Form submit="Create role" onSubmit={d => run(s => createRole(s, text(d, 'name'), text(d, 'service'), all(d, 'policy')), 'iam:CreateRole', roleArn(text(d, 'name')))}>
      <Field label="Role name"><input name="name" placeholder="ec2-s3-reader" autoCapitalize="off" /></Field><Field label="Trusted entity" hint="Choose this account to let IAM users switch to the role."><Options name="service" items={TRUST.map(t => [t, t === THIS_ACCOUNT ? `This account (${ACCOUNT})` : t])} /></Field><Checks options={names(state)} /><br /></Form>
      <Note>To switch roles, sign in as an IAM user that is allowed sts:AssumeRole on the role, then open the account menu. Role sessions last one hour. Compare policy types in <a href="#/access">Advanced IAM</a>, try a trusted partner in <a href="#/cross-account">Cross-account access</a>, and limit the whole account with SCPs in <a href="#/organizations/org-self">Organizations</a>.</Note></Panel>
  </>
}

const SAMPLE = JSON.stringify({ Version: '2012-10-17', Statement: [{ Sid: 'ReadReports', Effect: 'Allow', Action: ['s3:GetObject', 's3:ListBucket'], Resource: ['arn:aws:s3:::my-practice-bucket', 'arn:aws:s3:::my-practice-bucket/*'] }] }, null, 2)
function Policies({ state }: { state: State }) {
  const [selected, setSelected] = useState(''), p = policies(state).find(x => x.name === selected)
  return (
    <>
      <h1>Policies</h1>
      <Panel title="Policies"><Table head={['Policy', 'Type', 'Actions']} empty="" rows={policies(state).map(x => ({ key: x.name, selected: x.name === selected, onClick: () => setSelected(x.name), cells: [<button className="link">{x.name}</button>, x.managed ? 'AWS managed' : 'Customer managed', x.managed ? '–' : <button onClick={e => { e.stopPropagation(); remove(x.name, s => deletePolicy(s, x.name), 'iam:DeletePolicy') }}>Delete</button>] }))} /></Panel>
      {p && <Panel title={p.name}><pre className="code">{policyDocument(p)}</pre>{p.managed && <Note>A shortened version of the AWS policy, covering the services in this simulator.</Note>}</Panel>}
      <Panel title="Create policy"><Form keep submit="Create policy" onSubmit={d => run(s => createPolicyJson(s, text(d, 'name'), text(d, 'json')), 'iam:CreatePolicy')}>
        <Field label="Policy name"><input name="name" placeholder="read-reports" autoCapitalize="off" /></Field><Field label="Policy document (JSON)" hint="Supports Effect, Action, NotAction, Resource, NotResource and Condition with the usual operators. Requests carry aws:SourceIp, aws:RequestedRegion, aws:username, aws:PrincipalArn, aws:MultiFactorAuthPresent, aws:CurrentTime and, for launches, ec2:InstanceType."><textarea name="json" className="code" rows={14} spellCheck={false} defaultValue={SAMPLE} /></Field></Form>
        <Note>Resource limits apply to S3, IAM and sts:AssumeRole. Other services check the action against Resource "*".</Note></Panel>
    </>
  )
}

function Simulator({ state }: { state: State }) {
  const [result, setResult] = useState<Decision>()
  return (
    <>
      <h1>Policy simulator</h1>
      <Panel title="Test a permission">
        <Form keep submit="Run simulation" onSubmit={d => { try { setResult(evaluate(state, text(d, 'user'), text(d, 'action'), text(d, 'resource') || '*', d.has('mfa'), { 'aws:SourceIp': text(d, 'ip'), 'aws:RequestedRegion': text(d, 'region') })); return '' } catch (e) { setResult(undefined); return (e as Error).message } }}>
          <Field label="User"><Options name="user" items={state.users.map(u => [u.name, u.name])} /></Field><Field label="Action"><input name="action" defaultValue="s3:GetObject" autoCapitalize="off" /></Field><Field label="Resource"><input name="resource" defaultValue="*" placeholder="arn:aws:s3:::my-practice-bucket/report.txt" autoCapitalize="off" /></Field><Field label="Source IP address"><input name="ip" defaultValue="203.0.113.10" /></Field><Field label="Requested Region"><Options name="region" items={['ap-south-1', 'us-east-1', 'eu-central-1'].map((r): [string, string] => [r, r])} /></Field><Check name="mfa" label="Signed in with MFA" />
        </Form>
        {result && <p className={result.allowed ? 'success' : 'error'} role="status">{result.allowed ? 'Allowed' : 'Denied'} · {result.reason}</p>}
      </Panel>
    </>
  )
}

function Account({ state }: { state: State }) {
  const p = state.passwordPolicy, [problems, setProblems] = useState<string[]>()
  return (
    <>
      <h1>Account settings</h1>
      <Panel title="Root user" actions={<button onClick={() => { if (state.session?.kind !== 'root') return void perform('', () => { throw new Error('Only the root user can change its own MFA.') }); perform(state.rootMfa ? 'Root MFA is off.' : 'Root MFA is on.', s => ({ ...s, rootMfa: !s.rootMfa })) }}>{state.rootMfa ? 'Turn MFA off' : 'Turn MFA on'}</button>}><p>MFA on the root user: <b className={state.rootMfa ? '' : 'bad'}>{state.rootMfa ? 'On' : 'Off'}</b>. Always turn it on, make no root access keys, and use an IAM user or role for daily work. S3 MFA Delete also needs it.</p></Panel>
      <Panel title="Password policy"><Form keep submit="Save changes" onSubmit={d => run(s => setPasswordPolicy(s, { length: num(d, 'length'), upper: d.has('upper'), lower: d.has('lower'), number: d.has('number'), symbol: d.has('symbol'), expireDays: num(d, 'expire') }), 'iam:UpdateAccountPasswordPolicy')}>
        <Field label="Minimum length"><input name="length" type="number" defaultValue={p.length} /></Field><Check name="upper" label="Require an uppercase letter" on={p.upper} /><Check name="lower" label="Require a lowercase letter" on={p.lower} /><Check name="number" label="Require a number" on={p.number} /><Check name="symbol" label="Require a symbol" on={p.symbol} />
        <Field label="Passwords expire after (days)" hint="0 means never."><input name="expire" type="number" defaultValue={p.expireDays} /></Field></Form></Panel>
      <Panel title="Try a password against the policy"><Form keep submit="Check" onSubmit={d => { setProblems(passwordProblems(p, text(d, 'sample'))); return '' }}><Field label="Made-up password" hint="Do not type a real one. It is not saved."><input name="sample" autoComplete="off" autoCapitalize="off" /></Field></Form>{problems && <p role="status" className={problems.length ? 'error' : 'success'}>{problems.length ? 'Needs ' + problems.join(', ') + '.' : 'Meets the policy.'}</p>}</Panel>
    </>
  )
}

const Report = ({ state }: { state: State }) => (
  <>
    <h1>Credential report</h1>
    <Panel title="All users and their credentials" actions={<button onClick={() => download('credential_report.csv', credentialReport(state))}>Download report</button>}>
      <Table head={['User', 'Password', 'MFA', 'Active keys', 'Last used by keys']} empty="No IAM users." rows={state.users.map(u => { const keys = state.accessKeys.filter(k => k.user === u.name); return { key: u.name, cells: [u.name, u.console ? 'Enabled' : 'None', u.mfa ? 'Yes' : <b className="bad">No</b>, keys.filter(k => k.active).length, keys.map(k => k.lastService).filter(Boolean).join(', ') || '–'] } })} />
    </Panel>
  </>
)
