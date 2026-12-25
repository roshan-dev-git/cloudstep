// CloudShell engine, moved from cloudshell.js. It only runs the simulated commands listed here.
// Nothing executes on a computer and nothing contacts AWS.
import { cli, cliOperations, cliServices } from '../svc/api'
import { Ctx } from '../svc/kit'
import { AMIS, AZS, SHELL_HOME, TYPES, addRule, createKeyPair, createSecurityGroup, createSubnet, createVpc, must, need, type Instance, type SecurityGroup, type Shell, type State, type Subnet, type Vpc } from '../model'
import { arnOf, authorize, createAccessKey, createUser, deleteAccessKey, deleteUser, keyIdentity, roleArn, setKeyActive, updateUser, userArn, ACCOUNT, policies, type Session } from './iam'
import { attachVolume, createSnapshot, createVolume, deleteSnapshot, deleteVolume, detachVolume, type VolumeType } from './storage'
import * as net from './network'
import { classOf, createBucket, deleteBucket, deleteObject, isArchived, presign, putObject, readObject, restoreObject, setBlockPublic, setBucketPolicy, setVersioning, setWebsite, type StorageClass } from './s3'
import { launchInstances, power } from './compute'
import { targetHealth, updateAsg, members } from './balancing'
import { createDbSnapshot, rebootDatabase, startDatabase, stopDatabase } from './rds'

export const REGION = 'ap-south-1'
export interface Term { cwd: string; env: Record<string, string>; lines: [string, '' | 'note' | 'bad' | 'prompt'][]; code: number; keyId: string; secret: string; /** Home folder of a session outside CloudShell. It may use the whole disk. */ home?: string
  /** Handles commands before the shell does. Undefined passes the command on. */ extra?: (op: string, args: string[], input: string) => string | undefined
  /** Throws when the user may not write here. */ guard?: (path: string) => void; label?: () => string }
/** Reads and writes the simulator state. */
export interface Host { get: () => State; set: (next: State) => void; confirm: (question: string) => boolean }

export const newTerm = (): Term => ({
  cwd: SHELL_HOME, env: { HOME: SHELL_HOME, USER: 'cloudshell-user', AWS_REGION: REGION, AWS_DEFAULT_REGION: REGION }, code: 0, keyId: '', secret: '',
  lines: [['Welcome to CloudShell · Cloudstep training account\nType help for commands or choose Practice for a guided lab. Use sample data only.', 'note']],
})
export const prompt = (t: Term) => t.label?.() ?? t.cwd.replace(SHELL_HOME, '~') + ' $'

export const LABS: Record<string, string[]> = {
  'Store a file in S3': ['aws sts get-caller-identity', 'export BUCKET=cloudstep-practice-42', 'aws s3 mb s3://$BUCKET', 'echo "hello from CloudShell" > hello.txt', 'aws s3 cp hello.txt s3://$BUCKET/hello.txt', 'aws s3 ls s3://$BUCKET', 'aws s3 cp s3://$BUCKET/hello.txt -'],
  'Queue and topic': ['aws sqs create-queue --queue-name orders', 'export Q=$(aws sqs get-queue-url --queue-name orders --query QueueUrl --output text)', 'aws sqs send-message --queue-url $Q --message-body "order 1"', 'aws sqs receive-message --queue-url $Q', 'aws sns create-topic --name news', 'aws sns list-topics'],
  'DynamoDB table': ['aws dynamodb create-table --table-name users --key-schema AttributeName=id,KeyType=HASH --billing-mode PAY_PER_REQUEST', "aws dynamodb put-item --table-name users --item '{\"id\":{\"S\":\"amy\"},\"score\":{\"N\":\"5\"}}'", "aws dynamodb get-item --table-name users --key '{\"id\":{\"S\":\"amy\"}}'", 'aws dynamodb scan --table-name users --query "Items[].id.S"'],
  'Your own Lambda function': ["echo 'export const handler = async (event) => { console.log(event); return { hello: event.name } }' > index.mjs", 'aws lambda create-function --function-name hello --runtime nodejs22.x --handler index.handler --role none --zip-file fileb://index.mjs', "aws lambda invoke --function-name hello --payload '{\"name\":\"Amy\"}' out.json", 'cat out.json'],
  'Settings and secrets': ['aws ssm put-parameter --name /app/dev/url --value db.example.com --type String', 'aws ssm get-parameter --name /app/dev/url --query Parameter.Value --output text', "aws secretsmanager create-secret --name dev/db --secret-string '{\"username\":\"app\",\"password\":\"practice-only\"}'", 'aws secretsmanager get-secret-value --secret-id dev/db'],
  'Build a network': ['aws ec2 create-vpc --cidr-block 10.45.0.0/16', 'export VPC=$(aws ec2 describe-vpcs --query "Vpcs[-1].VpcId" --output text)', 'aws ec2 create-subnet --vpc-id $VPC --cidr-block 10.45.1.0/24', 'aws ec2 create-security-group --group-name web --description web --vpc-id $VPC', 'aws ec2 describe-subnets --output table'],
  'Make a subnet public': ['export VPC=$(aws ec2 describe-vpcs --query "Vpcs[-1].VpcId" --output text)', 'aws ec2 create-internet-gateway', 'export IGW=$(aws ec2 describe-internet-gateways --query "InternetGateways[-1].InternetGatewayId" --output text)', 'aws ec2 attach-internet-gateway --internet-gateway-id $IGW --vpc-id $VPC', 'aws ec2 create-route-table --vpc-id $VPC', 'export RTB=$(aws ec2 describe-route-tables --query "RouteTables[-1].RouteTableId" --output text)', 'aws ec2 create-route --route-table-id $RTB --destination-cidr-block 0.0.0.0/0 --gateway-id $IGW', 'export SUBNET=$(aws ec2 describe-subnets --query "Subnets[-1].SubnetId" --output text)', 'aws ec2 associate-route-table --route-table-id $RTB --subnet-id $SUBNET', 'aws ec2 modify-subnet-attribute --subnet-id $SUBNET --map-public-ip-on-launch', 'aws ec2 describe-route-tables --output table'],
  'Host a static website': ['aws s3 mb s3://cloudstep-site-42', 'echo "<h1>Hello from S3</h1>" > index.html', 'aws s3 cp index.html s3://cloudstep-site-42/index.html', 'aws s3 website s3://cloudstep-site-42 --index-document index.html', 'aws s3api put-public-access-block --bucket cloudstep-site-42 --public-access-block-configuration BlockPublicAcls=false,IgnorePublicAcls=false,BlockPublicPolicy=false,RestrictPublicBuckets=false', `echo '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":"*","Action":"s3:GetObject","Resource":"arn:aws:s3:::cloudstep-site-42/*"}]}' > policy.json`, 'aws s3api put-bucket-policy --bucket cloudstep-site-42 --policy file://policy.json', 'aws s3api get-bucket-website --bucket cloudstep-site-42', 'aws s3 presign s3://cloudstep-site-42/index.html --expires-in 300'],
  'Launch Linux after networking': ['export SUBNET=$(aws ec2 describe-subnets --query "Subnets[-1].SubnetId" --output text)', 'export SG=$(aws ec2 describe-security-groups --query "SecurityGroups[-1].GroupId" --output text)', 'aws ec2 authorize-security-group-ingress --group-id $SG --protocol tcp --port 22 --cidr 203.0.113.10/32', 'aws ec2 create-key-pair --key-name demo-key', 'aws ec2 run-instances --image-id ami-lab-linux --instance-type t3.micro --key-name demo-key --subnet-id $SUBNET --security-group-ids $SG', 'aws ec2 describe-instances --output table'],
  'Investigate access': ['aws iam list-roles', 'aws ec2 describe-instances --query "Reservations[].Instances[].InstanceId" --output text', 'aws s3api list-buckets --query "Buckets[].Name" --output text', 'aws configure list'],
  'Back up a disk': ['aws ec2 create-volume --availability-zone ap-south-1a --size 10 --volume-type gp3', 'export VOL=$(aws ec2 describe-volumes --query "Volumes[-1].VolumeId" --output text)', 'aws ec2 create-snapshot --volume-id $VOL --description nightly', 'aws ec2 describe-snapshots --output table'],
  'Create a CLI user': ['aws iam create-user --user-name cli-user', 'aws iam attach-user-policy --user-name cli-user --policy-arn arn:aws:iam::aws:policy/AmazonS3ReadOnlyAccess', 'aws iam list-attached-user-policies --user-name cli-user', 'aws iam list-access-keys --user-name cli-user'],
}

export const SERVICES: Record<string, string> = {
  sts: 'get-caller-identity', configure: 'list get set', s3: 'ls mb cp rm rb presign website', s3api: 'list-buckets create-bucket head-bucket list-objects-v2 get-bucket-versioning put-bucket-versioning put-object get-object head-object get-bucket-policy put-bucket-policy delete-bucket-policy get-public-access-block put-public-access-block get-bucket-encryption get-bucket-website get-bucket-lifecycle-configuration get-bucket-replication restore-object',
  ec2: 'describe-instances describe-vpcs describe-subnets describe-security-groups describe-key-pairs describe-volumes describe-snapshots describe-images describe-regions create-vpc create-subnet create-security-group authorize-security-group-ingress start-instances stop-instances reboot-instances terminate-instances run-instances create-key-pair create-volume attach-volume detach-volume delete-volume create-snapshot delete-snapshot create-internet-gateway attach-internet-gateway detach-internet-gateway delete-internet-gateway create-route-table create-route delete-route associate-route-table delete-route-table modify-subnet-attribute allocate-address associate-address disassociate-address release-address create-nat-gateway delete-nat-gateway delete-subnet delete-vpc describe-internet-gateways describe-route-tables describe-addresses describe-nat-gateways describe-network-acls describe-vpc-peering-connections describe-vpc-endpoints',
  iam: 'list-roles list-users list-groups list-policies get-role create-user delete-user attach-user-policy detach-user-policy list-attached-user-policies create-access-key list-access-keys update-access-key delete-access-key',
  elbv2: 'describe-load-balancers describe-target-groups describe-target-health', autoscaling: 'describe-auto-scaling-groups set-desired-capacity',
  efs: 'describe-file-systems', rds: 'describe-db-instances describe-db-snapshots create-db-snapshot stop-db-instance start-db-instance reboot-db-instance', route53: 'list-hosted-zones list-resource-record-sets list-health-checks',
}
export const BUILTINS = 'help clear pwd ls cd mkdir touch cat echo rm cp mv whoami date env export unset history head tail grep wc aws'.split(' ')
const FLAGS: Record<string, string> = {
  'create-internet-gateway': 'tag-specifications',
  'attach-internet-gateway': 'internet-gateway-id vpc-id',
  'detach-internet-gateway': 'internet-gateway-id vpc-id',
  'delete-internet-gateway': 'internet-gateway-id',
  'create-route-table': 'vpc-id tag-specifications',
  'create-route': 'route-table-id destination-cidr-block gateway-id nat-gateway-id vpc-peering-connection-id',
  'delete-route': 'route-table-id destination-cidr-block',
  'associate-route-table': 'route-table-id subnet-id',
  'delete-route-table': 'route-table-id',
  'modify-subnet-attribute': 'subnet-id map-public-ip-on-launch no-map-public-ip-on-launch',
  'allocate-address': 'domain',
  'associate-address': 'allocation-id instance-id',
  'disassociate-address': 'allocation-id',
  'release-address': 'allocation-id',
  'create-nat-gateway': 'subnet-id allocation-id tag-specifications',
  'delete-nat-gateway': 'nat-gateway-id',
  'delete-subnet': 'subnet-id',
  'delete-vpc': 'vpc-id',
  'presign': 'expires-in',
  'website': 'index-document error-document',
  'cp': 'storage-class',
  'get-bucket-policy': 'bucket',
  'put-bucket-policy': 'bucket policy',
  'delete-bucket-policy': 'bucket',
  'get-public-access-block': 'bucket',
  'put-public-access-block': 'bucket public-access-block-configuration',
  'get-bucket-encryption': 'bucket',
  'get-bucket-website': 'bucket',
  'get-bucket-lifecycle-configuration': 'bucket',
  'get-bucket-replication': 'bucket',
  'restore-object': 'bucket key restore-request',
  'create-vpc': 'cidr-block tag-specifications', 'create-subnet': 'vpc-id cidr-block availability-zone tag-specifications', 'create-security-group': 'group-name description vpc-id', 'authorize-security-group-ingress': 'group-id protocol port cidr source-group',
  'create-key-pair': 'key-name', 'run-instances': 'image-id subnet-id security-group-ids key-name instance-type count tag-specifications associate-public-ip-address no-associate-public-ip-address', 'start-instances': 'instance-ids', 'stop-instances': 'instance-ids', 'reboot-instances': 'instance-ids', 'terminate-instances': 'instance-ids',
  'describe-instances': 'instance-ids', 'describe-vpcs': 'vpc-ids', 'describe-subnets': 'subnet-ids', 'describe-security-groups': 'group-ids', 'get-role': 'role-name', 'head-bucket': 'bucket', 'list-objects-v2': 'bucket prefix', 'create-bucket': 'bucket create-bucket-configuration',
  'get-bucket-versioning': 'bucket', 'put-bucket-versioning': 'bucket versioning-configuration', 'get-object': 'bucket key', 'head-object': 'bucket key', 'put-object': 'bucket key body storage-class',
  'create-volume': 'availability-zone size volume-type iops snapshot-id', 'attach-volume': 'volume-id instance-id', 'detach-volume': 'volume-id instance-id', 'delete-volume': 'volume-id', 'create-snapshot': 'volume-id description', 'delete-snapshot': 'snapshot-id',
  'create-user': 'user-name', 'delete-user': 'user-name', 'attach-user-policy': 'user-name policy-arn', 'detach-user-policy': 'user-name policy-arn', 'list-attached-user-policies': 'user-name', 'create-access-key': 'user-name', 'list-access-keys': 'user-name', 'update-access-key': 'user-name access-key-id status', 'delete-access-key': 'user-name access-key-id',
  'describe-target-health': 'target-group-arn', 'set-desired-capacity': 'auto-scaling-group-name desired-capacity', 'create-db-snapshot': 'db-instance-identifier db-snapshot-identifier', 'stop-db-instance': 'db-instance-identifier', 'start-db-instance': 'db-instance-identifier', 'reboot-db-instance': 'db-instance-identifier', 'list-resource-record-sets': 'hosted-zone-id',
}
/** Flags that take no value. */
const SWITCHES = ['map-public-ip-on-launch', 'no-map-public-ip-on-launch', 'associate-public-ip-address', 'no-associate-public-ip-address']
const HELP = `Cloudstep Bash simulation · ${REGION}\n${BUILTINS.join(' ')}\nUse aws help or aws <service> help. Tab completes commands and local paths.\nSupports quotes, $variables, simple $(commands), >, >> and pipes.\n↑ ↓ history · Ctrl+C cancel · Ctrl+L clear. Home is shared between tabs.\nNo network, real credentials, package installs or native programs.`

const fail = (message: string): never => { throw new Error(message) }
export const baseName = (k: string) => k.split('/').pop()!
export const parentOf = (k: string) => k.slice(0, k.lastIndexOf('/')) || '/'
const bytes = (text: string) => new TextEncoder().encode(text).length
export function pathOf(t: Term, s: string): string {
  const parts: string[] = [], full = s.startsWith('/') ? s : s === '~' || s.startsWith('~/') ? (t.home ?? SHELL_HOME) + s.slice(1) : t.cwd + '/' + s
  for (const p of full.split('/')) if (p === '..') parts.pop(); else if (p && p !== '.') parts.push(p)
  const k = '/' + parts.join('/')
  need(t.home || k === SHELL_HOME || k.startsWith(SHELL_HOME + '/'), 'Simulator file access is limited to ' + SHELL_HOME)
  return k
}
const setShell = (h: Host, change: Partial<Shell>) => { const s = h.get(); h.set({ ...s, shell: { ...s.shell, ...change } }) }
const isDir = (h: Host, k: string) => h.get().shell.dirs.includes(k)
export function readFile(h: Host, k: string): string {
  const { files } = h.get().shell
  return Object.hasOwn(files, k) ? files[k] : fail('No such file: ' + k)
}
export function writeFile(h: Host, k: string, text: string, append = false) {
  need(isDir(h, parentOf(k)) && !isDir(h, k), 'Missing parent directory or invalid file: ' + k)
  const { files } = h.get().shell, next = { ...files, [k]: (append && Object.hasOwn(files, k) ? files[k] : '') + text }
  need(JSON.stringify(next).length < 500000, 'Training home limit reached (500 KB). Remove unused files.')
  setShell(h, { files: next })
}
function removeFile(h: Host, k: string) {
  const { [k]: _, ...files } = h.get().shell.files
  setShell(h, { files })
}

/** Supports field names, [] projections and numeric indexes. */
function project(value: any, query?: string): unknown {
  if (!query) return value
  need(/^[\w.[\]*-]+$/.test(query), 'Supported --query syntax: field names, [] projections and numeric indexes.')
  const walk = (v: any, [x, ...rest]: string[]): any => {
    if (x === undefined) return v
    if (x === '[]' || x === '[*]') return (Array.isArray(v) ? v : []).flatMap(y => [walk(y, rest)].flat()).filter(y => y != null)
    return walk(x.startsWith('[') ? v?.at?.(Number(x.slice(1, -1))) : v?.[x], rest)
  }
  return walk(value, query.match(/\w+|\[(?:\*|-?\d+)?\]/g) ?? []) ?? null
}
function format(value: any, mode: string): string {
  if (mode === 'json') return JSON.stringify(value, null, 4)
  let rows: any[] = Array.isArray(value) ? value : [value]
  if (mode === 'table' && rows.length === 1 && Array.isArray(Object.values(rows[0] ?? {})[0])) rows = Object.values(rows[0])[0] as any[]
  const text = rows.map(r => (typeof r === 'object' && r ? Object.values(r).map(v => (typeof v === 'object' ? JSON.stringify(v) : String(v))) : [String(r)]))
  if (mode === 'table' && rows[0] && typeof rows[0] === 'object') text.unshift(Object.keys(rows[0]))
  return text.map(r => r.join(mode === 'table' ? '  |  ' : '\t')).join('\n')
}

const PREFIX: Record<string, string> = { elbv2: 'elasticloadbalancing', efs: 'elasticfilesystem', s3api: 's3' }
const S3_ACTIONS: Record<string, string> = { 'list-buckets': 'ListAllMyBuckets', 'head-bucket': 'ListBucket', 'list-objects-v2': 'ListBucket', 'head-object': 'GetObject', 'get-public-access-block': 'GetBucketPublicAccessBlock', 'put-public-access-block': 'PutBucketPublicAccessBlock', 'get-bucket-encryption': 'GetEncryptionConfiguration', 'get-bucket-lifecycle-configuration': 'GetLifecycleConfiguration', 'get-bucket-replication': 'GetReplicationConfiguration' }
const pascal = (op: string) => op.split('-').map(w => (['db'].includes(w) ? 'DB' : w[0].toUpperCase() + w.slice(1))).join('')

/** True when the general command runner in svc/api.ts handles this command. */
const isGeneral = (svc = '', op = '') => !Object.hasOwn(SERVICES, svc) ? cliServices().includes(svc) : svc !== 'configure' && svc !== 's3' && !SERVICES[svc].split(' ').includes(op) && cliOperations(svc).includes(op)
const operations = (svc: string) => [...new Set([...(SERVICES[svc]?.split(' ') ?? []), ...(svc === 'configure' || svc === 's3' ? [] : cliOperations(svc))])]
function identity(t: Term, h: Host): Session {
  const s = h.get(), now = Date.now(), who: Session = t.keyId ? keyIdentity(s, t.keyId, t.secret, now) : s.session ?? fail('You are signed out of the console.')
  if (t.keyId) h.set({ ...s, accessKeys: s.accessKeys.map(k => (k.id === t.keyId ? { ...k, lastUsed: now } : k)) })
  return who
}
function general(t: Term, h: Host, args: string[]): string {
  const flags = new Map<string, string[]>(), pos: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--help') { pos.push('help'); continue }
    if (!args[i].startsWith('--')) { pos.push(args[i]); continue }
    const [flag, ...value] = args[i].slice(2).split('='), list = value.length ? [value.join('=')] : []
    if (!value.length) while (i + 1 < args.length && !args[i + 1].startsWith('--') && !(pos[0] === 'lambda' && pos[1] === 'invoke' && list.length)) list.push(args[++i])
    flags.set(flag, list.map(v => (/^fileb?:\/\//.test(v) ? readFile(h, pathOf(t, v.replace(/^fileb?:\/\//, ''))) : v)))
  }
  const [svc, op, x] = pos, one = (k: string) => { const v = flags.get(k)?.[0]; flags.delete(k); return v }
  if (!op || op === 'help') return `aws ${svc} <operation>\n` + operations(svc).join('\n')
  for (const k of ['no-cli-pager', 'cli-binary-format']) flags.delete(k)
  const query = one('query'), mode = one('output') || 'json'; need((one('region') ?? REGION) === REGION, 'Only ap-south-1 is simulated.'); need(['json', 'text', 'table'].includes(mode), 'Choose json, text or table.')
  const who = identity(t, h), before = h.get(), c = new Ctx({ ...before, session: who }, Date.now()), allow = (action: string) => authorize(before, action, '*', who)
  let out: any
  if (svc === 'logs' && op === 'tail') { need(x, 'Usage: aws logs tail /aws/lambda/my-function'); return cli(c, 'logs', 'filter-log-events', new Map([['log-group-name', [x]]]), allow).events.map((e: any) => `${new Date(e.timestamp).toISOString()} ${e.message}`).join('\n') }
  out = cli(c, svc, op, flags, allow)
  if (!/^(list|describe|get|scan|query|help)/.test(op)) c.log(`${op.split('-').map(w => w[0].toUpperCase() + w.slice(1)).join('')} ${flags.get('name')?.[0] ?? [...flags.values()][0]?.[0]?.slice(0, 60) ?? ''}`)
  h.set({ ...c.s, session: before.session })
  if (svc === 'lambda' && op === 'invoke') { const { Payload, ...rest } = out; if (x && Payload !== undefined) writeFile(h, pathOf(t, x), Payload); out = x ? rest : out }
  if (out === undefined || out === null || (typeof out === 'object' && !Object.keys(out).length)) return ''
  return typeof out === 'string' && mode === 'json' && !query ? out : format(project(out, query), mode)
}
function aws(t: Term, h: Host, args: string[]): string {
  if (args.includes('--version')) return 'aws-cli/2 (Cloudstep simulator)'
  if (isGeneral(args[0], args[1])) return general(t, h, args)
  const opts = new Map<string, string>(), pos: string[] = []
  for (let i = 0; i < args.length; i++) {
    const k = args[i]
    if (k === '--help') pos.push('help')
    else if (k === '--no-cli-pager') continue
    else if (SWITCHES.includes(k.slice(2))) opts.set(k.slice(2), 'true')
    else if (k.startsWith('--')) {
      const [flag, ...value] = k.slice(2).split('=')
      need(value.length || (i + 1 < args.length && !args[i + 1].startsWith('--')), 'Expected argument for ' + k)
      opts.set(flag, value.length ? value.join('=') : args[++i])
    } else pos.push(k)
  }
  let [svc, op, x, y] = pos
  const opt = (k: string) => opts.get(k), req = (k: string) => opt(k) || fail('Missing required parameter --' + k)
  if (!svc || svc === 'help') return 'AWS CLI · supported services\n' + [...new Set([...Object.keys(SERVICES), ...cliServices()])].join('  ') + '\nTry aws ec2 help'
  need(Object.hasOwn(SERVICES, svc), 'Unsupported service. Run aws help.')
  if (x === 'help' && Object.hasOwn(FLAGS, op)) return `Training flags for ${op}: ${FLAGS[op].split(' ').map(f => '--' + f).join(' ')}${op === 'run-instances' ? '\nUse --image-id ami-lab-linux or one of your own AMI IDs, one subnet and one security group.' : ''}`
  if (!op || op === 'help' || x === 'help') return `aws ${svc} <operation>\n` + operations(svc).join('\n')
  need(SERVICES[svc].split(' ').includes(op), `Unsupported operation. Try aws ${svc} help`)
  const valid = ['region', 'output', 'query', ...(FLAGS[op] ?? '').split(' ')]
  for (const k of opts.keys()) need(valid.includes(k), `Unsupported option --${k}. Try aws ${svc} ${op} help`)
  need(pos.length <= (svc === 's3' && op === 'cp' ? 4 : svc === 'configure' ? 4 : svc === 's3' || op === 'get-object' ? 3 : 2), 'Unexpected arguments. Supply a single resource per operation.')
  if (opt('create-bucket-configuration')) need(opt('create-bucket-configuration') === 'LocationConstraint=' + REGION, 'Choose LocationConstraint=' + REGION)
  need(!opt('region') || opt('region') === REGION, 'Only ap-south-1 is simulated.')
  const mode = opt('output') || 'json'
  need(['json', 'text', 'table'].includes(mode), 'Choose json, text or table.')

  if (svc === 'configure') {
    if (op === 'list') return `Name        Value                 Type\nprofile     default               simulated\naccess_key  ${t.keyId || 'console session'}  ${t.keyId ? 'configured' : 'cloudshell'}\nregion      ap-south-1            env`
    if (op === 'get') return x === 'region' ? REGION : x === 'aws_access_key_id' ? t.keyId : fail('Only region and aws_access_key_id can be read.')
    need(x === 'aws_access_key_id' || x === 'aws_secret_access_key', 'Set aws_access_key_id or aws_secret_access_key to a simulated key from the IAM console.')
    if (x === 'aws_access_key_id') t.keyId = y ?? ''
    else t.secret = y ?? ''
    return y ? '' : 'Cleared. CloudShell uses your console session.'
  }

  const s = h.get(), now = Date.now(), who: Session = t.keyId ? keyIdentity(s, t.keyId, t.secret, now) : s.session ?? fail('You are signed out of the console.')
  if (t.keyId) h.set({ ...s, accessKeys: s.accessKeys.map(k => (k.id === t.keyId ? { ...k, lastUsed: now, lastService: svc } : k)) })
  const allow = (action: string, resource = '*') => authorize(h.get(), action, resource, who)
  /** Applies a change as the CLI identity, so the activity log names the right caller. */
  const apply = (change: (s: State) => State) => { const session = h.get().session, next = change({ ...h.get(), session: who }); h.set({ ...next, session }) }
  const prefix = PREFIX[svc] ?? svc
  if (!['s3', 's3api', 'sts'].includes(svc)) allow(`${prefix}:${svc === 'route53' && op === 'list-resource-record-sets' ? 'ListResourceRecordSets' : pascal(op)}`, svc === 'iam' && opt('user-name') ? userArn(opt('user-name')!) : opt('role-name') ? roleArn(opt('role-name')!) : '*')
  const error = (code: string, message: string) => fail(`An error occurred (${code}) when calling ${op}: ${message}`)
  const bucket = (n: string) => h.get().buckets.find(b => b.name === n) ?? error('NoSuchBucket', 'Check the bucket name or use aws s3 ls')
  const object = (n: string, k: string) => bucket(n).objects.find(o => o.key === k && !o.deleted) ?? error('NoSuchKey', `Use aws s3 ls s3://${n} to check the exact key.`)
  const live = (n: string, from = '') => bucket(n).objects.filter(o => !o.deleted && o.key.startsWith(from))
  const s3 = (action: string, n?: string, k?: string) => allow('s3:' + action, n ? `arn:aws:s3:::${n}${k === undefined ? '' : '/' + k}` : '*')
  const bucketSetting = (op: string, n: string): unknown => {
    const b = bucket(n)
    switch (op) {
      case 'put-bucket-policy': { const p = req('policy'), text = p.startsWith('file://') ? readFile(h, pathOf(t, p.slice(7))) : p; need(text.trim(), 'MalformedPolicy: the policy is empty.'); apply(v => setBucketPolicy(v, n, text)); return '' }
      case 'delete-bucket-policy': apply(v => setBucketPolicy(v, n, '')); return ''
      case 'get-bucket-policy': return { Policy: b.policy ?? error('NoSuchBucketPolicy', 'The bucket policy does not exist') }
      case 'put-public-access-block': {
        const all = ['BlockPublicAcls', 'IgnorePublicAcls', 'BlockPublicPolicy', 'RestrictPublicBuckets'], given = req('public-access-block-configuration').split(',')
        const on = given.every(g => all.includes(g.split('=')[0]) && g.endsWith('=true')), off = given.every(g => all.includes(g.split('=')[0]) && g.endsWith('=false'))
        need(given.length === 4 && (on || off), 'Set all four settings to the same value here: ' + all.map(a => a + '=false').join(','))
        apply(v => setBlockPublic(v, n, on)); return ''
      }
      case 'get-public-access-block': { const on = b.blockPublic !== false; return { PublicAccessBlockConfiguration: { BlockPublicAcls: on, IgnorePublicAcls: on, BlockPublicPolicy: on, RestrictPublicBuckets: on } } }
      case 'get-bucket-encryption': return { ServerSideEncryptionConfiguration: { Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: b.encryption === 'SSE-KMS' ? 'aws:kms' : 'AES256' } }] } }
      case 'get-bucket-website': return b.website ? { IndexDocument: { Suffix: b.website.index }, ...(b.website.error ? { ErrorDocument: { Key: b.website.error } } : {}) } : error('NoSuchWebsiteConfiguration', 'The bucket has no website configuration')
      case 'get-bucket-lifecycle-configuration': return b.lifecycle?.length ? { Rules: b.lifecycle.map(r => ({ ID: r.id, Status: 'Enabled', Filter: { Prefix: r.prefix }, Transitions: r.transitions.map(q => ({ Days: q.days, StorageClass: q.to })), ...(r.expireDays ? { Expiration: { Days: r.expireDays } } : {}), ...(r.noncurrentDays ? { NoncurrentVersionExpiration: { NoncurrentDays: r.noncurrentDays } } : {}) })) } : error('NoSuchLifecycleConfiguration', 'The lifecycle configuration does not exist')
      default: return b.replication ? { ReplicationConfiguration: { Rules: [{ Status: 'Enabled', Filter: { Prefix: b.replication.prefix }, Destination: { Bucket: 'arn:aws:s3:::' + b.replication.to } }] } } : error('ReplicationConfigurationNotFoundError', 'The replication configuration was not found')
    }
  }
  let out: unknown

  if (svc === 'sts') out = { UserId: 'CLOUDSTEPUSER', Account: ACCOUNT, Arn: arnOf(who) }
  else if (svc === 's3') {
    const uri = (v?: string): [string, string] => { const m = v?.match(/^s3:\/\/([^/]+)\/?(.*)$/); return m ? [m[1], m[2]] : fail('Expected s3://bucket/key') }
    if (op === 'ls' && x && !x.startsWith('s3://')) x = 's3://' + x
    if (op === 'ls' && !x) { s3('ListAllMyBuckets'); return h.get().buckets.map(b => b.name).join('\n') }
    if (op === 'cp') {
      need(x && y && (x.startsWith('s3://') || y.startsWith('s3://')), 'Usage: aws s3 cp local-file s3://bucket/key (or reverse)')
      const src = x.startsWith('s3://'), dest = y.startsWith('s3://'), [sn, sk] = src ? uri(x) : ['', x]
      if (src) s3('GetObject', sn, sk)
      if (src) object(sn, sk)
      const text = src ? readObject(h.get(), sn, sk).body : readFile(h, pathOf(t, x))
      if (y === '-') return text
      if (dest) {
        const [dn, dk] = uri(y), key = !dk || dk.endsWith('/') ? dk + baseName(sk) : dk
        s3('PutObject', dn, key); bucket(dn); apply(v => putObject(v, dn, key, text, now, opt('storage-class') as StorageClass | undefined))
      } else writeFile(h, isDir(h, pathOf(t, y)) ? pathOf(t, y + '/' + baseName(sk)) : pathOf(t, y), text)
      return `${src ? (dest ? 'copy' : 'download') : 'upload'}: ${x} to ${y}`
    }
    const [n, k] = uri(x)
    if (op === 'presign') { object(n, k); return presign(h.get(), n, k, Number(opt('expires-in') ?? 3600), now, who) }
    if (op === 'website') { need(!k, 'Bucket name only'); s3('PutBucketWebsite', n); bucket(n); apply(v => setWebsite(v, n, { index: req('index-document'), error: opt('error-document') ?? '' })); return '' }
    if (op === 'mb') { need(!k, 'Bucket name only'); s3('CreateBucket', n); apply(v => createBucket(v, n)); return 'make_bucket: ' + n }
    if (op === 'ls') { s3('ListBucket', n); return live(n, k).map(o => String(bytes(o.body)).padStart(10) + ' ' + o.key).join('\n') }
    if (op === 'rm') {
      s3('DeleteObject', n, k); object(n, k)
      need(h.confirm(`Delete simulated object ${x}?`), 'Cancelled')
      apply(v => deleteObject(v, n, k)); return 'delete: ' + x
    }
    need(!k, 'Bucket name only'); s3('DeleteBucket', n); bucket(n)
    need(!bucket(n).objects.length, 'BucketNotEmpty: the bucket must be empty, including old versions.')
    need(h.confirm(`Remove empty simulated bucket ${n}?`), 'Cancelled')
    apply(v => deleteBucket(v, n)); return 'remove_bucket: ' + n
  } else if (svc === 's3api') {
    const n = op === 'list-buckets' ? '' : req('bucket')
    s3(S3_ACTIONS[op] ?? pascal(op), n || undefined, op.endsWith('-object') ? req('key') : undefined)
    if (op === 'list-buckets') out = { Buckets: h.get().buckets.map(b => ({ Name: b.name })) }
    else if (op === 'create-bucket') { apply(v => createBucket(v, n)); out = { Location: '/' + n } }
    else if (op === 'head-bucket') { bucket(n); return '' }
    else if (op === 'list-objects-v2') { const Contents = live(n, opt('prefix')).map(o => ({ Key: o.key, Size: bytes(o.body) })); out = { Contents, KeyCount: Contents.length, Name: n } }
    else if (op === 'get-bucket-versioning') out = bucket(n).versioning ? { Status: 'Enabled' } : {}
    else if (op === 'put-bucket-versioning') { need(['Status=Enabled', 'Status=Suspended'].includes(req('versioning-configuration')), 'Use Status=Enabled or Status=Suspended'); apply(v => setVersioning(v, n, opt('versioning-configuration') === 'Status=Enabled')); return '' }
    else if (op === 'put-object') { const text = opt('body') ? readFile(h, pathOf(t, opt('body')!)) : ''; apply(v => putObject(v, n, req('key'), text, now, opt('storage-class') as StorageClass | undefined)); return '' }
    else if (op === 'restore-object') { object(n, req('key')); apply(v => restoreObject(v, n, req('key'), /Tier=(\w+)/.exec(req('restore-request'))?.[1] ?? 'Standard', Number(/Days=(\d+)/.exec(req('restore-request'))?.[1]))); return '' }
    else if (op.includes('object')) {
      const o = object(n, req('key'))
      if (op === 'get-object') { need(x, 'Provide an output filename'); writeFile(h, pathOf(t, x), readObject(h.get(), n, o.key).body) }
      out = { ContentLength: bytes(o.body), StorageClass: classOf(o), ServerSideEncryption: o.encryption === 'SSE-KMS' ? 'aws:kms' : 'AES256', ReplicationStatus: o.replication, ...(op === 'head-object' && isArchived(o) ? { Restore: `ongoing-request="${!!o.restore && now < o.restore.ready}"` } : {}) }
    } else out = bucketSetting(op, n)
  } else if (svc === 'ec2') out = ec2(op, h, opt, req, apply)
  else if (svc === 'iam') {
    const st = h.get(), user = () => must(st.users, u => u.name === req('user-name'), 'NoSuchEntity · user not found')
    const policyName = () => { const n = req('policy-arn').split('/').pop()!; must(policies(st), p => p.name === n, 'NoSuchEntity · policy not found'); return n }
    const role = (r: { name: string }) => ({ RoleName: r.name, Arn: roleArn(r.name) })
    const keys = () => st.accessKeys.filter(k => k.user === user().name).map(k => ({ UserName: k.user, AccessKeyId: k.id, Status: k.active ? 'Active' : 'Inactive', CreateDate: new Date(k.created).toISOString() }))
    const ownKey = () => must(st.accessKeys, k => k.id === req('access-key-id') && k.user === user().name, 'NoSuchEntity · access key not found').id
    switch (op) {
      case 'list-roles': out = { Roles: st.roles.map(role) }; break
      case 'get-role': out = { Role: role(must(st.roles, r => r.name === req('role-name'), 'NoSuchEntity · role not found')) }; break
      case 'list-users': out = { Users: st.users.map(u => ({ UserName: u.name, Arn: userArn(u.name) })) }; break
      case 'list-groups': out = { Groups: st.userGroups.map(g => ({ GroupName: g.name })) }; break
      case 'list-policies': out = { Policies: policies(st).map(p => ({ PolicyName: p.name, Arn: `arn:aws:iam::${p.managed ? 'aws' : ACCOUNT}:policy/${p.name}` })) }; break
      case 'create-user': apply(v => createUser(v, req('user-name'), false)); out = { User: { UserName: opt('user-name'), Arn: userArn(opt('user-name')!) } }; break
      case 'delete-user': user(); apply(v => deleteUser(v, req('user-name'))); return ''
      case 'attach-user-policy': { const n = policyName(), u = user(); apply(v => updateUser(v, u.name, { policies: [...new Set([...u.policies, n])] })); return '' }
      case 'detach-user-policy': { const n = policyName(), u = user(); apply(v => updateUser(v, u.name, { policies: u.policies.filter(p => p !== n) })); return '' }
      case 'list-attached-user-policies': out = { AttachedPolicies: user().policies.map(PolicyName => ({ PolicyName })) }; break
      case 'list-access-keys': out = { AccessKeyMetadata: keys() }; break
      case 'create-access-key': { let made = { id: '', secret: '' }; apply(v => { const r = createAccessKey(v, user().name); made = r; return r.state }); out = { AccessKey: { UserName: opt('user-name'), AccessKeyId: made.id, Status: 'Active', SecretAccessKey: made.secret } }; break }
      case 'update-access-key': { const id = ownKey(); need(['Active', 'Inactive'].includes(req('status')), 'Use --status Active or Inactive'); apply(v => setKeyActive(v, id, opt('status') === 'Active')); return '' }
      case 'delete-access-key': { const id = ownKey(); apply(v => deleteAccessKey(v, id)); return '' }
    }
  } else if (svc === 'elbv2') {
    const st = h.get()
    if (op === 'describe-load-balancers') out = { LoadBalancers: st.loadBalancers.map(l => ({ LoadBalancerName: l.name, DNSName: l.dns, Scheme: l.scheme, Type: l.type, State: { Code: l.state } })) }
    else if (op === 'describe-target-groups') out = { TargetGroups: st.targetGroups.map(g => ({ TargetGroupName: g.name, TargetGroupArn: g.id, Protocol: g.protocol, Port: g.port })) }
    else { const g = must(st.targetGroups, q => q.id === req('target-group-arn') || q.name === opt('target-group-arn'), 'TargetGroupNotFound'); out = { TargetHealthDescriptions: g.targets.map(q => ({ Target: { Id: q.instanceId, Port: g.port }, TargetHealth: { State: targetHealth(st, g, q).state, Reason: targetHealth(st, g, q).reason } })) } }
  } else if (svc === 'autoscaling') {
    const st = h.get()
    if (op === 'set-desired-capacity') { const a = must(st.asgs, q => q.name === req('auto-scaling-group-name'), 'AutoScalingGroup name not found'); apply(v => updateAsg(v, a.id, { desired: Number(req('desired-capacity')) })); return '' }
    out = { AutoScalingGroups: st.asgs.map(a => ({ AutoScalingGroupName: a.name, MinSize: a.min, MaxSize: a.max, DesiredCapacity: a.desired, Instances: members(st, a).map(i => ({ InstanceId: i.id, LifecycleState: i.state === 'running' ? 'InService' : 'Pending' })) })) }
  } else if (svc === 'efs') out = { FileSystems: h.get().fileSystems.map(f => ({ FileSystemId: f.id, Name: f.name, NumberOfMountTargets: f.targets.length, PerformanceMode: f.performance, Encrypted: f.encrypted })) }
  else if (svc === 'rds') {
    const id = () => req('db-instance-identifier')
    if (op === 'create-db-snapshot') apply(v => createDbSnapshot(v, id(), req('db-snapshot-identifier')))
    if (op === 'stop-db-instance') apply(v => stopDatabase(v, id()))
    if (op === 'start-db-instance') apply(v => startDatabase(v, id()))
    if (op === 'reboot-db-instance') apply(v => rebootDatabase(v, id(), false))
    out = op.includes('snapshot') ? { DBSnapshots: h.get().dbSnapshots.map(q => ({ DBSnapshotIdentifier: q.id, DBInstanceIdentifier: q.databaseId, Status: q.state, Encrypted: q.encrypted })) }
      : { DBInstances: h.get().databases.map(d => ({ DBInstanceIdentifier: d.id, Engine: d.engine, DBInstanceStatus: d.state, MultiAZ: d.multiAz, Endpoint: { Address: d.endpoint } })) }
  } else if (svc === 'route53') {
    const st = h.get()
    if (op === 'list-hosted-zones') out = { HostedZones: st.zones.map(z => ({ Id: '/hostedzone/' + z.id, Name: z.name + '.', Config: { PrivateZone: z.isPrivate } })) }
    else if (op === 'list-health-checks') out = { HealthChecks: st.healthChecks.map(q => ({ Id: q.id, Name: q.name })) }
    else { const id = req('hosted-zone-id').split('/').pop(); must(st.zones, z => z.id === id, 'NoSuchHostedZone'); out = { ResourceRecordSets: st.records.filter(r => r.zoneId === id).map(r => ({ Name: r.name + '.', Type: r.type, TTL: r.alias ? undefined : r.ttl, ResourceRecords: r.values.map(Value => ({ Value })) })) } }
  }
  return format(project(out, opt('query')), mode)
}

function ec2(op: string, h: Host, opt: (k: string) => string | undefined, req: (k: string) => string, apply: (c: (s: State) => State) => void): unknown {
  const s = h.get(), last = <T,>(list: T[]) => list[list.length - 1]
  const tags = (r: { name: string }) => [{ Key: 'Name', Value: r.name }]
  const vpc = (v: Vpc) => ({ VpcId: v.id, CidrBlock: v.cidr, State: 'available', Tags: tags(v) })
  const subnet = (n: Subnet) => ({ SubnetId: n.id, VpcId: n.vpcId, AvailabilityZone: n.az, CidrBlock: n.cidr, MapPublicIpOnLaunch: !!n.autoPublic, Tags: tags(n) })
  const instance = (i: Instance) => ({ InstanceId: i.id, InstanceType: i.type, State: { Name: i.state }, PrivateIpAddress: i.privateIp, PublicIpAddress: i.publicIp, SubnetId: i.subnetId, VpcId: h.get().subnets.find(n => n.id === i.subnetId)?.vpcId, Tags: tags(i) })
  const group = (g: SecurityGroup) => ({ GroupId: g.id, GroupName: g.name, VpcId: g.vpcId, IpPermissions: g.rules.map(r => ({ IpProtocol: 'tcp', FromPort: r.port, ToPort: r.port, ...(r.source.startsWith('sg-') ? { UserIdGroupPairs: [{ GroupId: r.source }] } : { IpRanges: [{ CidrIp: r.source }] }) })) })
  const pick = <T extends { id: string }>(list: T[], flag: string): T[] => (opt(flag) ? [must(list, r => r.id === opt(flag), 'Resource not found: ' + opt(flag))] : list)
  const label = opt('tag-specifications')?.match(/Key=Name,Value=([\w.-]+)/)?.[1] ?? 'shell-' + (s.vpcs.length + s.subnets.length + s.instances.length + 1)
  const volume = (v: State['volumes'][number]) => ({ VolumeId: v.id, Size: v.size, VolumeType: v.type, AvailabilityZone: v.az, State: v.state, Encrypted: v.encrypted })
  const igw = (g: net.InternetGateway) => ({ InternetGatewayId: g.id, Attachments: g.vpcId ? [{ State: 'available', VpcId: g.vpcId }] : [], Tags: tags(g) })
  const table = (r: net.RouteTable) => ({ RouteTableId: r.id, VpcId: r.vpcId, Associations: [...(r.main ? [{ Main: true }] : []), ...r.subnetIds.map(SubnetId => ({ Main: false, SubnetId }))], Routes: [{ DestinationCidrBlock: h.get().vpcs.find(v => v.id === r.vpcId)?.cidr, GatewayId: 'local', State: 'active' }, ...r.routes.map(q => ({ DestinationCidrBlock: q.dest, [q.target.startsWith('nat-') ? 'NatGatewayId' : q.target.startsWith('pcx-') ? 'VpcPeeringConnectionId' : 'GatewayId']: q.target, State: net.routeWorks(h.get(), r, q) ? 'active' : 'blackhole' }))], Tags: tags(r) })
  const nat = (n: net.NatGateway) => ({ NatGatewayId: n.id, SubnetId: n.subnetId, State: n.state, NatGatewayAddresses: [{ AllocationId: n.eipId, PublicIp: h.get().eips.find(e => e.id === n.eipId)?.address }], Tags: tags(n) })
  const known = (list: { id: string }[], flag: string) => must(list, r => r.id === req(flag), 'Resource not found: ' + req(flag)).id
  switch (op) {
    case 'describe-internet-gateways': return { InternetGateways: s.igws.map(igw) }
    case 'describe-route-tables': return { RouteTables: s.routeTables.map(table) }
    case 'describe-addresses': return { Addresses: s.eips.map(e => ({ PublicIp: e.address, AllocationId: e.id, ...(e.usedBy.startsWith('i-') ? { InstanceId: e.usedBy } : e.usedBy ? { NatGatewayId: e.usedBy } : {}) })) }
    case 'describe-nat-gateways': return { NatGateways: s.nats.map(nat) }
    case 'describe-network-acls': return { NetworkAcls: s.acls.map(a => ({ NetworkAclId: a.id, VpcId: a.vpcId, IsDefault: a.isDefault, Associations: a.subnetIds.map(SubnetId => ({ SubnetId })), Entries: a.rules.map(r => ({ RuleNumber: r.number, Egress: !r.inbound, PortRange: { From: r.from, To: r.to }, CidrBlock: r.cidr, RuleAction: r.allow ? 'allow' : 'deny' })) })) }
    case 'describe-vpc-peering-connections': return { VpcPeeringConnections: s.peerings.map(p => ({ VpcPeeringConnectionId: p.id, RequesterVpcInfo: { VpcId: p.from }, AccepterVpcInfo: { VpcId: p.to }, Status: { Code: p.state } })) }
    case 'describe-vpc-endpoints': return { VpcEndpoints: s.endpoints.map(e => ({ VpcEndpointId: e.id, VpcEndpointType: e.kind === 'gateway' ? 'Gateway' : 'Interface', VpcId: e.vpcId, ServiceName: `com.amazonaws.${REGION}.${e.service}`, RouteTableIds: e.tableIds, SubnetIds: e.subnetIds })) }
    case 'create-internet-gateway': apply(v => net.createInternetGateway(v, label)); return { InternetGateway: igw(last(h.get().igws)) }
    case 'attach-internet-gateway': apply(v => net.attachInternetGateway(v, req('internet-gateway-id'), req('vpc-id'))); return ''
    case 'detach-internet-gateway': known(s.igws.filter(g => g.vpcId === req('vpc-id')), 'internet-gateway-id'); apply(v => net.detachInternetGateway(v, req('internet-gateway-id'))); return ''
    case 'delete-internet-gateway': known(s.igws, 'internet-gateway-id'); apply(v => net.deleteInternetGateway(v, req('internet-gateway-id'))); return ''
    case 'create-route-table': apply(v => net.createRouteTable(v, req('vpc-id'), label)); return { RouteTable: table(last(h.get().routeTables)) }
    case 'create-route': apply(v => net.addRoute(v, req('route-table-id'), req('destination-cidr-block'), opt('nat-gateway-id') ?? opt('vpc-peering-connection-id') ?? req('gateway-id'))); return { Return: true }
    case 'delete-route': known(s.routeTables, 'route-table-id'); need(s.routeTables.some(r => r.id === opt('route-table-id') && r.routes.some(q => q.dest === req('destination-cidr-block'))), 'InvalidRoute.NotFound'); apply(v => net.removeRoute(v, req('route-table-id'), req('destination-cidr-block'))); return ''
    case 'associate-route-table': apply(v => net.associateTable(v, req('route-table-id'), req('subnet-id'))); return { AssociationState: { State: 'associated' } }
    case 'delete-route-table': apply(v => net.deleteRouteTable(v, req('route-table-id'))); return ''
    case 'modify-subnet-attribute': known(s.subnets, 'subnet-id'); need(!!opt('map-public-ip-on-launch') !== !!opt('no-map-public-ip-on-launch'), 'Use --map-public-ip-on-launch or --no-map-public-ip-on-launch'); apply(v => net.setAutoPublic(v, req('subnet-id'), !!opt('map-public-ip-on-launch'))); return ''
    case 'allocate-address': apply(v => net.allocateAddress(v)); return { PublicIp: last(h.get().eips).address, AllocationId: last(h.get().eips).id, Domain: 'vpc' }
    case 'associate-address': apply(v => net.associateAddress(v, req('allocation-id'), req('instance-id'))); return { Return: true }
    case 'disassociate-address': apply(v => net.disassociateAddress(v, req('allocation-id'))); return ''
    case 'release-address': known(s.eips, 'allocation-id'); apply(v => net.releaseAddress(v, req('allocation-id'))); return ''
    case 'create-nat-gateway': apply(v => net.createNat(v, label, req('subnet-id'), req('allocation-id'))); return { NatGateway: nat(last(h.get().nats)) }
    case 'delete-nat-gateway': known(s.nats, 'nat-gateway-id'); apply(v => net.deleteNat(v, req('nat-gateway-id'))); return { NatGatewayId: opt('nat-gateway-id') }
    case 'delete-subnet': apply(v => net.deleteSubnet(v, req('subnet-id'))); return ''
    case 'delete-vpc': apply(v => net.deleteVpc(v, req('vpc-id'))); return ''
    case 'describe-regions': return { Regions: [{ RegionName: REGION }] }
    case 'describe-vpcs': return { Vpcs: pick(s.vpcs, 'vpc-ids').map(vpc) }
    case 'describe-subnets': return { Subnets: pick(s.subnets, 'subnet-ids').map(subnet) }
    case 'describe-instances': return { Reservations: pick(s.instances, 'instance-ids').map(i => ({ Instances: [instance(i)] })) }
    case 'describe-security-groups': return { SecurityGroups: pick(s.groups, 'group-ids').map(group) }
    case 'describe-key-pairs': return { KeyPairs: s.keyPairs.map(k => ({ KeyName: k.name, KeyPairId: k.id })) }
    case 'describe-volumes': return { Volumes: s.volumes.map(volume) }
    case 'describe-snapshots': return { Snapshots: s.snapshots.filter(q => !q.deleted).map(q => ({ SnapshotId: q.id, VolumeId: q.volumeId, VolumeSize: q.size, State: q.state, StorageTier: q.tier, Encrypted: q.encrypted })) }
    case 'describe-images': return { Images: [{ ImageId: 'ami-lab-linux', Name: AMIS[0], State: 'available' }, ...s.images.map(m => ({ ImageId: m.id, Name: m.name, State: m.state }))] }
    case 'create-vpc': apply(v => createVpc(v, label, req('cidr-block'))); return { Vpc: vpc(last(h.get().vpcs)) }
    case 'create-subnet': {
      const az = opt('availability-zone') ?? AZS[0]
      need(AZS.includes(az), 'Unknown availability zone')
      apply(v => createSubnet(v, req('vpc-id'), label, req('cidr-block'), az)); return { Subnet: subnet(last(h.get().subnets)) }
    }
    case 'create-key-pair': apply(v => createKeyPair(v, req('key-name'))); return { KeyName: opt('key-name'), KeyPairId: last(h.get().keyPairs).id, KeyMaterial: 'SIMULATED KEY ONLY' }
    case 'create-security-group': req('description'); apply(v => createSecurityGroup(v, req('vpc-id'), req('group-name'))); return { GroupId: last(h.get().groups).id }
    case 'authorize-security-group-ingress':
      need(req('protocol') === 'tcp', 'Use --protocol tcp')
      apply(v => addRule(v, req('group-id'), Number(req('port')), opt('source-group') ?? req('cidr'))); return { Return: true }
    case 'start-instances': case 'stop-instances': case 'reboot-instances': case 'terminate-instances': {
      const verb = op.split('-')[0] as 'start' | 'stop' | 'reboot' | 'terminate', id = req('instance-ids'), old = must(s.instances, i => i.id === id, 'Resource not found: ' + id)
      apply(v => power(v, id, verb))
      return verb === 'reboot' ? {} : { [{ start: 'StartingInstances', stop: 'StoppingInstances', terminate: 'TerminatingInstances' }[verb]]: [{ InstanceId: id, PreviousState: { Name: old.state }, CurrentState: { Name: h.get().instances.find(i => i.id === id)!.state } }] }
    }
    case 'run-instances': {
      const type = opt('instance-type') ?? TYPES[0], image = req('image-id')
      need(TYPES.includes(type), 'InvalidParameterValue · use ' + TYPES.join(', '))
      need(image === 'ami-lab-linux' || s.images.some(m => m.id === image), 'Use --image-id ami-lab-linux or one of your own AMI IDs')
      need(!opt('key-name') || s.keyPairs.some(k => k.name === opt('key-name')), 'Unknown key. Use aws ec2 create-key-pair --key-name demo')
      const count = Number(opt('count') ?? 1)
      apply(v => launchInstances(v, { name: label, type, ami: image === 'ami-lab-linux' ? AMIS[0] : image, subnetId: req('subnet-id'), allowSsh: false, allowHttp: false, count, groupId: req('security-group-ids'), key: opt('key-name'), autoPublic: opt('associate-public-ip-address') ? true : opt('no-associate-public-ip-address') ? false : undefined }))
      return { Instances: h.get().instances.slice(-count).map(instance) }
    }
    case 'create-volume': {
      const type = (opt('volume-type') ?? 'gp3') as VolumeType, size = Number(opt('size') ?? s.snapshots.find(q => q.id === opt('snapshot-id'))?.size ?? req('size'))
      apply(v => createVolume(v, { name: '', type, size, iops: Number(opt('iops') ?? 3000), az: req('availability-zone'), encrypted: false, multiAttach: false, snapshotId: opt('snapshot-id') })); return volume(last(h.get().volumes))
    }
    case 'attach-volume': apply(v => attachVolume(v, req('volume-id'), req('instance-id'))); return { State: 'attached', VolumeId: opt('volume-id'), InstanceId: opt('instance-id') }
    case 'detach-volume': apply(v => detachVolume(v, req('volume-id'), req('instance-id'))); return { State: 'detached', VolumeId: opt('volume-id') }
    case 'delete-volume': must(s.volumes, v => v.id === req('volume-id'), 'InvalidVolume.NotFound'); apply(v => deleteVolume(v, req('volume-id'))); return {}
    case 'create-snapshot': apply(v => createSnapshot(v, req('volume-id'), opt('description') ?? '')); return { SnapshotId: last(h.get().snapshots).id, State: 'pending' }
    case 'delete-snapshot': must(s.snapshots, q => q.id === req('snapshot-id'), 'InvalidSnapshot.NotFound'); apply(v => deleteSnapshot(v, req('snapshot-id'))); return {}
  }
}

type Token = { word: string; op?: undefined } | { op: string }
function tokenize(t: Term, h: Host, line: string, depth: number): Token[] {
  const list: Token[] = []
  let word = '', quote = '', active = false
  const flush = () => { if (active) list.push({ word }); word = ''; active = false }
  for (let i = 0; i < line.length; i++) {
    let c = line[i]
    if (quote && c === quote) { quote = ''; continue }
    if (!quote && (c === '"' || c === "'")) { quote = c; active = true; continue }
    if (!quote && /\s/.test(c)) { flush(); continue }
    if (!quote && line.startsWith('&&', i)) { flush(); list.push({ op: ';' }); i++; continue }
    if (!quote && '|>;'.includes(c)) {
      flush()
      if (c === '>' && line[i + 1] === '>') { c = '>>'; i++ }
      list.push({ op: c }); continue
    }
    if (quote !== "'" && c === '\\' && i < line.length - 1) c = line[++i]
    else if (quote !== "'" && c === '$') {
      if (line[i + 1] === '(') {
        const end = line.indexOf(')', i + 2)
        need(end >= 0 && depth < 2, 'Invalid command substitution')
        c = execute(t, h, line.slice(i + 2, end), depth + 1).trim(); i = end
      } else {
        const m = line.slice(i + 1).match(/^\{(\w+)\}|^(\w+|\?)/)
        if (m) { const k = m[1] ?? m[2]; c = k === '?' ? String(t.code) : Object.hasOwn(t.env, k) ? t.env[k] : ''; i += m[0].length }
      }
    }
    word += c; active = true
  }
  need(!quote, 'Unclosed quote'); flush()
  return list
}

function command(t: Term, h: Host, args: string[], input: string): string {
  const [op, ...a] = args, [x, y] = a, lines = (v: string) => v.replace(/\n$/, '').split('\n'), path = (v: string) => pathOf(t, v), shell = () => h.get().shell
  if (!op) return ''
  const own = t.extra?.(op, a, input), target = (v: string) => { const k = path(v); t.guard?.(k); return k }
  if (own !== undefined) return own
  if (op === 'export' || op.includes('=')) {
    for (const pair of op === 'export' ? a : args) {
      const i = pair.indexOf('='), k = pair.slice(0, i)
      need(i > 0 && /^[A-Za-z_]\w*$/.test(k) && k !== '__proto__', 'Use NAME=value')
      t.env[k] = pair.slice(i + 1)
    }
    return ''
  }
  switch (op) {
    case 'aws': return aws(t, h, a)
    case 'help': return HELP
    case 'clear': t.lines = []; return ''
    case 'history': return shell().history.map((v, j) => `  ${j + 1}  ${v}`).join('\n')
    case 'echo': return x === '-n' ? a.slice(1).join(' ') : a.join(' ') + '\n'
    case 'date': return new Date().toString()
    case 'whoami': return t.env.USER ?? ''
    case 'pwd': return t.cwd
    case 'env': return Object.entries(t.env).map(([k, v]) => k + '=' + v).join('\n')
    case 'unset': delete t.env[x]; return ''
    case 'cd': { const k = path(x || (t.home ?? SHELL_HOME)); need(isDir(h, k), 'No such directory'); t.cwd = k; return '' }
    case 'mkdir': {
      const deep = x === '-p'
      let k = target((deep ? y : x) || '')
      need(k !== SHELL_HOME, 'Supply a directory name')
      need(deep || (isDir(h, parentOf(k)) && !isDir(h, k)), 'Path exists or missing parent')
      const dirs: string[] = []
      for (; !isDir(h, k); k = parentOf(k)) { need(!Object.hasOwn(shell().files, k), 'File exists'); dirs.unshift(k) }
      setShell(h, { dirs: [...shell().dirs, ...dirs] }); return ''
    }
    case 'ls': {
      const k = path(a.find(v => !v.startsWith('-')) || '.')
      if (!isDir(h, k)) { readFile(h, k); return baseName(k) }
      return [...shell().dirs, ...Object.keys(shell().files)].filter(v => parentOf(v) === k && v !== k).sort().map(v => baseName(v) + (isDir(h, v) ? '/' : '')).join('\n')
    }
    case 'cat': return a.length ? a.map(v => readFile(h, path(v))).join('') : input
    case 'touch': need(x, 'Specify a filename'); for (const n of a) writeFile(h, target(n), '', true); return ''
    case 'rm': { need(a.length === 1 && !x.startsWith('-'), 'Use rm filename for one local file'); const k = target(x); readFile(h, k); removeFile(h, k); return '' }
    case 'cp': case 'mv': {
      need(x && y, 'Supply source and destination')
      const k = path(x), dest = target(isDir(h, path(y)) ? y + '/' + baseName(k) : y)
      need(dest !== k, 'Same file'); writeFile(h, dest, readFile(h, k))
      if (op === 'mv') { t.guard?.(k); removeFile(h, k) }
      return ''
    }
    case 'grep': {
      const any = x === '-i', p = any ? y : x, file = a[any ? 2 : 1]
      need(p, 'Supply a search term')
      return lines(file ? readFile(h, path(file)) : input).filter(l => (any ? l.toLowerCase().includes(p.toLowerCase()) : l.includes(p))).join('\n')
    }
    case 'wc': { const v = y ? readFile(h, path(y)) : input; return String(x === '-l' ? (v ? lines(v).length : 0) : v.split(/\s+/).filter(Boolean).length) }
    case 'head': case 'tail': {
      const f = x === '-n' ? a[2] : x, n = x === '-n' ? Number(y) : 10, l = lines(f ? readFile(h, path(f)) : input)
      return (op === 'head' ? l.slice(0, n) : n ? l.slice(-n) : []).join('\n')
    }
  }
  return fail(`bash: ${op}: command not available in Cloudstep. Type help.`)
}

export function execute(t: Term, h: Host, line: string, depth = 0): string {
  const tokens = tokenize(t, h, line, depth), result: string[] = []
  let args: string[] = [], input = ''
  for (let i = 0; i <= tokens.length; i++) {
    const token = tokens[i]
    if (token && token.op === undefined) { args.push(token.word); continue }
    const value = command(t, h, args, input)
    args = []; input = ''
    if (token?.op === '|') { input = value; continue }
    if (token?.op?.startsWith('>')) {
      const next = tokens[++i], dest = next && next.op === undefined ? next.word : fail('Missing redirect destination')
      t.guard?.(pathOf(t, dest)); writeFile(h, pathOf(t, dest), value + (value && !value.endsWith('\n') ? '\n' : ''), token.op === '>>'); continue
    }
    if (value) result.push(value)
  }
  return result.join('\n')
}

export const say = (t: Term, text: string, kind: Term['lines'][number][1] = '') => { if (text) t.lines = [...t.lines, [text.slice(0, 50000), kind] as Term['lines'][number]].slice(-150) }
/** Runs one line as if the user pressed Enter. Lines that hold a secret are kept out of the history. */
export function submit(t: Term, h: Host, line: string) {
  const real = /(AKIA|ASIA)[A-Z0-9]{12,}/.test(line) || (/aws_(secret_access_key|session_token)/i.test(line) && !/^aws configure set aws_secret_access_key( simulated-\w+)?$/.test(line))
  if (real) return say(t, 'Use the simulated keys from the IAM console only. Never type real AWS credentials here.', 'bad')
  const secret = line.includes('aws_secret_access_key')
  say(t, prompt(t) + ' ' + (secret ? 'aws configure set aws_secret_access_key ********' : line), 'prompt')
  if (!secret) setShell(h, { history: [...h.get().shell.history, line].slice(-150) })
  try {
    say(t, execute(t, h, line)); t.code = 0
    if (Object.values(LABS).flat().includes(line) && !h.get().shell.done.includes(line)) setShell(h, { done: [...h.get().shell.done, line] })
  } catch (e) { t.code = 1; say(t, (e as Error).message, 'bad') }
}
/** Tab completion: the completed line, or the choices when there is more than one. */
export function complete(t: Term, h: Host, line: string): { line: string; choices: string[] } {
  const parts = line.split(/\s+/), last = parts.pop() ?? '', { dirs, files } = h.get().shell
  const choices = !parts.length ? BUILTINS : parts[0] === 'aws' && parts.length === 1 ? [...new Set([...Object.keys(SERVICES), ...cliServices()])] : parts[0] === 'aws' && parts.length === 2 && (Object.hasOwn(SERVICES, parts[1]) || cliServices().includes(parts[1])) ? operations(parts[1])
    : last.startsWith('s3:') ? h.get().buckets.map(b => `s3://${b.name}/`) : [...dirs, ...Object.keys(files)].filter(k => parentOf(k) === t.cwd).map(baseName)
  const hits = choices.filter(c => c.startsWith(last))
  return hits.length === 1 ? { line: line.slice(0, line.length - last.length) + hits[0] + (hits[0].endsWith('/') ? '' : ' '), choices: [] } : { line, choices: hits }
}
