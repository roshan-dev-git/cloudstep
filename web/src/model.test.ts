import { describe, expect, it } from 'vitest'
import { act, createSubnet, createVpc, empty, launch, tick } from './model'
import { createBucket, deleteBucket, putObject } from './sim/s3'
import { createGroup, createPolicy, createUser, deleteGroup, deleteUser, evaluate, updateUser } from './sim/iam'

const input = { name: 'web', type: 't3.micro', ami: 'Amazon Linux 2023', subnetId: '', allowSsh: true, allowHttp: true, count: 1 }

describe('instance lifecycle', () => {
  it('goes pending, running, stopping, stopped, terminated', () => {
    let s = launch(empty(), input, 0)
    const id = s.instances[0].id
    expect(s.instances[0].state).toBe('pending')
    expect(tick(s, 1000)).toBe(s)
    s = tick(s, 8000)
    expect(s.instances[0]).toMatchObject({ state: 'running', privateIp: '172.31.0.4' })
    expect(s.instances[0].publicIp).toMatch(/^198\.51\.100\./)
    s = act(s, id, 'stop', 9000)
    expect(s.instances[0].publicIp).toBeUndefined()
    s = tick(s, 17000)
    expect(s.instances[0].state).toBe('stopped')
    expect(() => act(s, id, 'reboot', 18000)).toThrow()
    s = tick(act(s, id, 'terminate', 18000), 26000)
    expect(s.instances[0].state).toBe('terminated')
    expect(tick(s, 26000 + 300000).instances).toHaveLength(0)
  })
  it('gives each instance its own address and reuses the default network', () => {
    const s = launch(launch(empty(), { ...input, count: 2 }, 0), input, 1)
    expect(new Set(s.instances.map(i => i.privateIp)).size).toBe(3)
    expect(s.vpcs).toHaveLength(1)
  })
})

describe('networking and storage rules', () => {
  it('rejects overlapping and outside subnets', () => {
    let s = createVpc(empty(), 'v', '10.0.0.0/16')
    const id = s.vpcs[0].id
    s = createSubnet(s, id, 'a', '10.0.1.0/24', 'ap-south-1a')
    expect(() => createSubnet(s, id, 'b', '10.0.1.128/25', 'ap-south-1a')).toThrow(/overlaps/)
    expect(() => createSubnet(s, id, 'c', '10.1.0.0/24', 'ap-south-1a')).toThrow(/inside/)
  })
  it('will not delete a bucket that has objects', () => {
    const s = putObject(createBucket(empty(), 'demo-bucket'), 'demo-bucket', 'a.txt', 'hi')
    expect(() => deleteBucket(s, 'demo-bucket')).toThrow(/Empty/)
  })
})

describe('IAM', () => {
  it('denies by default, allows through a group, and lets an explicit deny win', () => {
    let s = createUser(empty(), 'dev', true)
    expect(evaluate(s, 'dev', 's3:GetObject').allowed).toBe(false)
    s = updateUser(createGroup(s, 'devs', ['AmazonS3FullAccess']), 'dev', { groups: ['devs'] })
    expect(evaluate(s, 'dev', 's3:DeleteObject').allowed).toBe(true)
    s = updateUser(createPolicy(s, 'no-delete', 'Deny', 's3:DeleteObject'), 'dev', { policies: ['no-delete'] })
    expect(evaluate(s, 'dev', 's3:DeleteObject')).toEqual({ allowed: false, reason: 'Explicit deny in no-delete' })
    expect(evaluate(s, 'dev', 'ec2:RunInstances').allowed).toBe(false)
    expect(deleteGroup(s, 'devs').users[0].groups).toEqual([])
    expect(deleteUser(s, 'dev').users).toHaveLength(0)
  })
  it('rejects duplicate and invalid user names', () => {
    const s = createUser(empty(), 'dev', false)
    expect(() => createUser(s, 'DEV', false)).toThrow(/exists/)
    expect(() => createUser(s, 'a b', false)).toThrow()
  })
})
