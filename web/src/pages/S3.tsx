import { useState } from 'react'
import type { State } from '../model'
import * as s3 from '../sim/s3'
import { can, perform, run, useNow } from '../store'
import { Check, Drawer, Facts, Field, Form, Note, Options, Panel, Table, Tabs, go, num, text } from '../ui'

const arn = (bucket: string, key?: string) => `arn:aws:s3:::${bucket}${key === undefined ? '' : '/' + key}`
const size = (body: string) => new Blob([body]).size + ' B'
const TABS = ['Objects', 'Properties', 'Permissions', 'Management', 'Open a URL'] as const
const classes = Object.entries(s3.CLASSES).map(([k, c]): [string, string] => [k, c.label])
const label = (o: { storageClass?: s3.StorageClass }) => s3.CLASSES[s3.classOf(o)].label
const example = (bucket: string) => JSON.stringify({ Version: '2012-10-17', Statement: [{ Sid: 'PublicRead', Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: arn(bucket, '*') }] }, null, 2)
const httpsOnly = (bucket: string) => JSON.stringify({ Version: '2012-10-17', Statement: [{ Sid: 'HttpsOnly', Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: [arn(bucket), arn(bucket, '*')], Condition: { Bool: { 'aws:SecureTransport': 'false' } } }] }, null, 2)

export default function S3({ state, bucket }: { state: State; bucket?: string }) {
  const [tab, setTab] = useState<(typeof TABS)[number]>('Objects')
  const open = state.buckets.find(b => b.name === bucket)
  if (open) return (
    <>
      <h1>{open.name}</h1>
      <p className="row"><button onClick={() => go('s3')}>All buckets</button><span className="muted">{open.region ?? s3.REGIONS[0]} · {s3.isPublicBucket(open) ? <b className="bad">Publicly accessible</b> : 'Not public'}</span></p>
      <Tabs tabs={TABS} value={tab} onChange={setTab} />
      {tab === 'Objects' && <Objects state={state} open={open} />}
      {tab === 'Properties' && <Properties open={open} />}
      {tab === 'Permissions' && <Permissions state={state} open={open} />}
      {tab === 'Management' && <Management state={state} open={open} />}
      {tab === 'Open a URL' && <Visit state={state} open={open} />}
    </>
  )
  return (
    <>
      <h1>Amazon S3</h1>
      {bucket && <p className="error" role="alert">NoSuchBucket: there is no bucket named {bucket}.</p>}
      <Panel title={`Buckets (${state.buckets.length})`}>
        <Table head={['Name', 'Region', 'Created', 'Versioning', 'Access', 'Actions']} empty="No buckets yet." rows={state.buckets.map(b => ({ key: b.name, cells: [<a href={'#/s3/' + b.name}>{b.name}</a>, b.region ?? s3.REGIONS[0], new Date(b.created).toLocaleString(), b.versioning ? 'Enabled' : 'Off', s3.isPublicBucket(b) ? <b className="bad">Public</b> : 'Not public', <button onClick={() => { if (confirm(`Delete ${b.name}?`)) perform('Bucket deleted.', s => s3.deleteBucket(s, b.name), 's3:DeleteBucket', arn(b.name)) }}>Delete</button>] }))} />
      </Panel>
      <Panel title="Create bucket">
        <Form submit="Create bucket" onSubmit={d => run(s => s3.createBucket(s, text(d, 'name'), Date.now(), text(d, 'region')), 's3:CreateBucket', arn(text(d, 'name')))}>
          <Field label="Bucket name"><input name="name" placeholder="my-practice-bucket" autoCapitalize="off" /></Field>
          <Field label="Region"><Options name="region" items={s3.REGIONS.map(r => [r, r])} /></Field>
        </Form>
        <Note>New buckets block public access, encrypt objects with SSE-S3 and have versioning off.</Note>
      </Panel>
      <Panel title="Storage classes">
        <Table head={['Class', 'Zones', 'Minimum days charged', 'Access time', 'Use for']} empty="" rows={Object.values(s3.CLASSES).map(c => ({ key: c.label, cells: [c.label, c.zones, c.minDays || 'None', c.access, c.use] }))} />
      </Panel>
    </>
  )
}

function Objects({ state, open }: { state: State; open: s3.Bucket }) {
  const [versions, setVersions] = useState(false), [view, setView] = useState(''), [url, setUrl] = useState(''), [secret, setSecret] = useState(''), [range, setRange] = useState(''), now = useNow()
  if (!can(state, 's3:ListBucket', arn(open.name))) return <p className="error" role="alert">You are not authorized to perform: s3:ListBucket on {arn(open.name)}.</p>
  const shown = open.objects.filter(o => versions || !o.deleted), viewed = open.objects.find(o => o.key === view && !o.deleted)
  const show = (key: string) => { setUrl(''); setSecret(''); setRange(''); if (can(state, 's3:GetObject', arn(open.name, key))) setView(key); else perform('', s => s, 's3:GetObject', arn(open.name, key)) }
  const archived = viewed && s3.isArchived(viewed, now), restore = viewed?.restore
  return (
    <>
      <Panel title={`Objects (${open.objects.filter(o => !o.deleted).length})`} actions={<label className="check"><input type="checkbox" checked={versions} onChange={e => setVersions(e.target.checked)} /> <span>Show versions</span></label>}>
        <Table head={['Key', 'Size', 'Storage class', 'Last modified', 'Actions']} empty="This bucket is empty." rows={shown.flatMap(o => [
          { key: o.key, cells: [o.deleted ? <>{o.key} <b className="bad">Delete marker</b></> : <button className="link" onClick={() => show(o.key)}>{o.key}</button>, o.deleted ? '–' : size(o.body), o.deleted ? '–' : label(o), new Date(o.modified).toLocaleString(),
            <span className="row">{!o.deleted && <button onClick={() => { if (confirm(`Delete ${o.key}?`)) perform(open.versioning ? 'Delete marker added. Older versions are kept.' : 'Object deleted.', s => s3.deleteObject(s, open.name, o.key), 's3:DeleteObject', arn(open.name, o.key)) }}>Delete</button>}{versions && (o.deleted || !!o.versions?.length) && <button onClick={() => { if (confirm(`Permanently delete every version of ${o.key}?`)) perform('All versions deleted.', s => s3.purgeObject(s, open.name, o.key), 's3:DeleteObjectVersion', arn(open.name, o.key)) }}>Delete all versions</button>}</span>] },
          ...(versions ? (o.versions ?? []).map((v, n) => ({ key: o.key + n, cells: [`↳ older version ${n + 1}`, size(v.body), label(v), new Date(v.modified).toLocaleString(), <button onClick={() => perform('Version restored.', s => s3.restoreVersion(s, open.name, o.key, n), 's3:PutObject', arn(open.name, o.key))}>Make current</button>] })) : []),
        ])} />
      </Panel>
      {viewed && <Panel title={viewed.key} actions={<button onClick={() => setView('')}>Close</button>}>
        <Facts items={[['Storage class', label(viewed)], ['Encryption', viewed.customerKey ? 'SSE-C · your own key' : (viewed.encryption ?? 'SSE-S3') + (viewed.clientSide ? ' and client-side encryption' : '')], ['ACL', viewed.acl === 'public-read' ? 'Everyone can read' : open.acls ? 'Private' : undefined], ['Tags', viewed.tags], ['Replication status', viewed.replication], ['Object URL', <code>{s3.objectUrl(open, viewed.key)}</code>],
          ...(restore ? [['Restore', now < restore.ready ? 'In progress' : now < restore.until ? `Temporary copy until ${new Date(restore.until).toLocaleDateString()}` : 'Expired'] as [string, string]] : [])]} />
        {archived ? <p className="note">This object is archived. Restore it before you read it.</p> : s3.isLocked(viewed, secret) ? <p className="note">Send the SSE-C key to read this object. AWS does not keep the key. If you lose it, the data is lost.</p> : <pre className="code">{viewed.clientSide && secret ? s3.openClientSide(viewed.body, secret) : viewed.body}</pre>}
        {(viewed.customerKey || viewed.clientSide) && <Form keep submit={viewed.customerKey ? 'Send key' : 'Decrypt in the app'} onSubmit={d => { const k = text(d, 'key'); setSecret(k); return viewed.customerKey && s3.isLocked(viewed, k) ? 'AccessDenied: the key does not match.' : '' }}><Field label="Key"><input name="key" autoCapitalize="off" /></Field></Form>}
        {!archived && !viewed.customerKey && <Form keep submit="Get bytes" onSubmit={d => { try { const x = s3.readRange(viewed, text(d, 'range')); setRange(x.header + '\n\n' + x.part); return '' } catch (e) { setRange(''); return (e as Error).message } }}><Field label="Byte range" hint="Get only a part, or download many parts at the same time."><input name="range" defaultValue="bytes=0-9" autoCapitalize="off" /></Field></Form>}
        {range && <pre className="code">{range}</pre>}
        {open.acls && <p><button onClick={() => perform('ACL updated.', s => s3.setObjectAcl(s, open.name, viewed.key, viewed.acl ? undefined : 'public-read'), 's3:PutObjectAcl', arn(open.name, viewed.key))}>{viewed.acl ? 'Make private' : 'Make public with an ACL'}</button></p>}
        {archived && !(restore && now < restore.ready) && <Form submit="Restore object" onSubmit={d => run(s => s3.restoreObject(s, open.name, viewed.key, text(d, 'tier'), num(d, 'days')), 's3:RestoreObject', arn(open.name, viewed.key))}>
          <Field label="Retrieval tier" hint={`A restore takes ${s3.RESTORE_MS / 1000} seconds here.`}><Options name="tier" value="Standard" items={Object.entries(s3.RETRIEVAL[s3.classOf(viewed)]).map(([t, time]) => [t, `${t} · ${time} in AWS`])} /></Field>
          <Field label="Days to keep the copy"><input name="days" type="number" defaultValue="7" /></Field>
        </Form>}
        {!archived && <Form keep key={viewed.key} submit="Change storage class" onSubmit={d => run(s => s3.changeClass(s, open.name, viewed.key, text(d, 'class') as s3.StorageClass), 's3:PutObject', arn(open.name, viewed.key))}><Field label="Storage class"><Options name="class" value={s3.classOf(viewed)} items={classes} /></Field></Form>}
        <Form keep submit="Create presigned URL" onSubmit={d => { let made = ''; const error = run(s => { made = s3.presign(s, open.name, viewed.key, num(d, 'minutes') * 60); return s }); setUrl(made); return error }}><Field label="Minutes until it expires"><input name="minutes" type="number" defaultValue="5" /></Field></Form>
        {url && <><textarea readOnly rows={5} aria-label="Presigned URL" value={url} onFocus={e => e.target.select()} /><Note>Copy it into the Open a URL tab. It works for anyone who has it, with your permissions, until it expires.</Note></>}
      </Panel>}
      <Panel title="Upload text object">
        <Form keep submit="Upload" onSubmit={d => run(s => s3.uploadObject(s, open.name, text(d, 'key'), String(d.get('body')), text(d, 'class') as s3.StorageClass, { key: text(d, 'mode') === 'ssec' ? text(d, 'secret') || '-' : undefined, clientKey: text(d, 'mode') === 'client' ? text(d, 'secret') || 'my-app-key' : undefined, acl: d.has('public') ? 'public-read' : undefined }), 's3:PutObject', arn(open.name, text(d, 'key')))}>
          <Field label="Key"><input name="key" defaultValue="hello.txt" autoCapitalize="off" /></Field>
          <Field label="Content"><textarea name="body" rows={4} defaultValue="Hello from Cloudstep" /></Field>
          <Field label="Storage class"><Options name="class" items={classes} /></Field>
          <Field label="Encryption"><Options name="mode" items={[['', `Bucket default (${open.encryption ?? 'SSE-S3'})`], ['ssec', 'SSE-C · S3 encrypts with my own key'], ['client', 'Client-side · my app encrypts before the upload']]} /></Field>
          <Field label="Key for SSE-C or client-side encryption" hint="SSE-C needs exactly 32 characters and HTTPS."><input name="secret" autoCapitalize="off" /></Field>
          {open.acls && <Check name="public" label="Public read, with an ACL" />}
        </Form>
        <Note>For large files, use <a href="#/s3-features/multipart">multipart upload</a>.</Note>
      </Panel>
    </>
  )
}

function Properties({ open }: { open: s3.Bucket }) {
  return (
    <>
      <Panel title="Bucket versioning" actions={<button onClick={() => perform('Versioning updated.', s => s3.setVersioning(s, open.name, !open.versioning), 's3:PutBucketVersioning', arn(open.name))}>{open.versioning ? 'Suspend' : 'Enable'}</button>}><p>{open.versioning ? 'Enabled. Overwritten and deleted objects keep their older versions.' : 'Off. Overwriting or deleting an object is permanent.'}</p></Panel>
      <Panel title="MFA Delete" actions={<button onClick={() => perform('MFA Delete updated.', s => s3.setMfaDelete(s, open.name, !open.mfaDelete), 's3:PutBucketVersioning', arn(open.name))}>{open.mfaDelete ? 'Turn off' : 'Turn on'}</button>}><p>{open.mfaDelete ? 'On. Only the root user with MFA can delete versions for ever or suspend versioning.' : 'Off. When it is on, MFA is needed to delete a version for ever or to suspend versioning.'}</p><Note>In AWS, only the root user can change this, with the CLI. It needs versioning.</Note></Panel>
      <Panel title="Default encryption">
        <Form keep submit="Save encryption" onSubmit={d => run(s => s3.setEncryption(s, open.name, text(d, 'encryption') as s3.Encryption), 's3:PutEncryptionConfiguration', arn(open.name))}><Field label="Encryption for new objects"><Options name="encryption" value={open.encryption ?? 'SSE-S3'} items={[['SSE-S3', 'SSE-S3 · keys managed by S3'], ['SSE-KMS', 'SSE-KMS · keys in AWS KMS'], ['DSSE-KMS', 'DSSE-KMS · two layers with KMS keys']]} /></Field></Form>
        <Note>Now: {open.encryption ?? 'SSE-S3'}. Existing objects keep their own encryption. With KMS, each upload and download calls the KMS API, which has a request limit. An S3 Bucket Key reduces those calls. To force encryption, use a bucket policy.</Note>
      </Panel>
      <Panel title="Static website hosting" actions={open.website && <button onClick={() => perform('Website hosting is off.', s => s3.setWebsite(s, open.name, undefined), 's3:DeleteBucketWebsite', arn(open.name))}>Turn off</button>}>
        <p>{open.website ? <>On: <code>{s3.websiteUrl(open)}</code></> : 'Off.'}</p>
        <Form keep submit="Save website" onSubmit={d => run(s => s3.setWebsite(s, open.name, { index: text(d, 'index'), error: text(d, 'error') }), 's3:PutBucketWebsite', arn(open.name))}>
          <Field label="Index document"><input name="index" defaultValue={open.website?.index ?? 'index.html'} autoCapitalize="off" /></Field>
          <Field label="Error document (optional)"><input name="error" defaultValue={open.website?.error ?? 'error.html'} autoCapitalize="off" /></Field>
        </Form>
        <Note>Visitors also need permission. Turn off Block Public Access and add a public read policy under Permissions.</Note>
      </Panel>
    </>
  )
}

function Permissions({ state, open }: { state: State; open: s3.Bucket }) {
  const [draft, setDraft] = useState(open.policy ?? ''), blocked = open.blockPublic !== false
  if (!can(state, 's3:GetBucketPolicy', arn(open.name))) return <p className="error" role="alert">You are not authorized to perform: s3:GetBucketPolicy on {arn(open.name)}.</p>
  return (
    <>
      <Panel title="Block Public Access" actions={<button onClick={() => { if (!blocked || confirm('Allow public access to this bucket? Do this only for public content such as a website.')) perform('Block Public Access updated.', s => s3.setBlockPublic(s, open.name, !blocked), 's3:PutBucketPublicAccessBlock', arn(open.name)) }}>{blocked ? 'Turn off' : 'Turn on'}</button>}><p>{blocked ? 'On. Public policies are refused, and an existing public policy has no effect for visitors.' : 'Off. A bucket policy can make objects public.'}</p></Panel>
      <Panel title="Object Ownership" actions={<button onClick={() => perform('Object Ownership updated.', s => s3.setAcls(s, open.name, !open.acls), 's3:PutBucketOwnershipControls', arn(open.name))}>{open.acls ? 'Turn ACLs off' : 'Turn ACLs on'}</button>}><p>{open.acls ? 'ACLs are on. Each object can have its own access list.' : 'ACLs are off (recommended). Only policies control access.'}</p></Panel>
      <Panel title="Bucket policy" actions={<><button onClick={() => setDraft(example(open.name))}>Public read example</button><button onClick={() => setDraft(httpsOnly(open.name))}>HTTPS only example</button></>}>
        <Form keep submit="Save policy" onSubmit={() => run(s => s3.setBucketPolicy(s, open.name, draft), draft.trim() ? 's3:PutBucketPolicy' : 's3:DeleteBucketPolicy', arn(open.name))}><Field label="Policy JSON" hint="Leave it empty to delete the policy."><textarea rows={14} spellCheck={false} value={draft} onChange={e => setDraft(e.target.value)} /></Field></Form>
        <p>{open.policy ? 'A policy is saved.' : 'No policy is saved.'}</p>
        <Note>Principals are "*" or users and roles in this account. An explicit deny here overrides any IAM policy. Principals of the practice partner account 210987654321 also work.</Note>
      </Panel>
    </>
  )
}

function Management({ state, open }: { state: State; open: s3.Bucket }) {
  const days = (d: FormData, name: string) => (text(d, name) === '' ? 0 : num(d, name))
  return (
    <>
      <Panel title={`Lifecycle rules (${open.lifecycle?.length ?? 0})`}>
        <Table head={['Rule', 'Prefix', 'What it does', 'Actions']} empty="No lifecycle rules." rows={(open.lifecycle ?? []).map(r => ({ key: r.id, cells: [r.id, r.prefix || 'Whole bucket', [...r.transitions.map(t => `Day ${t.days}: ${s3.CLASSES[t.to].label}`), ...(r.expireDays ? [`Day ${r.expireDays}: expire`] : []), ...(r.noncurrentDays ? [`Delete old versions after ${r.noncurrentDays} days`] : [])].join('. '),
          <button onClick={() => perform('Rule deleted.', s => s3.removeLifecycleRule(s, open.name, r.id), 's3:PutLifecycleConfiguration', arn(open.name))}>Delete rule</button>] }))} />
        <Form submit="Advance time" keep onSubmit={d => run(s => s3.ageBucket(s, open.name, num(d, 'days')))}><Field label="Days to advance this bucket" hint="Makes its objects older, so you can watch the rules work."><input name="days" type="number" defaultValue="30" /></Field></Form>
      </Panel>
      <Drawer title="Create lifecycle rule" open={!open.lifecycle?.length}>
        <Form submit="Create rule" onSubmit={d => run(s => s3.addLifecycleRule(s, open.name, { id: text(d, 'id'), prefix: text(d, 'prefix'), transitions: [1, 2].filter(n => text(d, 'to' + n)).map(n => ({ days: num(d, 'days' + n), to: text(d, 'to' + n) as s3.StorageClass })), expireDays: days(d, 'expire'), noncurrentDays: days(d, 'old') }), 's3:PutLifecycleConfiguration', arn(open.name))}>
          <Field label="Rule name"><input name="id" defaultValue="archive-logs" /></Field>
          <Field label="Prefix (optional)"><input name="prefix" placeholder="logs/" autoCapitalize="off" /></Field>
          {[1, 2].map(n => <div className="row" key={n}><Field label={`Transition ${n}`}><Options name={'to' + n} none="None" value={n === 1 ? 'STANDARD_IA' : 'GLACIER'} items={classes.slice(1)} /></Field><Field label={`After days (${n})`}><input name={'days' + n} type="number" defaultValue={n === 1 ? 30 : 90} /></Field></div>)}
          <Field label="Expire after days (optional)"><input name="expire" type="number" defaultValue="365" /></Field>
          <Field label="Delete old versions after days (optional)"><input name="old" type="number" /></Field>
        </Form>
      </Drawer>
      <Panel title="Replication" actions={open.replication && <><button onClick={() => perform('Existing objects are queued for replication.', s => s3.replicateExisting(s, open.name), 's3:CreateJob')}>Replicate existing objects</button><button onClick={() => perform('Replication rule deleted.', s => s3.setReplication(s, open.name, undefined), 's3:PutReplicationConfiguration', arn(open.name))}>Delete replication</button></>}>
        <p>{open.replication ? <>New objects{open.replication.prefix && ` under ${open.replication.prefix}`} are copied to <a href={'#/s3/' + open.replication.to}>{open.replication.to}</a>{open.replication.deleteMarkers ? ', with delete markers' : ', without delete markers'}. This is {(state.buckets.find(b => b.name === open.replication!.to)?.region ?? s3.REGIONS[0]) === (open.region ?? s3.REGIONS[0]) ? 'same-Region' : 'cross-Region'} replication.</> : 'No replication rule.'}</p>
        <Form submit="Save replication" onSubmit={d => run(s => s3.setReplication(s, open.name, { to: text(d, 'to'), prefix: text(d, 'prefix'), deleteMarkers: d.has('markers') }), 's3:PutReplicationConfiguration', arn(open.name))}>
          <Field label="Destination bucket" hint="Both buckets need versioning."><Options name="to" items={state.buckets.filter(b => b.name !== open.name).map(b => [b.name, `${b.name} · ${b.region ?? s3.REGIONS[0]}${b.versioning ? '' : ' · versioning off'}`])} /></Field>
          <Field label="Prefix (optional)"><input name="prefix" autoCapitalize="off" /></Field>
          <Check name="markers" label="Replicate delete markers" />
        </Form>
        <Note>Only objects uploaded after the rule are copied, and copies are not copied again to a third bucket. The replication role is assumed.</Note>
      </Panel>
      <Note>Events, access points, Object Lock, CORS, access logs, batch jobs and Storage Lens are in <a href="#/s3-features">S3 features</a>.</Note>
    </>
  )
}

function Visit({ state, open }: { state: State; open: s3.Bucket }) {
  const [url, setUrl] = useState(open.website ? s3.websiteUrl(open) : s3.objectUrl(open, open.objects.find(o => !o.deleted)?.key ?? 'hello.txt'))
  const [asked, setAsked] = useState<{ url: string; page: s3.Page } | null>(null)
  const page = asked?.page, html = page?.body !== undefined && /^\s*</.test(page.body)
  return (
    <Panel title="Open a URL as an anonymous visitor">
      <Form keep submit="Open URL" onSubmit={() => { try { setAsked({ url, page: s3.visit(state, url) }); return '' } catch (e) { setAsked(null); return (e as Error).message } }}><Field label="URL" hint="An object URL, website URL or presigned URL from this simulator. No AWS sign-in is sent."><textarea rows={3} spellCheck={false} value={url} onChange={e => setUrl(e.target.value)} /></Field></Form>
      {page && <div role="status"><Facts items={[['Response', <b className={page.status === 200 ? 'good' : 'bad'}>{page.status ? page.status + ' ' : ''}{page.code}</b>], ['Detail', page.detail]]} />
        {/* The sandbox attribute stops scripts, forms and links to the rest of the app. */}
        {page.body !== undefined && (html ? <iframe className="site" sandbox="" title="Website preview" srcDoc={page.body} /> : <pre className="code">{page.body}</pre>)}</div>}
      <Note>Nothing leaves your browser. These addresses do not exist on the real internet.</Note>
    </Panel>
  )
}
