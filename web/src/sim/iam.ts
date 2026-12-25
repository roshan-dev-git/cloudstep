import { hash, log, must, need, type State } from '../model'
import { bucketDecision } from './s3'

export interface Statement { effect: 'Allow' | 'Deny'; action: string; resource?: string; /** Set when the statement only applies with (true) or without (false) MFA. */ mfa?: boolean }
export interface Policy { name: string; statements: Statement[]; managed: boolean }
export interface IamUser { name: string; created: number; groups: string[]; policies: string[]; console: boolean; mfa: boolean; password?: string; passwordSet?: number; lastSignIn?: number }
export interface IamGroup { name: string; policies: string[] }
export interface Role { name: string; service: string; policies: string[] }
/** The secret is shown once and never stored. Only a checksum is kept, to check it in CloudShell. */
export interface AccessKey { id: string; user: string; check: number; active: boolean; created: number; lastUsed?: number; lastService?: string }
export interface PasswordPolicy { length: number; upper: boolean; lower: boolean; number: boolean; symbol: boolean; expireDays: number }
export type Session =
  | { kind: 'root' }
  | { kind: 'user'; name: string; mfa: boolean; expires: number }
  | { kind: 'role'; name: string; expires: number; from: string; mfa: boolean; back: Session }

export const ACCOUNT = '123456789012'
export const THIS_ACCOUNT = `arn:aws:iam::${ACCOUNT}:root`
export const TRUST = ['ec2.amazonaws.com', 'lambda.amazonaws.com', 'ecs-tasks.amazonaws.com', 'states.amazonaws.com', 'cognito-identity.amazonaws.com', 'cloudformation.amazonaws.com', THIS_ACCOUNT]
export const USER_HOURS = 12, ROLE_HOURS = 1
const HOUR = 3600000, DAY = 24 * HOUR

const managed = (name: string, ...actions: string[]): Policy => ({ name, managed: true, statements: actions.map(action => ({ effect: 'Allow', action })) })
export const MANAGED: Policy[] = [
  managed('AdministratorAccess', '*'), managed('ReadOnlyAccess', '*:Describe*', '*:Get*', '*:List*'),
  managed('AmazonEC2FullAccess', 'ec2:*', 'elasticloadbalancing:*', 'autoscaling:*', 'cloudwatch:*'), managed('AmazonEC2ReadOnlyAccess', 'ec2:Describe*', 'elasticloadbalancing:Describe*', 'autoscaling:Describe*'),
  managed('AmazonS3FullAccess', 's3:*'), managed('AmazonS3ReadOnlyAccess', 's3:Get*', 's3:List*'),
  managed('AmazonElasticFileSystemFullAccess', 'elasticfilesystem:*'), managed('AmazonRDSFullAccess', 'rds:*'), managed('AmazonRoute53FullAccess', 'route53:*'),
  managed('AmazonSSMManagedInstanceCore', 'ssm:*', 'ssmmessages:*', 'ec2messages:*'), managed('IAMReadOnlyAccess', 'iam:Get*', 'iam:List*'),
  managed('AWSLambdaBasicExecutionRole', 'logs:*'), managed('AmazonDynamoDBFullAccess', 'dynamodb:*'), managed('AmazonSQSFullAccess', 'sqs:*'), managed('AmazonSNSFullAccess', 'sns:*'), managed('AmazonKinesisFullAccess', 'kinesis:*'), managed('AmazonSESFullAccess', 'ses:*'), managed('SecretsManagerReadWrite', 'secretsmanager:*'), managed('AWSLambda_FullAccess', 'lambda:*'), managed('CloudWatchFullAccess', 'cloudwatch:*', 'logs:*'),
  managed('IAMFullAccess', 'iam:*'), managed('IAMUserChangePassword', 'iam:ChangePassword', 'iam:GetAccountPasswordPolicy'),
]
export const policies = (s: State) => [...MANAGED, ...s.customPolicies]

const IAM_NAME = /^[\w+=,.@-]{1,64}$/
function checkName(name: string, existing: { name: string }[]) {
  need(IAM_NAME.test(name), 'Use up to 64 letters, digits or + = , . @ _ - and no spaces.')
  need(!existing.some(x => x.name.toLowerCase() === name.toLowerCase()), name + ' already exists.')
}
export const userArn = (name: string) => `arn:aws:iam::${ACCOUNT}:user/${name}`
export const roleArn = (name: string) => `arn:aws:iam::${ACCOUNT}:role/${name}`

// ---- Users, groups, roles and policies ----
export function createUser(s: State, name: string, console: boolean, now = Date.now()): State {
  checkName(name, s.users)
  const user: IamUser = { name, created: now, groups: [], policies: [], console, mfa: false, ...(console ? { password: makePassword(s.passwordPolicy), passwordSet: now } : {}) }
  return log({ ...s, users: [...s.users, user] }, 'CreateUser ' + name, now)
}
export function deleteUser(s: State, name: string, now = Date.now()): State {
  need(!s.accessKeys.some(k => k.user === name), 'DeleteConflict: delete this user’s access keys first.')
  return log({ ...s, users: s.users.filter(u => u.name !== name) }, 'DeleteUser ' + name, now)
}
export function updateUser(s: State, name: string, change: Partial<Pick<IamUser, 'groups' | 'policies' | 'mfa' | 'console'>>, now = Date.now()): State {
  return log({ ...s, users: s.users.map(u => {
    if (u.name !== name) return u
    const next = { ...u, ...change }
    return next.console && !next.password ? { ...next, password: makePassword(s.passwordPolicy), passwordSet: now } : next
  }) }, 'UpdateUser ' + name, now)
}
export function createGroup(s: State, name: string, attached: string[], now = Date.now()): State {
  checkName(name, s.userGroups)
  return log({ ...s, userGroups: [...s.userGroups, { name, policies: attached }] }, 'CreateGroup ' + name, now)
}
export function deleteGroup(s: State, name: string, now = Date.now()): State {
  return log({ ...s, userGroups: s.userGroups.filter(g => g.name !== name), users: s.users.map(u => ({ ...u, groups: u.groups.filter(g => g !== name) })) }, 'DeleteGroup ' + name, now)
}
export function createRole(s: State, name: string, service: string, attached: string[], now = Date.now()): State {
  checkName(name, s.roles)
  need(TRUST.includes(service), 'Choose who can assume this role.')
  return log({ ...s, roles: [...s.roles, { name, service, policies: attached }] }, 'CreateRole ' + name, now)
}
export function deleteRole(s: State, name: string, now = Date.now()): State {
  return log({ ...s, roles: s.roles.filter(r => r.name !== name) }, 'DeleteRole ' + name, now)
}
const ACTION = /^(\*|[a-z0-9-]+:[A-Za-z0-9*?]+)$/
export function createPolicy(s: State, name: string, effect: Statement['effect'], action: string, now = Date.now()): State {
  return createPolicyJson(s, name, JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: effect, Action: action, Resource: '*' }] }), now)
}
/** Reads a policy document. Elements the simulator does not evaluate are rejected, never ignored. */
export function parsePolicy(text: string): Statement[] {
  let doc: any
  try { doc = JSON.parse(text) } catch { throw new Error('This is not valid JSON. Check quotes, commas and brackets.') }
  need(doc?.Version === '2012-10-17', 'Set Version to "2012-10-17".')
  const list = [doc.Statement].flat()
  need(list.length && list.every(t => t && typeof t === 'object'), 'Add at least one statement.')
  return list.flatMap((t: any) => {
    const extra = Object.keys(t).find(k => !['Sid', 'Effect', 'Action', 'Resource', 'Condition'].includes(k))
    need(!extra, extra === 'Principal' ? 'Principal belongs in a trust or bucket policy, not an identity policy.' : `${extra} is not supported in this simulator.`)
    need(t.Effect === 'Allow' || t.Effect === 'Deny', 'Effect must be Allow or Deny.')
    const actions = [t.Action].flat(), resources = [t.Resource].flat()
    need(actions.length && actions.every(a => typeof a === 'string' && ACTION.test(a)), 'Write actions such as s3:DeleteObject, s3:* or *.')
    need(resources.length && resources.every(r => typeof r === 'string' && /^(\*|arn:aws:.+)$/.test(r)), 'Resource must be * or an ARN, for example arn:aws:s3:::my-bucket/*.')
    let mfa: boolean | undefined
    if (t.Condition !== undefined) {
      const value = t.Condition?.Bool?.['aws:MultiFactorAuthPresent'] ?? t.Condition?.BoolIfExists?.['aws:MultiFactorAuthPresent']
      need(Object.keys(t.Condition).length === 1 && Object.keys(Object.values(t.Condition)[0] as object).length === 1 && ['true', 'false'].includes(String(value)), 'The only condition simulated is Bool or BoolIfExists with aws:MultiFactorAuthPresent.')
      mfa = String(value) === 'true'
    }
    return actions.flatMap((action: string) => resources.map((resource: string) => ({ effect: t.Effect, action, resource, ...(mfa === undefined ? {} : { mfa }) })))
  })
}
export function createPolicyJson(s: State, name: string, text: string, now = Date.now()): State {
  checkName(name, policies(s))
  return log({ ...s, customPolicies: [...s.customPolicies, { name, managed: false, statements: parsePolicy(text) }] }, 'CreatePolicy ' + name, now)
}
export function deletePolicy(s: State, name: string, now = Date.now()): State {
  need(![...s.users, ...s.userGroups, ...s.roles].some(x => x.policies.includes(name)), 'DeleteConflict: detach this policy from users, groups and roles first.')
  return log({ ...s, customPolicies: s.customPolicies.filter(p => p.name !== name) }, 'DeletePolicy ' + name, now)
}
export const policyDocument = (p: Policy) => JSON.stringify({ Version: '2012-10-17', Statement: p.statements.map(t => ({ Effect: t.effect, Action: t.action, Resource: t.resource ?? '*', ...(t.mfa === undefined ? {} : { Condition: { Bool: { 'aws:MultiFactorAuthPresent': String(t.mfa) } } }) })) }, null, 2)

// ---- Evaluation ----
export interface Decision { allowed: boolean; reason: string }
export const matches = (pattern: string, value: string, flags = '') => new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', flags).test(value)
/** AWS evaluation order for identity policies: explicit Deny wins, then Allow, otherwise implicit deny. */
export function evaluatePolicies(s: State, names: string[], action: string, resource = '*', mfa = false): Decision {
  const hits = policies(s).filter(p => names.includes(p.name)).flatMap(p => p.statements
    .filter(t => matches(t.action, action, 'i') && matches(t.resource ?? '*', resource) && (t.mfa === undefined || t.mfa === mfa)).map(t => ({ policy: p.name, effect: t.effect })))
  const deny = hits.find(h => h.effect === 'Deny'), allow = hits.find(h => h.effect === 'Allow')
  if (deny) return { allowed: false, reason: 'Explicit deny in ' + deny.policy }
  return allow ? { allowed: true, reason: 'Allowed by ' + allow.policy } : { allowed: false, reason: 'Implicit deny: no policy allows it' }
}
const userPolicies = (s: State, u: IamUser) => [...u.policies, ...s.userGroups.filter(g => u.groups.includes(g.name)).flatMap(g => g.policies)]
export function evaluate(s: State, userName: string, action: string, resource = '*', mfa = false): Decision {
  return evaluatePolicies(s, userPolicies(s, must(s.users, u => u.name === userName, 'Choose a user.')), action, resource, mfa)
}
export function decide(s: State, who: Session | null, action: string, resource = '*'): Decision {
  const own = identityDecision(s, who, action, resource)
  if (!who || !resource.startsWith('arn:aws:s3:::')) return own
  // Within one account, a bucket policy can grant access by itself. An explicit deny on either side wins.
  const bucket = bucketDecision(s, who, action, resource)
  if (bucket === 'Deny') return { allowed: false, reason: 'Explicit deny in the bucket policy' }
  return bucket === 'Allow' && own.reason.startsWith('Implicit') ? { allowed: true, reason: 'Allowed by the bucket policy' } : own
}
function identityDecision(s: State, who: Session | null, action: string, resource: string): Decision {
  if (!who) return { allowed: false, reason: 'Not signed in' }
  if (who.kind === 'root') return { allowed: true, reason: 'Root user' }
  if (who.kind === 'user') return s.users.some(u => u.name === who.name) ? evaluate(s, who.name, action, resource, who.mfa) : { allowed: false, reason: 'This user was deleted' }
  const role = s.roles.find(r => r.name === who.name)
  return role ? evaluatePolicies(s, role.policies, action, resource, who.mfa) : { allowed: false, reason: 'This role was deleted' }
}
export const arnOf = (who: Session) => (who.kind === 'root' ? THIS_ACCOUNT : who.kind === 'user' ? userArn(who.name) : `arn:aws:sts::${ACCOUNT}:assumed-role/${who.name}/${who.from}`)
export class AccessDenied extends Error {}
/** Throws the message AWS shows when the caller lacks a permission. */
export function authorize(s: State, action: string, resource = '*', who = s.session) {
  const d = decide(s, who, action, resource)
  if (!d.allowed) throw new AccessDenied(`${who ? arnOf(who) : 'Anonymous'} is not authorized to perform: ${action}${resource === '*' ? '' : ' on resource: ' + resource}. ${d.reason}.`)
}

// ---- Passwords and sign-in ----
export function passwordProblems(p: PasswordPolicy, text: string): string[] {
  return ([[text.length >= p.length, `at least ${p.length} characters`], [!p.upper || /[A-Z]/.test(text), 'an uppercase letter'], [!p.lower || /[a-z]/.test(text), 'a lowercase letter'],
    [!p.number || /\d/.test(text), 'a number'], [!p.symbol || /[^\w\s]/.test(text), 'a symbol']] as [boolean, string][]).filter(([ok]) => !ok).map(([, t]) => t)
}
function randomText(alphabet: string, n: number) {
  return Array.from({ length: n }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('')
}
/** Practice passwords are generated, so nobody types a real one into the simulator. */
const makePassword = (p: PasswordPolicy) => 'Sim-' + randomText('abcdefghjkmnpqrstuvwxyz', 4) + '-' + randomText('23456789', Math.max(4, p.length - 9))
export function setPasswordPolicy(s: State, passwordPolicy: PasswordPolicy, now = Date.now()): State {
  need(Number.isInteger(passwordPolicy.length) && passwordPolicy.length >= 6 && passwordPolicy.length <= 128, 'Set a minimum length from 6 to 128.')
  need(Number.isInteger(passwordPolicy.expireDays) && passwordPolicy.expireDays >= 0 && passwordPolicy.expireDays <= 1095, 'Expiration must be 0 (off) to 1095 days.')
  return log({ ...s, passwordPolicy }, 'UpdateAccountPasswordPolicy', now)
}
export function resetPassword(s: State, name: string, now = Date.now()): State {
  return log({ ...s, users: s.users.map(u => (u.name === name ? { ...u, console: true, password: makePassword(s.passwordPolicy), passwordSet: now } : u)) }, 'UpdateLoginProfile ' + name, now)
}
/** Six digits that change every 30 seconds, like an authenticator app. */
export const mfaCode = (name: string, now = Date.now()) => String(hash(name + Math.floor(now / 30000)) % 1000000).padStart(6, '0')

export function signIn(s: State, account: string, name: string, password: string, code: string, now = Date.now()): State {
  need(account === ACCOUNT, 'There is no practice account with that ID.')
  const user = s.users.find(u => u.name === name)
  if (!user || !user.console || user.password !== password) throw new Error('Your authentication information is incorrect. Please try again.')
  need(!s.passwordPolicy.expireDays || now - (user.passwordSet ?? 0) < s.passwordPolicy.expireDays * DAY, 'Your password has expired. Ask an administrator to reset it.')
  if (user.mfa) need(code === mfaCode(name, now) || code === mfaCode(name, now - 30000), 'The MFA code is missing or incorrect.')
  const next: State = { ...s, users: s.users.map(u => (u === user ? { ...u, lastSignIn: now } : u)), session: { kind: 'user', name, mfa: user.mfa, expires: now + USER_HOURS * HOUR } }
  return log(next, 'ConsoleLogin', now)
}
export const signInRoot = (s: State, now = Date.now()): State => log({ ...s, session: { kind: 'root' } }, 'ConsoleLogin · root user', now)
export const signOut = (s: State): State => ({ ...s, session: null })

export function switchRole(s: State, name: string, now = Date.now()): State {
  const role = s.roles.find(r => r.name === name), who = s.session
  need(role && who, 'Invalid information in one or more fields.')
  // Role chaining from the console always starts again from the signed-in user.
  const base = who!.kind === 'role' ? who!.back : who!
  need(base.kind === 'user', 'Roles cannot be assumed by the root user. Sign in as an IAM user first.')
  need(role!.service === THIS_ACCOUNT, `The trust policy of ${name} allows ${role!.service} only.`)
  authorize(s, 'sts:AssumeRole', roleArn(name), base)
  const user = base as Extract<Session, { kind: 'user' }>
  return log({ ...s, session: { kind: 'role', name, from: user.name, mfa: user.mfa, back: base, expires: now + ROLE_HOURS * HOUR } }, `AssumeRole ${name} from ${user.name}`, now)
}
export const switchBack = (s: State): State => (s.session?.kind === 'role' ? { ...s, session: s.session.back } : s)

/** Ends expired sessions and those whose user or role was deleted. */
export function tickIam(s: State, now = Date.now()): State {
  const who = s.session
  if (who?.kind === 'role' && (now >= who.expires || !s.roles.some(r => r.name === who.name))) return { ...s, session: who.back }
  if (who?.kind === 'user' && (now >= who.expires || !s.users.some(u => u.name === who.name))) return { ...s, session: null }
  return s
}

// ---- Access keys ----
/** Practice key IDs start with CSIM, never AKIA, so they cannot be mistaken for real ones. */
export function createAccessKey(s: State, user: string, now = Date.now()): { state: State; id: string; secret: string } {
  must(s.users, u => u.name === user, 'User not found.')
  need(s.accessKeys.filter(k => k.user === user).length < 2, 'LimitExceeded: a user can have two access keys. Delete one first.')
  const id = 'CSIM' + randomText('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', 16), secret = 'simulated-' + randomText('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 30)
  return { state: log({ ...s, accessKeys: [...s.accessKeys, { id, user, check: hash(secret), active: true, created: now }] }, 'CreateAccessKey ' + user, now), id, secret }
}
export function setKeyActive(s: State, id: string, active: boolean, now = Date.now()): State {
  return log({ ...s, accessKeys: s.accessKeys.map(k => (k.id === id ? { ...k, active } : k)) }, 'UpdateAccessKey ' + id, now)
}
export function deleteAccessKey(s: State, id: string, now = Date.now()): State {
  need(!s.accessKeys.find(k => k.id === id)?.active, 'Deactivate the key before you delete it.')
  return log({ ...s, accessKeys: s.accessKeys.filter(k => k.id !== id) }, 'DeleteAccessKey ' + id, now)
}
/** Turns a key pair into the identity the CLI acts as. Access key calls carry no MFA. */
export function keyIdentity(s: State, id: string, secret: string, now = Date.now()): Session {
  const key = s.accessKeys.find(k => k.id === id)
  need(key && key.active, 'InvalidClientTokenId: the security token included in the request is invalid.')
  need(key!.check === hash(secret), 'SignatureDoesNotMatch: check the secret access key.')
  return { kind: 'user', name: key!.user, mfa: false, expires: now + HOUR }
}

export function credentialReport(s: State, now = Date.now()): string {
  const days = (t?: number) => (t === undefined ? 'N/A' : String(Math.floor((now - t) / DAY)))
  const rows = s.users.map(u => {
    const keys = s.accessKeys.filter(k => k.user === u.name)
    return [u.name, userArn(u.name), u.console, days(u.passwordSet), u.lastSignIn ? new Date(u.lastSignIn).toISOString() : 'no_information', u.mfa, ...[0, 1].flatMap(n => [keys[n]?.active ?? false, days(keys[n]?.created), keys[n]?.lastService ?? 'N/A'])].join(',')
  })
  return ['user,arn,password_enabled,password_age_days,password_last_used,mfa_active,key_1_active,key_1_age_days,key_1_last_service,key_2_active,key_2_age_days,key_2_last_service', ...rows].join('\n')
}
