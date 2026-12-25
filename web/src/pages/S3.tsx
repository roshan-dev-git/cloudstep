import { useState } from 'react'
import { createBucket, deleteBucket, deleteObject, purgeObject, putObject, restoreVersion, setVersioning, type State } from '../model'
import { can, perform, run } from '../store'
import { Field, Form, Note, Panel, Table, go, text } from '../ui'

const arn = (bucket: string, key?: string) => `arn:aws:s3:::${bucket}${key === undefined ? '' : '/' + key}`
const size = (body: string) => new Blob([body]).size + ' B'

export default function S3({ state, bucket }: { state: State; bucket?: string }) {
  const [versions, setVersions] = useState(false), [view, setView] = useState('')
  const open = state.buckets.find(b => b.name === bucket)
  if (open && !can(state, 's3:ListBucket', arn(open.name))) return <><h1>{open.name}</h1><p className="error" role="alert">You are not authorized to perform: s3:ListBucket on {arn(open.name)}.</p></>
  if (open) {
    const shown = open.objects.filter(o => versions || !o.deleted), viewed = open.objects.find(o => o.key === view && !o.deleted)
    return (
      <>
        <h1>{open.name}</h1>
        <Panel title={`Objects (${open.objects.filter(o => !o.deleted).length})`} actions={<><label className="check"><input type="checkbox" checked={versions} onChange={e => setVersions(e.target.checked)} /> <span>Show versions</span></label><button onClick={() => go('s3')}>All buckets</button></>}>
          <Table head={['Key', 'Size', 'Last modified', 'Actions']} empty="This bucket is empty." rows={shown.flatMap(o => [
            { key: o.key, cells: [o.deleted ? <>{o.key} <b className="bad">Delete marker</b></> : <button className="link" onClick={() => { if (can(state, 's3:GetObject', arn(open.name, o.key))) setView(o.key); else perform('', s => s, 's3:GetObject', arn(open.name, o.key)) }}>{o.key}</button>, o.deleted ? '–' : size(o.body), new Date(o.modified).toLocaleString(),
              <span className="row">{!o.deleted && <button onClick={() => { if (confirm(`Delete ${o.key}?`)) perform(open.versioning ? 'Delete marker added. Older versions are kept.' : 'Object deleted.', s => deleteObject(s, open.name, o.key), 's3:DeleteObject', arn(open.name, o.key)) }}>Delete</button>}{versions && !!o.versions?.length && <button onClick={() => { if (confirm(`Permanently delete every version of ${o.key}?`)) perform('All versions deleted.', s => purgeObject(s, open.name, o.key), 's3:DeleteObjectVersion', arn(open.name, o.key)) }}>Delete all versions</button>}</span>] },
            ...(versions ? (o.versions ?? []).map((v, n) => ({ key: o.key + n, cells: [`↳ older version ${n + 1}`, size(v.body), new Date(v.modified).toLocaleString(), <button onClick={() => perform('Version restored.', s => restoreVersion(s, open.name, o.key, n), 's3:PutObject', arn(open.name, o.key))}>Make current</button>] })) : []),
          ])} />
        </Panel>
        {viewed && <Panel title={viewed.key} actions={<button onClick={() => setView('')}>Close</button>}><pre className="code">{viewed.body}</pre></Panel>}
        <Panel title="Upload text object">
          <Form keep submit="Upload" onSubmit={d => run(s => putObject(s, open.name, String(d.get('key')), String(d.get('body'))), 's3:PutObject', arn(open.name, String(d.get('key'))))}>
            <Field label="Key"><input name="key" defaultValue="hello.txt" autoCapitalize="off" /></Field>
            <Field label="Content"><textarea name="body" rows={4} defaultValue="Hello from Cloudstep" /></Field>
          </Form>
        </Panel>
        <Panel title="Bucket versioning" actions={<button onClick={() => perform('Versioning updated.', s => setVersioning(s, open.name, !open.versioning), 's3:PutBucketVersioning', arn(open.name))}>{open.versioning ? 'Suspend' : 'Enable'}</button>}><p>{open.versioning ? 'Enabled. Overwritten and deleted objects keep their older versions.' : 'Off. Overwriting or deleting an object is permanent.'}</p></Panel>
        <Note>Storage classes, lifecycle rules, replication, bucket policies and website hosting are not built here yet. The original app has them.</Note>
      </>
    )
  }
  return (
    <>
      <h1>Amazon S3</h1>
      <Panel title={`Buckets (${state.buckets.length})`}>
        <Table head={['Name', 'Created', 'Versioning', 'Actions']} empty="No buckets yet." rows={state.buckets.map(b => ({ key: b.name, cells: [<a href={'#/s3/' + b.name}>{b.name}</a>, new Date(b.created).toLocaleString(), b.versioning ? 'Enabled' : 'Off', <button onClick={() => { if (confirm(`Delete ${b.name}?`)) perform('Bucket deleted.', s => deleteBucket(s, b.name), 's3:DeleteBucket', arn(b.name)) }}>Delete</button>] }))} />
      </Panel>
      <Panel title="Create bucket">
        <Form submit="Create bucket" onSubmit={d => run(s => createBucket(s, text(d, 'name')), 's3:CreateBucket', arn(text(d, 'name')))}>
          <Field label="Bucket name"><input name="name" placeholder="my-practice-bucket" autoCapitalize="off" /></Field>
        </Form>
      </Panel>
    </>
  )
}
