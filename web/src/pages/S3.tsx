import { useState } from 'react'
import { createBucket, deleteBucket, deleteObject, putObject, type State } from '../model'
import { run } from '../store'
import { Field, Form, Panel, Table, go } from '../ui'

export default function S3({ state, bucket }: { state: State; bucket?: string }) {
  const [error, setError] = useState('')
  const open = state.buckets.find(b => b.name === bucket)
  const notice = error && <p className="error" role="alert">{error}</p>
  if (open) return (
    <>
      <h1>{open.name}</h1>{notice}
      <Panel title={`Objects (${open.objects.length})`} actions={<button onClick={() => go('s3')}>All buckets</button>}>
        <Table head={['Key', 'Size', 'Last modified', 'Actions']} empty="This bucket is empty." rows={open.objects.map(o => ({ key: o.key, cells: [o.key, new Blob([o.body]).size + ' B', new Date(o.modified).toLocaleString(), <button onClick={() => confirm(`Delete ${o.key}?`) && setError(run(s => deleteObject(s, open.name, o.key)))}>Delete</button>] }))} />
      </Panel>
      <Panel title="Upload text object">
        <Form submit="Upload" onSubmit={d => run(s => putObject(s, open.name, String(d.get('key')), String(d.get('body'))))}>
          <Field label="Key"><input name="key" defaultValue="hello.txt" /></Field>
          <Field label="Content"><textarea name="body" rows={4} defaultValue="Hello from Cloudstep" /></Field>
        </Form>
      </Panel>
    </>
  )
  return (
    <>
      <h1>Amazon S3</h1>{notice}
      <Panel title={`Buckets (${state.buckets.length})`}>
        <Table head={['Name', 'Created', 'Actions']} empty="No buckets yet." rows={state.buckets.map(b => ({ key: b.name, cells: [<a href={'#/s3/' + b.name}>{b.name}</a>, new Date(b.created).toLocaleString(), <button onClick={() => confirm(`Delete ${b.name}?`) && setError(run(s => deleteBucket(s, b.name)))}>Delete</button>] }))} />
      </Panel>
      <Panel title="Create bucket">
        <Form submit="Create bucket" onSubmit={d => run(s => createBucket(s, String(d.get('name'))))}>
          <Field label="Bucket name"><input name="name" placeholder="my-practice-bucket" /></Field>
        </Form>
      </Panel>
    </>
  )
}
