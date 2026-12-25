import { describe, expect, it } from 'vitest'
import { empty, type State } from '../model'
import { createRole } from '../sim/iam'
import { putObject } from '../sim/s3'
import * as cfn from './cfn'
import { SAMPLES } from './cfn-samples'
import './index'
import { createItem, deleteItem, kindOf, runAct, type V } from './kit'

const stack = (s: State, name: string, template: string, v: V = {}) => createItem(s, kindOf('stack')!, { name, template, params: '', role: '', ...v })
const of = (s: State, name: string) => s.items.find(i => i.kind === 'stack' && i.name === name)!
const act = (s: State, name: string, label: string, v: V = {}) => runAct(s, of(s, name).id, kindOf('stack')!.acts!.find(a => a.label === label)!, v)
describe('CloudFormation', () => {
  it('creates the web example with YAML functions and deletes everything', () => {
    let s = stack(empty(), 'web', SAMPLES.web); const x = of(s, 'web')
    expect(s.vpcs[0].cidr).toBe('10.60.0.0/16'); expect(s.subnets[0].cidr).toBe('10.60.0.0/24'); expect(s.instances[0]).toMatchObject({ type: 't3.micro' }); expect(s.instances[0].userData).toContain('Hello from CloudFormation')
    expect(x.d.outputs.Address).toBe('http://' + s.instances[0].publicIp); expect(x.d.made.some((m: any) => m.logical === 'Alerts')).toBe(false)
    const up = act(s, 'web', 'Update stack', { template: SAMPLES.web, params: 'Env=prod', preview: 'yes' }); expect(up.out).toContainEqual({ Resource: 'Alerts', Change: 'Add' }); expect(up.out).toContainEqual({ Resource: 'Server', Change: 'Replace' }); expect(up.out).toContainEqual({ Resource: 'Network', Change: 'None' })
    s = act(s, 'web', 'Update stack', { template: SAMPLES.web, params: 'Env=prod', preview: '' }).state; expect(s.items.some(i => i.name === 'web-alerts')).toBe(true); expect(s.instances.at(-1)!.type).toBe('t3.small')
    s = { ...s, instances: s.instances.map(i => ({ ...i, state: 'terminated' as const })) }; s = deleteItem(s, of(s, 'web').id); expect([s.vpcs, s.subnets, s.igws, s.items].map(l => l.length)).toEqual([0, 0, 0, 0])
  })
  it('refuses bad templates, wrong parameters, and services roles without rights', () => {
    expect(() => stack(empty(), 'a', 'Resources:\n  A:\n   Type: AWS::Nope::X')).toThrow(/Unrecognized resource type/); expect(() => stack(empty(), 'a', 'Resources: [')).toThrow(/Template format error/)
    expect(() => stack(empty(), 'a', SAMPLES.web, { params: 'Env=test' })).toThrow(/must be one of: dev, prod/); expect(() => stack(empty(), 'a', 'Resources:\n  A:\n    Type: AWS::SQS::Queue\n    Properties: { QueueName: !Ref B }')).toThrow(/dependency \[B\]/)
    expect(() => stack(empty(), 'a', '{"Resources":{"A":{"Type":"AWS::SQS::Queue","DependsOn":"B"},"B":{"Type":"AWS::SNS::Topic","Properties":{"DisplayName":{"Ref":"A"}}}}}')).toThrow(/Circular/)
    const s = createRole(empty(), 'cfn', 'cloudformation.amazonaws.com', ['AmazonS3FullAccess']); expect(() => stack(s, 'a', 'Resources:\n  Q:\n    Type: AWS::SQS::Queue', { role: 'cfn' })).toThrow(/service role cfn is not authorized to perform: sqs:CreateQueue/)
  })
  it('shares exports, nests stacks, runs custom resources and keeps retained resources', () => {
    let s = stack(empty(), 'base', SAMPLES.serverless); expect(cfn.exportsOf(s)[0]).toMatchObject({ name: 'base-queue-arn', value: 'arn:aws:sqs:ap-south-1:123456789012:shop-orders' })
    s = stack(s, 'app', "Resources:\n  Conf:\n    Type: AWS::SSM::Parameter\n    DeletionPolicy: Retain\n    Properties:\n      Name: /app/queue\n      Value: !ImportValue base-queue-arn\n"); expect(s.items.find(i => i.name === '/app/queue')!.d.versions).toEqual(['arn:aws:sqs:ap-south-1:123456789012:shop-orders'])
    expect(() => deleteItem(s, of(s, 'base').id)).toThrow(/in use by app/); s = deleteItem(s, of(s, 'app').id); expect(s.items.some(i => i.name === '/app/queue')).toBe(true)
    s = putObject(s, 'shop-files-123', 'child.yaml', 'Parameters:\n  N: { Type: String }\nResources:\n  T:\n    Type: AWS::SNS::Topic\n    Properties: { TopicName: !Ref N }\nOutputs:\n  Name: { Value: !Ref T }')
    s = stack(s, 'parent', `Resources:
  Fn:
    Type: AWS::Lambda::Function
    Properties:
      Runtime: nodejs22.x
      Code:
        ZipFile: |
          export const handler = async e => ({ Data: { Ami: 'ami-' + e.RequestType } })
  Look:
    Type: Custom::Lookup
    Properties: { ServiceToken: !GetAtt Fn.Arn }
  Child:
    Type: AWS::CloudFormation::Stack
    Properties:
      TemplateURL: https://shop-files-123.s3.amazonaws.com/child.yaml
      Parameters: { N: !GetAtt Look.Ami }
Outputs:
  Topic: { Value: !GetAtt Child.Outputs.Name }`)
    expect(of(s, 'parent').d.outputs.Topic).toBe('arn:aws:sns:ap-south-1:123456789012:ami-Create'); s = deleteItem(s, of(s, 'parent').id); expect(s.items.some(i => i.name === 'ami-Create')).toBe(false)
  })
  it('creates a load balanced application with a database', () => {
    const s = stack(empty(), 'full', `Resources:
  V: { Type: AWS::EC2::VPC, Properties: { CidrBlock: 10.0.0.0/16 } }
  A: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref V, CidrBlock: 10.0.1.0/24, AvailabilityZone: ap-south-1a, MapPublicIpOnLaunch: true } }
  B: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref V, CidrBlock: 10.0.2.0/24, AvailabilityZone: ap-south-1b, MapPublicIpOnLaunch: true } }
  I: { Type: AWS::EC2::InternetGateway }
  At: { Type: AWS::EC2::VPCGatewayAttachment, Properties: { VpcId: !Ref V, InternetGatewayId: !Ref I } }
  G: { Type: AWS::EC2::SecurityGroup, Properties: { VpcId: !Ref V, SecurityGroupIngress: [{ IpProtocol: tcp, FromPort: 80, CidrIp: 0.0.0.0/0 }] } }
  L: { Type: AWS::ElasticLoadBalancingV2::LoadBalancer, DependsOn: At, Properties: { Subnets: [!Ref A, !Ref B], SecurityGroups: [!Ref G] } }
  T: { Type: AWS::ElasticLoadBalancingV2::TargetGroup, Properties: { VpcId: !Ref V, Port: 80 } }
  Li: { Type: AWS::ElasticLoadBalancingV2::Listener, Properties: { LoadBalancerArn: !Ref L, Port: 80, DefaultActions: [{ Type: forward, TargetGroupArn: !Ref T }] } }
  Lt: { Type: AWS::EC2::LaunchTemplate, Properties: { LaunchTemplateData: { InstanceType: t3.micro, SecurityGroupIds: [!Ref G] } } }
  As: { Type: AWS::AutoScaling::AutoScalingGroup, Properties: { MinSize: "1", MaxSize: "2", VPCZoneIdentifier: [!Ref A, !Ref B], TargetGroupARNs: [!Ref T], LaunchTemplate: { LaunchTemplateId: !Ref Lt, Version: "1" } } }
  D: { Type: AWS::RDS::DBInstance, Properties: { Engine: postgres, DBInstanceClass: db.t3.micro, AllocatedStorage: "20", VPCSecurityGroups: [!Ref G] } }
Outputs:
  Url: { Value: !Sub "http://\${L.DNSName}" }
  Db: { Value: !GetAtt D.Endpoint.Address }`)
    expect(s.asgs).toHaveLength(1); expect(s.databases[0].engine).toMatch(/postgres/i); expect(of(s, 'full').d.outputs.Url).toBe('http://' + s.loadBalancers[0].dns); expect(of(s, 'full').d.outputs.Db).toContain('rds.amazonaws.com')
  })
})
