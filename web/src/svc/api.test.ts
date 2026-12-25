import { describe, expect, it } from 'vitest'
import { empty, type State } from '../model'
import { createRole } from '../sim/iam'
import { createBucket } from '../sim/s3'
import { newTerm, execute, LABS, type Host } from '../sim/shell'
import { tickAll } from '../sim/tick'
import { prepare, runOwn } from './code'
import './index'
import { runAct, kindOf } from './kit'

const shell = (s: State = createBucket(createRole(empty(), 'fn', 'lambda.amazonaws.com', ['AWSLambdaBasicExecutionRole', 'AmazonDynamoDBFullAccess']), 'files-1')) => {
  const h: Host & { s: State } = { s, get: () => h.s, set: n => { h.s = n }, confirm: () => true }, t = newTerm()
  return { h, run: (line: string) => { let out = ''; t.code = 0; try { out = execute(t, h, line) } catch (e) { out = (e as Error).message; t.code = 1 } h.s = tickAll(h.s, Date.now() + 10000); return out }, t }
}
const own = (code: string, event: any = {}, env = {}) => runOwn(code, event, { functionName: 'f' }, env, () => ({}), 3000)

describe('own Lambda code', () => {
  it('runs modern code with async, imports and template strings', () => {
    const r = own("import { randomUUID } from 'node:crypto'\nconst sleep = ms => new Promise(r => setTimeout(r, ms))\nexport const handler = async (event) => {\n  // await in a comment\n  await sleep(200); const list = await Promise.all([1, 2].map(async x => x * event.n))\n  console.log(`sum ${list.join('+')}`, 'await stays', process.env.STAGE, randomUUID().length > 5)\n  return { list }\n}", { n: 3 }, { STAGE: 'dev' })
    expect(r).toMatchObject({ result: { list: [3, 6] }, waited: 200, logs: ['sum 3+6 await stays dev true'] })
    expect(own('exports.handler = async function (e) { for (let i = 0, k = 0; i < 3; i++) { k += i } let n = 0; do { n++ } while (n < 4); return n }').result).toBe(4)
    expect(own('export async function handler() { let n = 0; for (;;) { if (n++ > 5) break } return n }').result).toBe(7)
  })
  it('stops endless loops, slow code and missing modules', () => {
    for (const loop of ['while (true);', 'for (;;) {}', 'do {} while (1)', 'while (true) { }']) expect(own(`export const handler = async () => { ${loop} }`).error).toMatch(/timed out/)
    expect(own('export const handler = async () => { await new Promise(r => setTimeout(r, 9000)) }').error).toMatch(/timed out after 3/)
    expect(own("import x from 'lodash'\nexport const handler = () => 1").error).toMatch(/Cannot find module 'lodash'/); expect(own('export const handler = () => { throw new TypeError("bad") }').error).toBe('TypeError: bad')
    expect(own('export const handler = () => typeof localStorage + typeof window + typeof document').result).toBe('undefinedundefinedundefined'); expect(own('const a = 1').error).toMatch(/HandlerNotFound/); expect(prepare("const s = 'async await while (x)'")).toContain("'async await while (x)'")
  })
})
describe('CLI for the other services', () => {
  it('runs every practice lab without an error', () => {
    const { run, t } = shell()
    for (const [name, lines] of Object.entries(LABS)) if (['Queue and topic', 'DynamoDB table', 'Your own Lambda function', 'Settings and secrets'].includes(name)) for (const l of lines) { const out = run(l); expect([name, l, t.code, t.code ? out : '']).toEqual([name, l, 0, '']) }
    expect(run('cat out.json')).toBe('{"hello":"Amy"}'); expect(run('aws dynamodb scan --table-name users --query "Items[].score.N"')).toContain('5')
    expect(run('aws logs tail /aws/lambda/hello')).not.toContain('REPORT')
  })
  it('writes to DynamoDB from own code with the role, and refuses without it', () => {
    const { h, run } = shell(); run('aws dynamodb create-table --table-name orders --key-schema AttributeName=id,KeyType=HASH')
    h.s = { ...h.s, shell: { ...h.s.shell, files: { ...h.s.shell.files, '/home/cloudshell-user/a.mjs': "import { DynamoDBClient, PutItemCommand, GetItemCommand } from '@aws-sdk/client-dynamodb'\nconst db = new DynamoDBClient({})\nexport const handler = async (e) => { await db.send(new PutItemCommand({ TableName: 'orders', Item: { id: { S: e.id } } })); const r = await db.send(new GetItemCommand({ TableName: 'orders', Key: { id: { S: e.id } } })); return r.Item.id.S }" } } }
    run('aws lambda create-function --function-name good --runtime nodejs22.x --role arn:aws:iam::123456789012:role/fn --zip-file fileb://a.mjs'); run('aws lambda create-function --function-name bad --runtime nodejs22.x --zip-file fileb://a.mjs')
    expect(run(`aws lambda invoke --function-name good --payload '{"id":"7"}'`)).toContain('\\"7\\"'); expect(run(`aws lambda invoke --function-name bad --payload '{"id":"8"}'`)).toContain('AccessDenied')
    expect(run('aws logs tail /aws/lambda/good')).toContain('REPORT'); expect(h.s.items.find(i => i.name === 'orders')!.d.items).toEqual([{ id: '7' }])
  })
  it('creates, lists and uses any resource by its page names', () => {
    const { run, t } = shell()
    expect(run('aws elasticache create-cache --name fast --engine memcached')).toContain('memcached'); expect(run('aws elasticache set-key --name fast --key a --value b')).toBe(''); expect(run('aws elasticache list-caches --query "Caches[].Name" --output text')).toBe('fast')
    run('aws elasticache create-cache --name fast'); expect(t.code).not.toBe(0); expect(run('aws elasticache create-cache --name x --engine nope')).toMatch(/Invalid value/); expect(run('aws elasticache help')).toContain('fail-over'); expect(run('aws elasticache delete-cache --name fast')).toBe('')
    expect(run('aws ec2 create-transit-gateway --name hub')).toMatch(/hub|Choose|VPC/); expect(run('aws nope list')).toMatch(/Unsupported service/)
  })
  it('checks conditions, transactions, PartiQL and API stages', () => {
    const { h, run, t } = shell(); run('aws dynamodb create-table --table-name seats --key-schema AttributeName=id,KeyType=HASH')
    const put = `aws dynamodb put-item --table-name seats --item '{"id":{"S":"1A"},"by":{"S":"amy"}}' --condition-expression "attribute_not_exists(id)"`; run(put); expect(t.code).toBe(0); expect(run(put)).toMatch(/ConditionalCheckFailed/)
    const act = (label: string, v: any) => { const i = h.s.items.find(x => x.name === 'seats')!, r = runAct(h.s, i.id, kindOf('table')!.acts!.find(a => a.label === label)!, v); h.s = r.state; return r.out }
    expect(() => act('Write a transaction', { list: '[{"Put":{"TableName":"seats","Item":{"id":"2B"}}},{"Put":{"TableName":"seats","Item":{"id":"1A"},"ConditionExpression":"attribute_not_exists(id)"}}]' })).toThrow(/action 2 failed/); expect(h.s.items.find(x => x.name === 'seats')!.d.items).toHaveLength(1)
    act('Run PartiQL', { text: "INSERT INTO seats VALUE {'id': '3C', 'holder': 'ben'}" }); act('Run PartiQL', { text: "UPDATE seats SET holder = 'chi' WHERE id = '3C'" }); expect(act('Run PartiQL', { text: "SELECT holder FROM seats WHERE id = '3C'" })).toMatchObject([{ holder: 'chi' }]); act('Update item', { key: '{"id":"3C"}', update: 'ADD n :one', condition: '', values: '{":one":2}' }); expect(h.s.items.find(x => x.name === 'seats')!.d.items[1].n).toBe(2)
  })
})
