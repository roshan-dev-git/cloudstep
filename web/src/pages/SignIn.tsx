import { ACCOUNT, mfaCode, signIn, signInRoot } from '../sim/iam'
import type { State } from '../model'
import { run, useNow } from '../store'
import { Field, Form, Panel, text } from '../ui'

export default function SignIn({ state }: { state: State }) {
  const now = useNow(), people = state.users.filter(u => u.console), mfa = people.filter(u => u.mfa)
  return (
    <main className="signin">
      <h1>Cloudstep <small>SIMULATOR</small></h1>
      <Panel title="Sign in as IAM user">
        <p className="note">This is a practice page, not AWS. Never type a real AWS password here. Practice passwords are on the user’s page in IAM.</p>
        <Form keep submit="Sign in" onSubmit={d => run(s => signIn(s, text(d, 'account'), text(d, 'name'), text(d, 'password'), text(d, 'code')))}>
          <Field label="Account ID"><input name="account" defaultValue={ACCOUNT} inputMode="numeric" /></Field>
          <Field label="IAM user name"><input name="name" autoCapitalize="off" autoComplete="off" /></Field>
          <Field label="Practice password"><input name="password" autoCapitalize="off" autoComplete="off" /></Field>
          <Field label="MFA code" hint="Only for users with MFA."><input name="code" inputMode="numeric" autoComplete="off" /></Field>
        </Form>
      </Panel>
      {mfa.length > 0 && <Panel title="Simulated authenticator app"><p className="muted">New codes appear every 30 seconds. This panel stands in for the user’s phone.</p><ul>{mfa.map(u => <li key={u.name}>{u.name} · <code>{mfaCode(u.name, now)}</code></li>)}</ul></Panel>}
      <Panel title="Root user"><p className="muted">Use the root user only for tasks that need it. No password is needed in the simulator.</p><button onClick={() => run(signInRoot)}>Sign in as root</button></Panel>
    </main>
  )
}
