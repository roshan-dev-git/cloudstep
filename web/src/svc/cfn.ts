import { parseDocument } from 'yaml'
import { AMIS, AZS, TYPES as SIZES, addRule, createSecurityGroup, createSubnet, createVpc, deleteSecurityGroup, must, need, type State } from '../model'
import * as lb from '../sim/balancing'
import { launchInstances, power } from '../sim/compute'
import { createRecord, createZone, deleteRecord, deleteZone } from '../sim/dns'
import { createGroup, createPolicyJson, createRole, createUser, decide, deleteGroup, deletePolicy, deleteRole, deleteUser, evaluateRole, roleArn } from '../sim/iam'
import * as net from '../sim/network'
import { createDatabase, deleteDatabase } from '../sim/rds'
import { createBucket, deleteBucket, setBucketPolicy, setVersioning, setWebsite } from '../sim/s3'
import { createFileSystem, createVolume, deleteFileSystem, deleteVolume } from '../sim/storage'
import { API, make as makeItem } from './api'
import { arn, clip, kindOf, type Ctx, type Row, type V } from './kit'

export interface Made { logical: string; type: string; name: string; id: string; body: string; attrs?: Record<string, any>; keep?: boolean }
type P = Record<string, any>
/** make returns the physical ID (what !Ref gives), a readable name and the !GetAtt values. */
interface Type { make: (c: Ctx, p: P, name: string) => { id: string; name?: string; attrs?: P }; gone?: (s: State, m: Made) => boolean; drop: (c: Ctx, m: Made) => void }

const str = (x: any, or = '') => (x === undefined || x === null ? or : String(x)), yes = (x: any) => x === true || x === 'true'
/** Changes the main state, then returns the newest object of a list. */
function added<T extends { id: string }>(c: Ctx, change: (s: State, now: number) => State, list: (s: State) => T[]): T { const old = new Set(list(c.s).map(x => x.id)); c.core(change); return list(c.s).filter(x => !old.has(x.id)).pop()! }
const nameTag = (p: P, or: string) => p.Tags?.find?.((t: any) => t.Key === 'Name')?.Value ?? or
/** A resource of the generic service pages. */
const item = (kind: string, nameKey: string, form: (p: P, c: Ctx) => P, ref: 'name' | 'arn' | 'url' = 'name', service = ''): Type => ({
  make: (c, p, name) => {
    const v = Object.fromEntries(Object.entries(form(p, c)).filter(([, x]) => x !== undefined).map(([k, x]) => [k, String(x)])) as V
    const i = makeItem(c, kind, p[nameKey] ?? name, v), a = service ? arn(service, i.name) : i.id
    return { id: i.id, name: i.name, attrs: { Arn: a, Ref: ref === 'arn' ? a : ref === 'url' ? `https://sqs.ap-south-1.amazonaws.com/123456789012/${i.name}` : i.name } }
  },
  gone: (s, m) => !s.items.some(i => i.id === m.id),
  drop: (c, m) => { const i = c.find(m.id); if (i) { kindOf(i.kind)!.remove?.(c, i); c.drop(i.id) } },
})
const listed = (list: (s: State) => { id: string }[], drop: (s: State, id: string, now: number) => State) => ({ gone: (s: State, m: Made) => !list(s).some(x => x.id === m.id), drop: (c: Ctx, m: Made) => { if (list(c.s).some(x => x.id === m.id)) c.core((s, now) => drop(s, m.id, now)) } })
const byRef = (c: Ctx, kind: string, ref: any) => (ref ? c.list(kind).find(i => i.id === ref || i.name === ref || String(ref).endsWith(':' + i.name) || String(ref).endsWith('/' + i.name))?.id ?? '' : '')
const roleName = (x: any) => str(x).split('/').pop()!
const principal = (doc: any) => { const p = doc?.Statement?.[0]?.Principal?.Service; return str([p].flat()[0], 'ec2.amazonaws.com') }
const policyText = (doc: any) => (typeof doc === 'string' ? doc : JSON.stringify(doc))
const image = (x: any) => AMIS.find(a => a === x) ?? (/ubuntu/i.test(str(x)) ? AMIS[1] : /windows/i.test(str(x)) ? AMIS[2] : AMIS[0])
const size = (x: any) => { const t = str(x, 't3.micro'); need((SIZES as readonly any[]).some(y => (y.name ?? y) === t) || Object.hasOwn(SIZES, t), `Invalid value for InstanceType: ${t}.`); return t }

export const TYPES: Record<string, Type> = {
  'AWS::EC2::VPC': { make: (c, p, name) => { const v = added(c, (s, now) => createVpc(s, nameTag(p, name), str(p.CidrBlock, '10.0.0.0/16'), now), s => s.vpcs); return { id: v.id, name: v.name, attrs: { VpcId: v.id, CidrBlock: v.cidr, DefaultSecurityGroup: c.s.groups.find(g => g.vpcId === v.id)?.id } } }, ...listed(s => s.vpcs, net.deleteVpc) },
  'AWS::EC2::Subnet': { make: (c, p, name) => { const v = added(c, (s, now) => createSubnet(s, p.VpcId, nameTag(p, name), p.CidrBlock, p.AvailabilityZone ?? AZS[0], now), s => s.subnets); if (yes(p.MapPublicIpOnLaunch)) c.core((s, now) => net.setAutoPublic(s, v.id, true, now)); return { id: v.id, name: v.name, attrs: { AvailabilityZone: v.az, VpcId: v.vpcId } } }, ...listed(s => s.subnets, net.deleteSubnet) },
  'AWS::EC2::InternetGateway': { make: (c, p, name) => { const v = added(c, (s, now) => net.createInternetGateway(s, nameTag(p, name), now), s => s.igws); return { id: v.id, name: v.name } }, ...listed(s => s.igws, net.deleteInternetGateway) },
  'AWS::EC2::VPCGatewayAttachment': { make: (c, p) => { c.core((s, now) => net.attachInternetGateway(s, p.InternetGatewayId, p.VpcId, now)); return { id: p.InternetGatewayId, name: 'attachment' } }, drop: (c, m) => { if (c.s.igws.find(g => g.id === m.id)?.vpcId) c.core((s, now) => net.detachInternetGateway(s, m.id, now)) } },
  'AWS::EC2::RouteTable': { make: (c, p, name) => { const v = added(c, (s, now) => net.createRouteTable(s, p.VpcId, nameTag(p, name), now), s => s.routeTables); return { id: v.id, name: v.name } }, ...listed(s => s.routeTables, net.deleteRouteTable) },
  'AWS::EC2::Route': { make: (c, p) => { c.core((s, now) => net.addRoute(s, p.RouteTableId, p.DestinationCidrBlock ?? '0.0.0.0/0', p.GatewayId ?? p.NatGatewayId ?? p.TransitGatewayId ?? p.InstanceId ?? p.VpcPeeringConnectionId, now)); return { id: `${p.RouteTableId}|${p.DestinationCidrBlock ?? '0.0.0.0/0'}`, name: p.DestinationCidrBlock ?? '0.0.0.0/0' } }, drop: (c, m) => { const [id, dest] = m.id.split('|'); if (c.s.routeTables.some(t => t.id === id)) c.core((s, now) => net.removeRoute(s, id, dest, now)) } },
  'AWS::EC2::SubnetRouteTableAssociation': { make: (c, p) => { c.core((s, now) => net.associateTable(s, p.RouteTableId, p.SubnetId, now)); return { id: p.SubnetId, name: 'association' } }, drop: (c, m) => { const main = c.s.routeTables.find(t => t.vpcId === c.s.subnets.find(n => n.id === m.id)?.vpcId); if (main) c.core((s, now) => net.associateTable(s, main.id, m.id, now)) } },
  'AWS::EC2::EIP': { make: c => { const v = added(c, (s, now) => net.allocateAddress(s, now), s => s.eips); return { id: v.id, name: v.address, attrs: { AllocationId: v.id, Ref: v.address } } }, ...listed(s => s.eips, net.releaseAddress) },
  'AWS::EC2::NatGateway': { make: (c, p, name) => { const v = added(c, (s, now) => net.createNat(s, nameTag(p, name), p.SubnetId, p.AllocationId, now), s => s.nats); return { id: v.id, name: v.name } }, ...listed(s => s.nats, net.deleteNat) },
  'AWS::EC2::VPCEndpoint': { make: (c, p) => { const service = str(p.ServiceName).split('.').pop()!, v = added(c, (s, now) => net.createEndpoint(s, { vpcId: p.VpcId, service: service as any, tableIds: p.RouteTableIds ?? [], subnetIds: p.SubnetIds ?? [], groupId: p.SecurityGroupIds?.[0] ?? '' }, now), s => s.endpoints); return { id: v.id, name: service } }, ...listed(s => s.endpoints, net.deleteEndpoint) },
  'AWS::EC2::SecurityGroup': {
    make: (c, p, name) => {
      const vpc = p.VpcId ?? c.s.vpcs.find(v => /default/i.test(v.name))?.id ?? c.s.vpcs[0]?.id; need(vpc, 'VPCIdNotSpecified: no default VPC. Create a VPC first or set VpcId.')
      const v = added(c, (s, now) => createSecurityGroup(s, vpc!, p.GroupName ?? name, now), s => s.groups)
      for (const r of p.SecurityGroupIngress ?? []) c.core((s, now) => addRule(s, v.id, String(r.IpProtocol) === '-1' ? 0 : Number(r.FromPort), r.SourceSecurityGroupId ?? r.CidrIp ?? '0.0.0.0/0', now))
      return { id: v.id, name: v.name, attrs: { GroupId: v.id, VpcId: vpc } }
    }, ...listed(s => s.groups, deleteSecurityGroup),
  },
  'AWS::EC2::Instance': {
    make: (c, p, name) => {
      const group = p.SecurityGroupIds?.[0] ?? c.s.groups.find(g => g.name === p.SecurityGroups?.[0])?.id
      const v = added(c, (s, now) => launchInstances(s, { name: nameTag(p, name), type: size(p.InstanceType), ami: image(p.ImageId), subnetId: p.SubnetId ?? c.s.subnets.find(n => n.vpcId === c.s.groups.find(g => g.id === group)?.vpcId)?.id ?? '', allowSsh: false, allowHttp: false, count: 1, groupId: group, key: p.KeyName, role: p.IamInstanceProfile ? roleName(p.IamInstanceProfile) : undefined, userData: p.UserData, web: /httpd|nginx|apache/i.test(str(p.UserData)), protect: yes(p.DisableApiTermination) }, now), s => s.instances)
      return { id: v.id, name: v.name, attrs: { PublicIp: v.publicIp, PrivateIp: v.privateIp, AvailabilityZone: c.s.subnets.find(n => n.id === v.subnetId)?.az, PublicDnsName: `ec2-${str(v.publicIp).replaceAll('.', '-')}.ap-south-1.compute.amazonaws.com` } }
    },
    gone: (s, m) => !s.instances.some(i => i.id === m.id && i.state !== 'terminated' && i.state !== 'shutting-down'),
    drop: (c, m) => { if (c.s.instances.some(i => i.id === m.id && i.state !== 'terminated' && i.state !== 'shutting-down')) c.core((s, now) => power(s, m.id, 'terminate', now)) },
  },
  'AWS::EC2::Volume': { make: (c, p, name) => { const v = added(c, (s, now) => createVolume(s, { name: nameTag(p, name), size: Number(p.Size ?? 8), type: p.VolumeType ?? 'gp3', az: p.AvailabilityZone ?? AZS[0], encrypted: yes(p.Encrypted), iops: Number(p.Iops ?? 3000) } as any, now), s => s.volumes); return { id: v.id, name } }, ...listed(s => s.volumes, deleteVolume) },
  'AWS::EC2::LaunchTemplate': { make: (c, p, name) => { const d = p.LaunchTemplateData ?? {}, v = added(c, (s, now) => lb.createTemplate(s, { name: p.LaunchTemplateName ?? name, ami: image(d.ImageId), type: size(d.InstanceType), groupId: d.SecurityGroupIds?.[0] ?? '', web: true, userData: d.UserData, key: d.KeyName }, now), s => s.templates); return { id: v.id, name: v.name, attrs: { LatestVersionNumber: '1', DefaultVersionNumber: '1' } } }, ...listed(s => s.templates, lb.deleteTemplate) },
  'AWS::ElasticLoadBalancingV2::TargetGroup': { make: (c, p, name) => { const protocol = /^HTTPS?$/.test(str(p.Protocol, 'HTTP')) ? 'HTTP' : p.Protocol === 'UDP' ? 'UDP' : 'TCP', v = added(c, (s, now) => lb.createTargetGroup(s, { name: p.Name ?? name, vpcId: p.VpcId, protocol, port: Number(p.Port ?? 80), path: p.HealthCheckPath ?? '/' }, now), s => s.targetGroups); for (const t of p.Targets ?? []) c.core((s, now) => lb.registerTarget(s, v.id, t.Id, now)); return { id: v.id, name: v.name } }, ...listed(s => s.targetGroups, lb.deleteTargetGroup) },
  'AWS::ElasticLoadBalancingV2::LoadBalancer': { make: (c, p, name) => { const v = added(c, (s, now) => { const type = str(p.Type, 'application') as 'application', x = { name: p.Name ?? name, type, scheme: p.Scheme ?? 'internet-facing', subnetIds: p.Subnets ?? [], groupId: p.SecurityGroups?.[0] ?? '' }, vpc = s.subnets.find(n => n.id === x.subnetIds[0])?.vpcId, group = s.targetGroups.find(g => g.vpcId === vpc && (g.protocol === 'HTTP') === (type === 'application')); need(group, 'Create a target group in this VPC before the load balancer. Use DependsOn.'); return lb.createLoadBalancer(s, { ...x, targetGroupId: group!.id }, now) }, s => s.loadBalancers); return { id: v.id, name: v.name, attrs: { DNSName: v.dns, LoadBalancerName: v.name } } }, ...listed(s => s.loadBalancers, lb.deleteLoadBalancer) },
  'AWS::ElasticLoadBalancingV2::Listener': { make: (c, p) => { const port = Number(p.Port ?? 80), a = p.DefaultActions?.[0] ?? {}, id = p.LoadBalancerArn; if (c.s.loadBalancers.find(l => l.id === id)?.listeners.some(l => l.port === port)) c.core((s, now) => lb.removeListener(s, id, port, now)); c.core((s, now) => lb.addListener(s, id, { port, protocol: p.Protocol ?? 'HTTP', certificate: p.Certificates?.[0]?.CertificateArn, action: a.Type === 'redirect' ? 'redirect' : a.TargetGroupArn } as any, now)); return { id: `${id}|${port}`, name: 'port ' + port } }, drop: (c, m) => { const [id, port] = m.id.split('|'); if (c.s.loadBalancers.find(l => l.id === id)?.listeners.some(l => l.port === Number(port))) c.core((s, now) => lb.removeListener(s, id, Number(port), now)) } },
  'AWS::AutoScaling::AutoScalingGroup': { make: (c, p, name) => { const min = Number(p.MinSize), v = added(c, (s, now) => lb.createAsg(s, { name: p.AutoScalingGroupName ?? name, templateId: p.LaunchTemplate?.LaunchTemplateId, subnetIds: p.VPCZoneIdentifier ?? [], targetGroupId: p.TargetGroupARNs?.[0] ?? '', min, max: Number(p.MaxSize), desired: Number(p.DesiredCapacity ?? min), health: p.HealthCheckType ?? 'EC2', target: 0 }, now), s => s.asgs); return { id: v.id, name: v.name, attrs: { Ref: v.name } } }, gone: (s, m) => !s.asgs.some(a => a.id === m.id && !a.deleting), drop: (c, m) => { if (c.s.asgs.some(a => a.id === m.id)) c.core((s, now) => lb.deleteAsg(s, m.id, now)) } },
  'AWS::S3::Bucket': {
    make: (c, p, name) => { const b = p.BucketName ?? name; c.core((s, now) => createBucket(s, b, now)); if (p.VersioningConfiguration?.Status === 'Enabled') c.core((s, now) => setVersioning(s, b, 'Enabled' as any, now)); if (p.WebsiteConfiguration) c.core((s, now) => setWebsite(s, b, true as any, now)); return { id: b, name: b, attrs: { Arn: 'arn:aws:s3:::' + b, DomainName: b + '.s3.amazonaws.com', WebsiteURL: `http://${b}.s3-website.ap-south-1.amazonaws.com` } } },
    gone: (s, m) => !s.buckets.some(b => b.name === m.id), drop: (c, m) => { if (c.s.buckets.some(b => b.name === m.id)) c.core((s, now) => deleteBucket(s, m.id, now)) },
  },
  'AWS::S3::BucketPolicy': { make: (c, p) => { c.core((s, now) => setBucketPolicy(s, p.Bucket, policyText(p.PolicyDocument), now)); return { id: p.Bucket, name: 'policy of ' + p.Bucket } }, drop: (c, m) => { if (c.s.buckets.some(b => b.name === m.id)) c.core((s, now) => setBucketPolicy(s, m.id, '', now)) } },
  'AWS::RDS::DBInstance': { make: (c, p, name) => { const group = must(c.s.groups, g => g.id === p.VPCSecurityGroups?.[0], 'Set VPCSecurityGroups to a security group.'), id = p.DBInstanceIdentifier ?? name, v = added(c, (s, now) => createDatabase(s, { id, engine: ENGINE[str(p.Engine, 'mysql').toLowerCase()] ?? p.Engine, size: p.DBInstanceClass ?? 'db.t3.micro', storage: Number(p.AllocatedStorage ?? 20), maxStorage: Number(p.MaxAllocatedStorage ?? 0), multiAz: yes(p.MultiAZ), vpcId: group.vpcId, groupId: group.id, isPublic: yes(p.PubliclyAccessible), encrypted: yes(p.StorageEncrypted), backupDays: Number(p.BackupRetentionPeriod ?? 1), protect: yes(p.DeletionProtection) } as any, now), s => s.databases); return { id: v.id, name: v.id, attrs: { 'Endpoint.Address': v.endpoint, 'Endpoint.Port': /postgres/i.test(v.engine) ? '5432' : '3306' } } }, ...listed(s => s.databases, (s, id, now) => deleteDatabase(s, id, '', now)) },
  'AWS::EFS::FileSystem': { make: (c, p, name) => { const v = added(c, (s, now) => createFileSystem(s, { name, oneZone: false, performance: 'generalPurpose', throughput: p.ThroughputMode ?? 'bursting', encrypted: p.Encrypted === undefined || yes(p.Encrypted), iaDays: 0 } as any, now), s => s.fileSystems); return { id: v.id, name } }, ...listed(s => s.fileSystems, deleteFileSystem) },
  'AWS::IAM::Role': { make: (c, p, name) => { const n = p.RoleName ?? name; for (const x of p.Policies ?? []) c.core((s, now) => createPolicyJson(s, x.PolicyName, policyText(x.PolicyDocument), now)); c.core((s, now) => createRole(s, n, principal(p.AssumeRolePolicyDocument), [...(p.ManagedPolicyArns ?? []).map(roleName), ...(p.Policies ?? []).map((x: any) => x.PolicyName)], now)); return { id: n, name: n, attrs: { Arn: roleArn(n), RoleId: n, own: (p.Policies ?? []).map((x: any) => x.PolicyName) } } }, gone: (s, m) => !s.roles.some(r => r.name === m.id), drop: (c, m) => { if (c.s.roles.some(r => r.name === m.id)) c.core((s, now) => deleteRole(s, m.id, now)); for (const x of m.attrs?.own ?? []) c.core((s, now) => deletePolicy(s, x, now)) } },
  'AWS::IAM::InstanceProfile': { make: (_c, p) => ({ id: roleName(p.Roles?.[0]), name: roleName(p.Roles?.[0]) }), drop: () => {} },
  'AWS::IAM::ManagedPolicy': { make: (c, p, name) => { const n = p.ManagedPolicyName ?? name; c.core((s, now) => createPolicyJson(s, n, policyText(p.PolicyDocument), now)); return { id: n, name: n } }, drop: (c, m) => c.core((s, now) => deletePolicy(s, m.id, now)) },
  'AWS::IAM::Group': { make: (c, p, name) => { const n = p.GroupName ?? name; c.core((s, now) => createGroup(s, n, (p.ManagedPolicyArns ?? []).map(roleName), now)); return { id: n, name: n } }, drop: (c, m) => c.core((s, now) => deleteGroup(s, m.id, now)) },
  'AWS::IAM::User': { make: (c, p, name) => { const n = p.UserName ?? name; c.core((s, now) => createUser(s, n, false, now)); return { id: n, name: n } }, gone: (s, m) => !s.users.some(u => u.name === m.id), drop: (c, m) => { if (c.s.users.some(u => u.name === m.id)) c.core((s, now) => deleteUser(s, m.id, now)) } },
  'AWS::Route53::HostedZone': { make: (c, p) => { const v = added(c, (s, now) => createZone(s, str(p.Name).replace(/\.$/, ''), (p.VPCs ?? []).map((x: any) => x.VPCId), !!p.VPCs?.length, now), s => s.zones); return { id: v.id, name: v.name } }, ...listed(s => s.zones, deleteZone) },
  'AWS::Route53::RecordSet': { make: (c, p) => { const zone = must(c.s.zones, z => z.id === p.HostedZoneId || z.name === str(p.HostedZoneName).replace(/\.$/, ''), 'Hosted zone not found.'), full = str(p.Name).replace(/\.$/, ''), v = added(c, (s, now) => createRecord(s, { zoneId: zone.id, sub: full === zone.name ? '' : full.slice(0, -zone.name.length - 1), type: p.Type, ttl: Number(p.TTL ?? 300), values: p.ResourceRecords ?? [], routing: 'simple', key: '', ...(p.AliasTarget ? { alias: c.s.loadBalancers.find(l => l.dns === p.AliasTarget.DNSName)?.id ?? p.AliasTarget.DNSName } : {}) } as any, now), s => s.records); return { id: v.id, name: v.name } }, ...listed(s => s.records, deleteRecord) },
  'AWS::SQS::Queue': item('queue', 'QueueName', (p, c) => ({ type: yes(p.FifoQueue) ? 'fifo' : 'standard', visibility: p.VisibilityTimeout, wait: p.ReceiveMessageWaitTimeSeconds, delay: p.DelaySeconds, dlq: byRef(c, 'queue', p.RedrivePolicy?.deadLetterTargetArn), maxReceives: p.RedrivePolicy?.maxReceiveCount }), 'url', 'sqs'),
  'AWS::SNS::Topic': item('topic', 'TopicName', p => ({ type: yes(p.FifoTopic) ? 'fifo' : 'standard' }), 'arn', 'sns'),
  'AWS::SNS::Subscription': { make: (c, p) => { API.sns.Subscribe(c, p); return { id: str(p.TopicArn), name: 'subscription' } }, drop: () => {} },
  'AWS::DynamoDB::Table': item('table', 'TableName', p => { const key = (k: string) => p.KeySchema?.find((x: any) => x.KeyType === k)?.AttributeName; return { pk: p.PartitionKey ?? key('HASH') ?? 'id', sk: p.SortKey ?? key('RANGE') ?? '', mode: p.ProvisionedThroughput ? 'provisioned' : 'on-demand', rcu: p.ProvisionedThroughput?.ReadCapacityUnits, wcu: p.ProvisionedThroughput?.WriteCapacityUnits } }, 'name', 'dynamodb'),
  'AWS::Lambda::Function': item('function', 'FunctionName', p => ({ runtime: p.Runtime ?? 'nodejs22.x', ...(p.Code?.ZipFile && /nodejs/.test(p.Runtime ?? 'nodejs') ? { code: 'own', source: p.Code.ZipFile } : { code: 'echo' }), role: roleName(p.Role), memory: p.MemorySize ?? 128, timeout: p.Timeout ?? 3, env: Object.entries(p.Environment?.Variables ?? {}).map(([k, x]) => `${k}=${x}`).join('\n') }), 'name', 'lambda'),
  'AWS::Kinesis::Stream': item('stream', 'Name', p => ({ mode: p.StreamModeDetails?.StreamMode === 'ON_DEMAND' ? 'on-demand' : 'provisioned', shards: p.ShardCount ?? 1 }), 'name', 'kinesis'),
  'AWS::Logs::LogGroup': item('log-group', 'LogGroupName', p => ({ retention: p.RetentionInDays ?? 0 }), 'name', 'logs'),
  'AWS::KMS::Key': item('key', 'Description', () => ({}), 'name', 'kms'),
  'AWS::SSM::Parameter': item('parameter', 'Name', p => ({ value: p.Value, type: p.Type ?? 'String', tier: p.Tier }), 'name', 'ssm'),
  'AWS::SecretsManager::Secret': item('secret', 'Name', p => { let x: any = {}; try { x = JSON.parse(p.SecretString ?? p.GenerateSecretString?.SecretStringTemplate ?? '{}') } catch { x = { password: p.SecretString } } return { user: x.username, password: x.password ?? 'Example-generated-1', rotate: 0 } }, 'arn', 'secretsmanager'),
  'AWS::StepFunctions::StateMachine': item('machine', 'StateMachineName', p => ({ definition: p.DefinitionString ?? (p.Definition && JSON.stringify(p.Definition, null, 2)), role: p.RoleArn && roleName(p.RoleArn) }), 'arn', 'states'),
  'AWS::ApiGateway::RestApi': item('api', 'Name', () => ({ type: 'REST' })), 'AWS::ApiGatewayV2::Api': item('api', 'Name', p => ({ type: p.ProtocolType === 'WEBSOCKET' ? 'WebSocket' : 'HTTP' })),
  'AWS::Cognito::UserPool': item('pool', 'UserPoolName', p => ({ mfa: p.MfaConfiguration === 'ON' ? 'yes' : '' })),
  'AWS::ECS::Cluster': item('ecs-cluster', 'ClusterName', () => ({ type: 'fargate' }), 'name', 'ecs'), 'AWS::EKS::Cluster': item('eks-cluster', 'Name', () => ({}), 'name', 'eks'),
  'AWS::ElastiCache::ReplicationGroup': item('cache', 'ReplicationGroupId', () => ({}), 'name', 'elasticache'),
  'AWS::Events::EventBus': item('event-bus', 'Name', () => ({})),
  'AWS::CloudWatch::Alarm': item('alarm', 'AlarmName', (p, c) => ({ metric: p.MetricName === 'CPUUtilization' ? `cpu:${p.Dimensions?.[0]?.Value}` : p.MetricName, op: /Less/.test(str(p.ComparisonOperator)) ? '<' : '>', limit: p.Threshold ?? 70, seconds: Number(p.Period ?? 5) > 60 ? 5 : p.Period, action: byRef(c, 'topic', p.AlarmActions?.[0]) })),
  /** Two that exist only to order or signal the creation. */
  'AWS::CloudFormation::WaitConditionHandle': { make: () => ({ id: 'https://cloudformation-waitcondition-ap-south-1.s3.amazonaws.com/', name: 'handle' }), drop: () => {} }, 'AWS::CloudFormation::WaitCondition': { make: () => ({ id: 'wait', name: 'signal received' }), drop: () => {} },
  'AWS::CloudFormation::Stack': {
    make: (c, p, name) => {
      const m = /([a-z0-9][a-z0-9.-]+)\.s3[.\w-]*\.amazonaws\.com\/(.+)$/.exec(str(p.TemplateURL)), b = c.s.buckets.find(x => x.name === m?.[1]), o = b?.objects.filter(x => x.key === m![2]).at(-1)
      need(o, 'TemplateURL must be the address of a template in one of your buckets, such as https://my-bucket.s3.amazonaws.com/network.yaml.')
      need(c.depth < 4, 'Too many nested stacks.'); c.depth++
      try { const child = makeItem(c, 'stack', name, { template: o!.body, params: Object.entries(p.Parameters ?? {}).map(([k, x]) => `${k}=${x}`).join('\n') }); return { id: child.id, name: child.name, attrs: Object.fromEntries(Object.entries(child.d.outputs).map(([k, x]) => ['Outputs.' + k, x])) } } finally { c.depth-- }
    }, gone: (s, m) => !s.items.some(i => i.id === m.id), drop: (c, m) => { const i = c.find(m.id); if (i && !kindOf('stack')!.remove!(c, i)) c.drop(i.id) },
  },
}
const ENGINE: Record<string, string> = { mysql: 'MySQL', postgres: 'PostgreSQL', mariadb: 'MariaDB', 'sqlserver-ex': 'SQL Server', 'sqlserver-se': 'SQL Server', 'oracle-se2': 'Oracle', 'oracle-ee': 'Oracle', 'db2-se': 'Db2' }

// ---- Reading a template ----
const TAGS = ['Ref', 'GetAtt', 'Sub', 'Join', 'Select', 'Split', 'GetAZs', 'If', 'Equals', 'Not', 'And', 'Or', 'FindInMap', 'ImportValue', 'Base64', 'Condition', 'Cidr']
const long = (tag: string) => (tag === 'Ref' || tag === 'Condition' ? tag : 'Fn::' + tag)
const wrap = (tag: string) => { const f = (x: any) => ({ [long(tag)]: tag === 'GetAtt' && typeof x === 'string' ? [x.slice(0, x.indexOf('.')), x.slice(x.indexOf('.') + 1)] : x }); return [{ tag: '!' + tag, resolve: (x: string) => f(x) }, { tag: '!' + tag, collection: 'seq' as const, resolve: (x: any) => f(x.toJSON()) }, { tag: '!' + tag, collection: 'map' as const, resolve: (x: any) => f(x.toJSON()) }] }
/** Reads YAML. JSON is also valid YAML. */
export function parse(text: string): any {
  need(text?.trim(), 'Enter a template.')
  const doc = parseDocument(text, { customTags: TAGS.flatMap(wrap) as any, schema: 'core' })
  need(!doc.errors.length, 'Template format error: ' + clip(doc.errors[0]?.message.split('\n')[0] ?? '', 200))
  const x: any = JSON.parse(JSON.stringify(doc.toJS({ maxAliasCount: 20 }) ?? null))
  need(x && typeof x === 'object' && x.Resources && Object.keys(x.Resources).length, 'Template format error: at least one resource is needed.')
  for (const [k, r] of Object.entries<any>(x.Resources)) { need(/^[A-Za-z0-9]+$/.test(k), `Template format error: the logical ID ${k} may have only letters and digits.`); need(r?.Type, `Template format error: ${k} has no Type.`); need(Object.hasOwn(TYPES, r.Type) || /^Custom::|CustomResource$/.test(r.Type), `Unrecognized resource type ${r.Type} in ${k}. This simulator creates: ${Object.keys(TYPES).join(', ')}.`) }
  return x
}
export interface World { params: P; made: Made[]; maps: P; conditions: P; stack: string; c: Ctx }
const pseudo = (w: World): P => ({ 'AWS::Region': 'ap-south-1', 'AWS::AccountId': '123456789012', 'AWS::StackName': w.stack, 'AWS::Partition': 'aws', 'AWS::URLSuffix': 'amazonaws.com', 'AWS::StackId': arn('cloudformation', 'stack/' + w.stack), 'AWS::NoValue': undefined })
function ref(w: World, name: string): any {
  const p = pseudo(w); if (Object.hasOwn(p, name)) return p[name]
  if (Object.hasOwn(w.params, name)) return w.params[name]
  const m = w.made.find(x => x.logical === name); need(m, `Template error: unresolved resource dependency [${name}].`)
  return m!.attrs?.Ref ?? (m!.type.startsWith('AWS::') ? m!.id || m!.name : m!.name)
}
function attr(w: World, name: string, key: string) { const m = w.made.find(x => x.logical === name); need(m, `Template error: instance of Fn::GetAtt references undefined resource ${name}.`); need(m!.attrs && Object.hasOwn(m!.attrs, key), `Template error: resource ${name} does not support attribute type ${key} in Fn::GetAtt.`); return m!.attrs![key] }
const test = (w: World, name: string): boolean => { need(Object.hasOwn(w.conditions, name), `Template error: unresolved condition ${name}.`); return !!value(w, w.conditions[name]) }
/** Replaces !Ref, !Sub and the other functions with their values. */
export function value(w: World, x: any): any {
  if (Array.isArray(x)) return x.map(y => value(w, y)).filter(y => y !== undefined)
  if (!x || typeof x !== 'object') return typeof x === 'string' && /^\{\{resolve:(ssm|secretsmanager):/.test(x) ? secret(w, x) : x
  const keys = Object.keys(x), f = keys[0], a = x[f]
  if (keys.length === 1) switch (f) {
    case 'Ref': return ref(w, a)
    case 'Condition': if (typeof a === 'string') return test(w, a); break
    case 'Fn::GetAtt': { const [n, k] = Array.isArray(a) ? [a[0], a.slice(1).join('.')] : String(a).split(/\.(.*)/s); return attr(w, n, value(w, k)) }
    case 'Fn::Sub': { const [text, extra] = Array.isArray(a) ? a : [a, {}], v = value(w, extra ?? {}); return String(text).replace(/\$\{(!?)([^}]+)\}/g, (_m, no, k) => (no ? '${' + k + '}' : Object.hasOwn(v, k) ? v[k] : k.includes('.') ? attr(w, k.slice(0, k.indexOf('.')), k.slice(k.indexOf('.') + 1)) : ref(w, k))) }
    case 'Fn::Join': { const [by, list] = a; return value(w, list).join(by) }
    case 'Fn::Split': { const [by, text] = a; return String(value(w, text)).split(by) }
    case 'Fn::Select': { const [n, list] = value(w, a); need(list?.[Number(n)] !== undefined, 'Template error: Fn::Select cannot select nonexistent value at index ' + n); return list[Number(n)] }
    case 'Fn::GetAZs': return [...AZS]
    case 'Fn::Base64': return value(w, a)
    case 'Fn::If': return value(w, test(w, a[0]) ? a[1] : a[2])
    case 'Fn::Equals': { const [l, r] = value(w, a); return String(l) === String(r) }
    case 'Fn::Not': return !value(w, a)[0]
    case 'Fn::And': return value(w, a).every(Boolean)
    case 'Fn::Or': return value(w, a).some(Boolean)
    case 'Fn::FindInMap': { const [m, k, l] = value(w, a), out = w.maps[m]?.[k]?.[l]; need(out !== undefined, `Template error: Unable to get mapping for ${m}::${k}::${l}`); return out }
    case 'Fn::Cidr': { const [block, count, bits] = value(w, a), [b, len] = String(block).split('/'), base = b.split('.').reduce((n, o) => n * 256 + Number(o), 0); need(32 - bits > Number(len) - 1, 'Template error: Fn::Cidr does not fit.'); return Array.from({ length: Number(count) }, (_, n) => { const at = base + n * 2 ** bits; return [24, 16, 8, 0].map(s => Math.floor(at / 2 ** s) % 256).join('.') + '/' + (32 - bits) }) }
    case 'Fn::ImportValue': { const name = value(w, a), out = exportsOf(w.c.s).find(e => e.name === name); need(out, `No export named ${name} found.`); return out!.value }
  }
  return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, value(w, y)]).filter(([, y]) => y !== undefined))
}
function secret(w: World, x: string): string {
  const [, kind, name, , key] = /^\{\{resolve:(ssm|secretsmanager):([^:}]+)(:SecretString:([^:}]+))?/.exec(x)!, i = w.c.list(kind === 'ssm' ? 'parameter' : 'secret').find(y => y.name === name)
  need(i, `Could not resolve ${x}.`); return kind === 'ssm' ? i!.d.versions.at(-1) : key === 'username' ? i!.d.user : i!.d.value
}
export const exportsOf = (s: State): { name: string; value: string; stack: string }[] => s.items.filter(i => i.kind === 'stack').flatMap(i => Object.entries<string>(i.d.exports ?? {}).map(([name, value]) => ({ name, value, stack: i.name })))
/** Resources that a resource needs: DependsOn, !Ref, !GetAtt and !Sub. */
export function needs(all: P, r: any): string[] {
  const out = new Set<string>([r.DependsOn ?? []].flat())
  const walk = (x: any): void => {
    if (!x || typeof x !== 'object') return
    if (Array.isArray(x)) return x.forEach(walk)
    for (const [k, y] of Object.entries<any>(x)) {
      if (k === 'Ref') out.add(y); else if (k === 'Fn::GetAtt') out.add(Array.isArray(y) ? y[0] : String(y).split('.')[0]); else if (k === 'Fn::Sub') for (const m of JSON.stringify(y).matchAll(/\$\{([A-Za-z0-9]+)/g)) out.add(m[1])
      walk(y)
    }
  }
  walk(r.Properties); return [...out].filter(k => Object.hasOwn(all, k))
}
export function order(r: P): string[] {
  const out: string[] = [], add = (k: string, path: string[]) => { need(!path.includes(k), 'Circular dependency between resources: ' + [...path, k].join(', ')); if (out.includes(k)) return; for (const d of [r[k].DependsOn ?? []].flat()) need(Object.hasOwn(r, d), `Template format error: Unresolved resource dependencies [${d}] in the Resources block of the template`); for (const d of needs(r, r[k])) add(d, [...path, k]); out.push(k) }
  // A load balancer here needs a target group first, and AWS lets you create them in any order.
  const later = (k: string) => (/LoadBalancer$/.test(r[k].Type) ? 1 : 0)
  Object.keys(r).sort((a, b) => later(a) - later(b)).forEach(k => add(k, [])); return out
}
/** Values for the parameters, from lines such as Env=prod. */
export function parameters(x: any, text = ''): P {
  const given = Object.fromEntries(text.split('\n').map(l => l.trim()).filter(Boolean).map(l => { const n = l.indexOf('='); need(n > 0, `Write parameters as Name=value, not "${clip(l, 30)}".`); return [l.slice(0, n).trim(), l.slice(n + 1).trim()] }))
  for (const k of Object.keys(given)) need(Object.hasOwn(x.Parameters ?? {}, k), `Parameters: [${k}] do not exist in the template`)
  return Object.fromEntries(Object.entries<any>(x.Parameters ?? {}).map(([k, p]) => {
    const v = given[k] ?? p.Default; need(v !== undefined, `Parameters: [${k}] must have values`)
    need(!p.AllowedValues || p.AllowedValues.map(String).includes(String(v)), `Parameter ${k} must be one of: ${(p.AllowedValues ?? []).join(', ')}`); need(!p.AllowedPattern || new RegExp(`^(?:${p.AllowedPattern})$`).test(String(v)), p.ConstraintDescription ?? `Parameter ${k} failed to satisfy constraint: ${p.AllowedPattern}`)
    need(p.Type !== 'Number' || !isNaN(Number(v)), `Parameter ${k} must be a number`)
    return [k, /^List|CommaDelimitedList/.test(p.Type ?? '') ? String(v).split(',').map(y => y.trim()) : v]
  }))
}
export const world = (c: Ctx, x: any, stack: string, params: string, made: Made[] = []): World => ({ c, stack, made, params: parameters(x, params), maps: x.Mappings ?? {}, conditions: x.Conditions ?? {} })
/** Resources whose Condition is true. */
export const wanted = (w: World, x: any): P => Object.fromEntries(Object.entries<any>(x.Resources).filter(([, r]) => !r.Condition || test(w, r.Condition)))
const actionOf = (type: string) => { const [, svc, what] = type.split('::'); return `${({ ElasticLoadBalancingV2: 'elasticloadbalancing', Logs: 'logs', StepFunctions: 'states', SSM: 'ssm', EFS: 'elasticfilesystem', ApiGatewayV2: 'apigateway', Cognito: 'cognito-idp' } as P)[svc] ?? str(svc).toLowerCase()}:${what === 'Instance' ? 'RunInstances' : what === 'Parameter' ? 'PutParameter' : 'Create' + what}` }
export function make(w: World, logical: string, r: any, role = ''): Made {
  const { c } = w, action = actionOf(r.Type), body = JSON.stringify(r)
  if (role) { const x = must(c.s.roles, y => y.name === role, 'Choose a service role.'), d = evaluateRole(c.s, x, action); need(d.allowed, `The service role ${role} is not authorized to perform: ${action}. ${d.reason}.`) }
  else { const d = decide(c.s, c.s.session, action); need(d.allowed, `You are not authorized to perform: ${action}. ${d.reason}. A service role can do it for you.`) }
  if (!Object.hasOwn(TYPES, r.Type)) return custom(w, logical, r, body)
  const p = value(w, r.Properties ?? {}) ?? {}, out = TYPES[r.Type].make(c, p, `${w.stack}-${logical}`.toLowerCase().slice(0, 60))
  return { logical, type: r.Type, id: out.id, name: out.name ?? out.id, body, attrs: out.attrs, keep: r.DeletionPolicy === 'Retain' }
}
/** A custom resource calls your Lambda function. */
function custom(w: World, logical: string, r: any, body: string): Made {
  const p = value(w, r.Properties ?? {}), out: any = API.lambda.Invoke(w.c, { FunctionName: str(p.ServiceToken).split(':').pop(), Payload: JSON.stringify({ RequestType: 'Create', LogicalResourceId: logical, ResourceProperties: p }) }) as any
  need(!out.FunctionError, `The Lambda function of the custom resource failed: ${clip(str(out.Payload), 160)}`)
  let data: any = {}; try { data = JSON.parse(out.Payload) } catch { /* The function may return nothing. */ }
  return { logical, type: r.Type, id: str(p.ServiceToken), name: 'custom resource', body, attrs: { ...(data?.Data ?? data ?? {}) } }
}
export function unmake(c: Ctx, m: Made) {
  if (m.keep) return
  if (Object.hasOwn(TYPES, m.type)) TYPES[m.type].drop(c, m); else API.lambda.Invoke(c, { FunctionName: m.id.split(':').pop(), Payload: JSON.stringify({ RequestType: 'Delete', LogicalResourceId: m.logical }) })
}
/** Deletes resources in reverse order. Returns those that must wait, for example until servers have stopped. */
export function unwind(c: Ctx, made: Made[]): Made[] {
  const left: Made[] = []; let problem = ''
  for (const m of [...made].reverse()) { const before = c.s; try { unmake(c, m) } catch (e) { c.s = before; left.unshift(m); problem ||= (e as Error).message } }
  need(!left.length || c.s.asgs.some(a => a.deleting) || c.s.instances.some(i => i.state === 'shutting-down' || i.state === 'stopping') || c.list('stack').some(x => x.state === 'deleting'), problem)
  return left
}
export function removeStack(c: Ctx, id: string): boolean {
  const left = unwind(c, c.get(id).d.made); if (!left.length) return false
  c.patch(id, { made: left }); c.s = { ...c.s, items: c.s.items.map(x => (x.id === id ? { ...x, state: 'deleting' } : x)) }; return true
}
export const isGone = (s: State, m: Made) => !!TYPES[m.type]?.gone?.(s, m)
export function outputs(w: World, x: any): { outputs: Record<string, string>; exports: Record<string, string> } {
  const out: Record<string, string> = {}, ex: Record<string, string> = {}
  for (const [k, o] of Object.entries<any>(x.Outputs ?? {})) {
    if (o?.Condition && !test(w, o.Condition)) continue
    out[k] = str(typeof o === 'string' ? w.made.find(m => m.logical === o)?.name ?? o : value(w, o.Value))
    if (o?.Export) { const name = value(w, o.Export.Name); need(!exportsOf(w.c.s).some(e => e.name === name && e.stack !== w.stack), `Export with name ${name} is already exported by another stack.`); ex[name] = out[k] }
  }
  return { outputs: out, exports: ex }
}
/** Creates everything, in order. */
export function build(c: Ctx, text: string, stack: string, params: string, role: string) {
  const x = parse(text), w = world(c, x, stack, params), r = wanted(w, x), log: Row[] = []
  for (const k of order(r)) try { w.made.push(make(w, k, r[k], role)); log.push({ Resource: k, Type: r[k].Type, Status: 'CREATE_COMPLETE' }) } catch (e) { throw new Error(`ROLLBACK_COMPLETE: ${k} failed (${(e as Error).message}) ${w.made.length} created resources were deleted.`) }
  return { template: text, params, role, made: w.made, events: log, ...outputs(w, x) }
}
