// Cloudstep CloudShell. Only dispatch explicit simulated commands. No host execution.
(()=>{
const region='ap-south-1',home='/home/cloudshell-user',account='123456789012'
const root=document.createElement('div')
document.body.append(root)
const ui=root.attachShadow({mode:'open'})
ui.innerHTML=`<style>
:host{font:14px system-ui;color:#161d26}
*{box-sizing:border-box}button,select{font:inherit;cursor:pointer;border:1px solid #8796a5;background:white;color:#165997;border-radius:18px;padding:5px 11px;font-weight:600}
button:hover{background:#e4f2ff}button:focus-visible{outline:3px solid #169aff}
section{position:fixed;bottom:0;left:0;right:0;height:52vh;min-height:230px;max-height:100dvh;background:#fff;z-index:99999;box-shadow:0 -5px 25px #00142e45;display:flex;flex-direction:column}
[hidden]{display:none!important}header,nav,footer,.line{display:flex;align-items:center;gap:8px}header{padding:10px 16px;flex-wrap:wrap}strong{font-size:17px}small{color:#536475}header span{flex:1}
nav{background:#222f3e;color:#eee;overflow:auto;flex-shrink:0;gap:0}nav button{white-space:nowrap;color:white;background:none;border:0;border-radius:0;padding:9px 14px;font-size:13px}nav button.active,nav button:hover{background:#101621;box-shadow:inset 0 3px #ff9900}main{display:flex;flex:1;min-height:0}
article{flex:1;min-width:0;background:#101621;color:#e2e9f0;overflow:auto;padding:12px 16px;font:14px/1.5 Menlo,Consolas,monospace;cursor:text}
pre{font:inherit;white-space:pre-wrap;overflow-wrap:anywhere;margin:0}.prompt{color:#63dbba}.bad{color:#ff9987}.note{color:#91caff}
input{flex:1;min-width:40px;color:inherit;background:none;border:0;outline:none;font:inherit;caret-color:#ffad30;padding:0}
aside{background:#f6f8fa;width:320px;max-width:44%;padding:15px;overflow:auto;border-left:1px solid #ccd4db}aside button{text-align:left;display:block;width:100%;margin:6px 0;border-radius:6px;font:12px/1.45 monospace;overflow-wrap:anywhere;padding:8px}aside button.done{border-color:#188567;background:#e4fff4;color:#075540}
footer{padding:5px 14px;font-size:12px;flex-wrap:wrap}footer b{color:#087659}#drag{height:5px;cursor:ns-resize;touch-action:none;background:#cad5df}#drag:hover{background:#1684cc}
@media(max-width:680px){section{height:77dvh}header{padding:6px;gap:4px}header small{display:none}button,select{font-size:12px;padding:5px 7px}aside{position:absolute;right:0;max-width:88%;top:90px;bottom:36px}article{padding:10px;font-size:13px}}
</style>
<section hidden aria-label="CloudShell">
<div id="drag"></div>
<header><strong>CloudShell</strong><small>Asia Pacific (Mumbai)</small><span></span><select aria-label="Actions" id="actions"><option value="">Actions</option><option>Upload file</option><option>Download file</option><option>Restart session</option><option>Clear screen</option></select><input hidden type="file" id="upload"><button id="practice">Practice</button><button id="max" title="Toggle full screen" aria-label="Toggle full screen">⛶</button><button id="min" aria-label="Minimize CloudShell">—</button></header>
<nav></nav><main><article><div id="out" role="log"></div><div class="line"><span class="prompt"></span><input aria-label="CloudShell command" spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off"></div></article><aside hidden></aside></main>
<footer><b>● Connected</b>Local simulator · No live AWS calls · Home files and history saved in this browser</footer></section>`
const $s=q=>ui.querySelector(q),panel=$s('section'),term=$s('article'),out=$s('#out'),cmd=$s('.line input'),side=$s('aside'),nav=$s('nav')
const fresh=()=>({cwd:home,env:{HOME:home,USER:'cloudshell-user',AWS_REGION:region,AWS_DEFAULT_REGION:region},lines:[['Welcome to CloudShell · Cloudstep training account\nType help for commands or choose Practice for a guided lab. Use sample data only.','note']],code:0})
let sessions=[fresh()],t=sessions[0],index=0,draft='',changed=false
const db=()=>S.shell13??={files:{},dirs:[home],history:[],done:[]}
const fail=m=>{throw Error(m)},check=(b,m)=>{if(!b)fail(m)}
const path=s=>{let a=[];for(let p of (s.startsWith('/')?s:s==='~'||s.startsWith('~/')?home+s.slice(1):t.cwd+'/'+s).split('/'))if(p==='..')a.pop();else if(p&&p!=='.')a.push(p);let k='/'+a.join('/');check(k===home||k.startsWith(home+'/'),'Simulator file access is limited to '+home);return k}
const dir=k=>db().dirs.includes(k),parent=k=>k.slice(0,k.lastIndexOf('/')),name=k=>k.split('/').pop(),read=k=>{check(Object.hasOwn(db().files,k),'No such file: '+k);return db().files[k]}
function write(k,v,append=false){
check(dir(parent(k))&&!dir(k),'Missing parent directory or invalid file: '+k)
let f={...db().files,[k]:(append?db().files[k]||'':'')+v}
check(JSON.stringify(f).length<500000,'Training home limit reached (500 KB). Remove unused files.')
db().files=f
}
const prefix=()=>t.cwd.replace(home,'~')+' $'
function say(text,cls=''){if(text!==undefined&&text!=='')t.lines.push([String(text).slice(0,50000),cls]);t.lines=t.lines.slice(-150)}
function paint(){
out.replaceChildren()
for(let [text,cls] of t.lines){let el=document.createElement('pre');el.textContent=text.replace(/\n$/,'');el.className=cls;out.append(el)}
$s('.prompt').textContent=prefix()
term.scrollTop=term.scrollHeight
}
function button(container,label,fn,cls=''){let b=document.createElement('button');b.textContent=label;b.onclick=fn;b.className=cls;container.append(b)}
function switchTo(session){
t=session;cmd.value='';index=db().history.length;nav.replaceChildren()
for(let [i,s] of sessions.entries()){
button(nav,region+' · Bash '+(i+1),()=>switchTo(s),s===t?'active':'')
if(sessions.length>1)button(nav,'×',()=>{sessions.splice(i,1);switchTo(s===t?sessions[0]:t)})
}
if(sessions.length<5)button(nav,'＋ New tab',()=>{sessions.push(fresh());switchTo(sessions.at(-1))})
paint();cmd.focus()
}
function open(){panel.hidden=false;switchTo(t)}
window.openCloudShell=open
$s('#min').onclick=()=>{panel.hidden=true;if(changed&&page===4&&!editing&&!document.querySelector('#stationForm, #svcForm, #launchForm')){draw();changed=false}}
$s('#max').onclick=()=>{panel.style.height=panel.style.height==='100dvh'?'':'100dvh';cmd.focus()}
let drag=$s('#drag')
drag.onpointerdown=e=>drag.setPointerCapture(e.pointerId)
drag.onpointermove=e=>{if(drag.hasPointerCapture(e.pointerId))panel.style.height=(innerHeight-e.clientY)+'px'}
term.onclick=()=>{if(!window.getSelection()?.toString())cmd.focus()}
const labs={
'Store a file in S3':['aws sts get-caller-identity','export BUCKET=cloudstep-practice-42','aws s3 mb s3://$BUCKET','echo "hello from CloudShell" > hello.txt','aws s3 cp hello.txt s3://$BUCKET/hello.txt','aws s3 ls s3://$BUCKET','aws s3 cp s3://$BUCKET/hello.txt -'],
'Build a network':['aws ec2 create-vpc --cidr-block 10.45.0.0/16','export VPC=$(aws ec2 describe-vpcs --query "Vpcs[-1].VpcId" --output text)','aws ec2 create-subnet --vpc-id $VPC --cidr-block 10.45.1.0/24','aws ec2 create-security-group --group-name web --description web --vpc-id $VPC','aws ec2 describe-subnets --output table'],
'Launch Linux after networking':['export SUBNET=$(aws ec2 describe-subnets --query "Subnets[-1].SubnetId" --output text)','export SG=$(aws ec2 describe-security-groups --query "SecurityGroups[-1].GroupId" --output text)','aws ec2 authorize-security-group-ingress --group-id $SG --protocol tcp --port 22 --cidr 203.0.113.10/32','aws ec2 create-key-pair --key-name demo-key','aws ec2 run-instances --image-id ami-lab-linux --instance-type t3.micro --key-name demo-key --subnet-id $SUBNET --security-group-ids $SG','aws ec2 describe-instances --output table'],
'Investigate access':['aws iam list-roles','aws ec2 describe-instances --query "Reservations[].Instances[].InstanceId" --output text','aws s3api list-buckets --query "Buckets[].Name" --output text','aws configure list']}
function guide(){
let lab=side.querySelector('select')?.value||Object.keys(labs)[0]
side.innerHTML='<strong>CloudShell practice</strong><p>Choose a command, then press Enter. Green marks a successful run.</p>'
let sel=document.createElement('select')
for(let l of Object.keys(labs))sel.add(new Option(l,l))
sel.value=lab;sel.onchange=guide;side.append(sel)
if(lab.startsWith('Launch')){let hint=document.createElement('p');hint.textContent='Complete Build a network first. This uses the latest subnet and security group. ami-lab-linux is a simulator image.';side.append(hint)}
for(let line of labs[lab])button(side,line,()=>{cmd.value=line;cmd.focus()},db().done.includes(line)?'done':'')
button(side,'Reset checkmarks',()=>{db().done=[];save();guide()})
}
$s('#practice').onclick=()=>{side.hidden=!side.hidden;guide()}
$s('#actions').onchange=e=>{
let op=e.target.value;e.target.value=''
if(op==='Upload file')$s('#upload').click()
if(op==='Download file'){
let n=prompt('File path in CloudShell home');if(n)try{let k=path(n),a=document.createElement('a');a.download=name(k);a.href=URL.createObjectURL(new Blob([read(k)],{type:'text/plain'}));a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000)}catch(e){say(e.message,'bad')}
}
if(op==='Restart session'){let s=fresh();sessions[sessions.indexOf(t)]=s;switchTo(s)}
if(op==='Clear screen')t.lines=[]
paint();cmd.focus()
}
$s('#upload').onchange=async e=>{
let f=e.target.files[0];e.target.value='';if(!f)return
try{check(f.size<=200000,'Use a text file under 200 KB');let k=path(f.name),v=await f.text();check(!v.includes('\0'),'Text files only');if(!Object.hasOwn(db().files,k)||confirm('Replace '+k+'?')){write(k,v);save();say('Uploaded '+k)}}catch(e){say(e.message,'bad')}paint();cmd.focus()
}
const services={
sts:'get-caller-identity',configure:'list get',s3:'ls mb cp rm rb',s3api:'list-buckets create-bucket head-bucket list-objects-v2 get-bucket-versioning put-bucket-versioning put-object get-object head-object',
ec2:'describe-instances describe-vpcs describe-subnets describe-security-groups describe-key-pairs describe-volumes describe-regions create-vpc create-subnet create-security-group authorize-security-group-ingress start-instances stop-instances reboot-instances terminate-instances run-instances create-key-pair',
iam:'list-roles list-users list-groups get-role',lambda:'list-functions',sqs:'list-queues',sns:'list-topics',rds:'describe-db-instances',dynamodb:'list-tables',cloudformation:'list-stacks',cloudwatch:'describe-alarms',ecs:'list-clusters',eks:'list-clusters'}
const builtins='help clear pwd ls cd mkdir touch cat echo rm cp mv whoami date env export unset history head tail grep wc aws'.split(' ')
const help='Cloudstep Bash simulation · ap-south-1\n'+builtins.join(' ')+'\nUse aws help or aws <service> help. Tab completes commands and local paths.\nSupports quotes, $variables, simple $(commands), >, >> and pipes.\n↑ ↓ history · Ctrl+C cancel · Ctrl+L clear. Home is shared between tabs.\nNo network, real credentials, package installs or native programs.'
function change(msg){changed=true;log('CloudShell · '+msg)}
function project(obj,q){
if(!q)return obj
let go=(v,steps)=>{
if(!steps.length)return v
let [x,...rest]=steps
if(x==='[]'||x==='[*]')return (Array.isArray(v)?v:[]).flatMap(y=>[go(y,rest)].flat()).filter(y=>y!=null)
return go(x.startsWith('[')?v?.at?.(+x.slice(1,-1)):v?.[x],rest)}
check(/^[\w.\[\]*-]+$/.test(q),'Supported --query syntax: field names, [] projections and numeric indexes.')
return go(obj,q.match(/[\w]+|\[(?:\*|-?\d+)?\]/g)||[])??null
}
function format(obj,mode){
if(mode==='json')return JSON.stringify(obj,null,4)
let rows=Array.isArray(obj)?obj:[obj]
if(mode==='table'&&rows.length===1&&Array.isArray(Object.values(rows[0]||{})[0]))rows=Object.values(rows[0])[0]
let result=rows.map(r=>typeof r==='object'&&r?Object.values(r).map(v=>typeof v==='object'?JSON.stringify(v):String(v)):[String(r)])
if(mode==='table'&&rows[0]&&typeof rows[0]==='object')result.unshift(Object.keys(rows[0]))
return result.map(r=>r.join(mode==='table'?'  |  ':'\t')).join('\n')
}
function aws(args){
if(args.includes('--version'))return 'aws-cli/2 (Cloudstep simulator)'
let opts=new Map(),pos=[]
for(let i=0;i<args.length;i++){
let k=args[i];if(k==='--help'){pos.push('help');continue}if(k==='--no-cli-pager')continue
if(k.startsWith('--')){let [flag,...value]=k.slice(2).split('=');check(value.length||i+1<args.length&&!args[i+1].startsWith('--'),'Expected argument for '+k);opts.set(flag,value.length?value.join('='):args[++i])}
else pos.push(k)
}
let [svc,op,x,y]=pos,opt=k=>opts.get(k),req=k=>opt(k)||fail('Missing required parameter --'+k)
if(!svc||svc==='help'||svc==='--help')return 'AWS CLI · supported services\n'+Object.keys(services).join('  ')+'\nTry aws ec2 help'
check(Object.hasOwn(services,svc),'Unsupported service. Run aws help.')
const flags={'create-vpc':'cidr-block tag-specifications','create-subnet':'vpc-id cidr-block availability-zone tag-specifications','create-security-group':'group-name description vpc-id','authorize-security-group-ingress':'group-id protocol port cidr','create-key-pair':'key-name','run-instances':'image-id subnet-id security-group-ids key-name instance-type count tag-specifications','start-instances':'instance-ids','stop-instances':'instance-ids','reboot-instances':'instance-ids','terminate-instances':'instance-ids','describe-instances':'instance-ids','describe-vpcs':'vpc-ids','describe-subnets':'subnet-ids','describe-security-groups':'group-ids','get-role':'role-name','head-bucket':'bucket','list-objects-v2':'bucket prefix','create-bucket':'bucket create-bucket-configuration','get-bucket-versioning':'bucket','put-bucket-versioning':'bucket versioning-configuration','get-object':'bucket key','head-object':'bucket key','put-object':'bucket key body'}
if(x==='help'&&Object.hasOwn(flags,op))return 'Training flags for '+op+': '+flags[op].split(' ').map(f=>'--'+f).join(' ')+(op==='run-instances'?'\nUse --image-id ami-lab-linux, one subnet and one security group.':'')
if(!op||op==='help'||x==='help')return 'aws '+svc+' <operation>\n'+services[svc].split(' ').join('\n')
check(services[svc].split(' ').includes(op),'Unsupported operation. Try aws '+svc+' help')
let validFlags=('region output query '+(flags[op]||'')).split(' ')
for(let k of opts.keys())check(validFlags.includes(k),'Unsupported option --'+k+'. Try aws '+svc+' '+op+' help')
check(pos.length<=(svc==='s3'&&op==='cp'?4:svc==='s3'||svc==='configure'||op==='get-object'?3:2),'Unexpected arguments. Supply a single resource per operation.')
if(opt('create-bucket-configuration'))check(opt('create-bucket-configuration')==='LocationConstraint='+region,'Choose LocationConstraint='+region)
check(!opt('region')||opt('region')===region,'Only ap-south-1 is simulated.')
let mode=opt('output')||'json';check(['json','text','table'].includes(mode),'Choose json, text or table.')
let obj,resource=(kind,id)=>find(kind,id)||fail('Resource not found: '+id),error=(code,msg)=>fail('An error occurred ('+code+') when calling '+op+': '+msg)
let bucket=n=>C.b.find(b=>b.name===n)||error('NoSuchBucket','Check the bucket name or use aws s3 ls')
function uri(v){let m=v?.match(/^s3:\/\/([^/]+)\/?(.*)$/);check(m,'Expected s3://bucket/key');return [m[1],m[2]]}
function makeBucket(n){
check(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(n),'Use 3–63 lowercase letters, digits or hyphens.')
if(C.b.some(b=>b.name===n))error('BucketAlreadyOwnedByYou','Choose another lab name or use the existing bucket.')
add('b',{name:n,objects:[],version:'Disabled',enc:'SSE-S3'});change('CreateBucket '+n)
}
let size=o=>new TextEncoder().encode(o.versions[0]).length
function object(b,k){return b.objects.find(o=>o.name===k)||error('NoSuchKey','Use aws s3 ls s3://'+b.name+' to check the exact key.')}
function put(b,k,v){check(k&&v.length<=200000,'Supply a key and up to 200 KB of text');putText(b.id,k,v);uploadRules11(b,k,v);change('PutObject '+k)}
if(svc==='sts')obj={UserId:'CLOUDSTEPUSER',Account:account,Arn:'arn:aws:iam::'+account+':user/cloudshell-user'}
else if(svc==='configure')return op==='list'?'Name       Value           Type\nprofile    default         simulated\nregion     ap-south-1      env':x==='region'?region:fail('Only region is configured')
else if(svc==='s3'){
if(op==='ls'&&x&&!x.startsWith('s3://'))x='s3://'+x
if(op==='ls'&&!x)return C.b.map(b=>b.name).join('\n')
if(op==='cp'){
check(x&&y&&(x.startsWith('s3://')||y.startsWith('s3://')),'Usage: aws s3 cp local-file s3://bucket/key (or reverse)')
let src=x.startsWith('s3://'),dest=y.startsWith('s3://'),[sn,sk]=src?uri(x):['',x],v=src?object(bucket(sn),sk).versions[0]:read(path(x))
if(y==='-')return v
if(dest){let [dn,dk]=uri(y);put(bucket(dn),!dk||dk.endsWith('/')?dk+name(sk):dk,v)}
else write(dir(path(y))?path(y+'/'+name(sk)):path(y),v)
return (src?dest?'copy':'download':'upload')+': '+x+' to '+y
}
let [n,k]=uri(x)
if(op==='mb'){check(!k,'Bucket name only');makeBucket(n);return 'make_bucket: '+n}
let b=bucket(n)
if(op==='ls')return b.objects.filter(o=>o.name.startsWith(k)).map(o=>String(size(o)).padStart(10)+' '+o.name).join('\n')
if(op==='rm'){let o=object(b,k);check(o.versions.length===1&&b.version!=='Enabled','Use the S3 console to manage versioned objects.');if(!confirm('Delete simulated object '+x+'?'))fail('Cancelled');b.objects.splice(b.objects.indexOf(o),1);change('DeleteObject '+k);return 'delete: '+x}
check(!k&&!b.objects.length&&!C.r.some(r=>r.bucket===b.id)&&!linked(b.id).length,'Bucket must be empty and detached.')
if(!confirm('Remove empty simulated bucket '+n+'?'))fail('Cancelled')
C.b.splice(C.b.indexOf(b),1);change('DeleteBucket '+n);return 'remove_bucket: '+n
}else if(svc==='s3api'){
if(op==='list-buckets')obj={Buckets:C.b.map(b=>({Name:b.name}))}
else if(op==='create-bucket'){makeBucket(req('bucket'));obj={Location:'/'+opt('bucket')}}
else{
let b=bucket(req('bucket'))
if(op==='head-bucket')return ''
if(op==='list-objects-v2'){let Contents=b.objects.filter(o=>o.name.startsWith(opt('prefix')||'')).map(o=>({Key:o.name,Size:size(o)}));obj={Contents,KeyCount:Contents.length,Name:b.name}}
else if(op==='get-bucket-versioning')obj=b.version==='Enabled'?{Status:'Enabled'}:{}
else if(op==='put-bucket-versioning'){check(req('versioning-configuration')==='Status=Enabled','Use Status=Enabled');b.version='Enabled';change('Enable versioning '+b.name);return ''}
else if(op==='put-object'){put(b,req('key'),opt('body')?read(path(opt('body'))):'');return ''}
else {let o=object(b,req('key'));if(op==='get-object'){check(x,'Provide an output filename');write(path(x),o.versions[0])}obj={ContentLength:size(o),ServerSideEncryption:'AES256'}}
}
}else if(svc==='ec2'){
let tags=y=>[{Key:'Name',Value:y.name}],vpc=v=>({VpcId:v.id,CidrBlock:v.cidr,State:'available',Tags:tags(v)}),sub=s=>({SubnetId:s.id,VpcId:s.vpc,AvailabilityZone:s.az,CidrBlock:s.cidr,Tags:tags(s)}),instance=e=>({InstanceId:e.id,InstanceType:e.size,State:{Name:e.state.toLowerCase()},PrivateIpAddress:e.privateIP,SubnetId:e.sub,VpcId:find('s',e.sub)?.vpc,Tags:tags(e)})
let list=(k,flag)=>opt(flag)?[resource(k,opt(flag))]:C[k],label=(opt('tag-specifications')||'').match(/Key=Name,Value=([\w.-]+)/)?.[1]||'shell-'+(C.seq+1)
switch(op){
case 'describe-regions':obj={Regions:[{RegionName:region}]};break
case 'describe-vpcs':obj={Vpcs:list('v','vpc-ids').map(vpc)};break
case 'describe-subnets':obj={Subnets:list('s','subnet-ids').map(sub)};break
case 'describe-instances':obj={Reservations:list('e','instance-ids').map(e=>({Instances:[instance(e)]}))};break
case 'describe-security-groups':obj={SecurityGroups:list('g','group-ids').map(g=>({GroupId:g.id,GroupName:g.name,VpcId:g.vpc,IpPermissions:g.rules.map(r=>({IpProtocol:'tcp',FromPort:+r.port,ToPort:+r.port,IpRanges:[{CidrIp:r.src}]}))}))};break
case 'describe-key-pairs':obj={KeyPairs:A.keys.map(k=>({KeyName:k.name,KeyPairId:k.id}))};break
case 'describe-volumes':obj={Volumes:A.disks.map(y=>({VolumeId:y.id,Size:y.gib,AvailabilityZone:y.az,State:y.owner?'in-use':'available'}))};break
case 'create-vpc':{let c=req('cidr-block'),a=cidr(c);check(a&&a[2]>=16&&a[2]<=28,'InvalidVpc.Range · choose an aligned /16 to /28');obj={Vpc:vpc(add('v',{name:label,cidr:c,igw:false,endpoint:false}))};break}
case 'create-subnet':{let v=resource('v',req('vpc-id')),c=req('cidr-block'),a=cidr(c),az=opt('availability-zone')||region+'a'
check(a&&inside(c,v.cidr)&&a[2]<=28,'InvalidSubnet.Range · choose an aligned range within '+v.cidr)
check(/^ap-south-1[abc]$/.test(az),'Unknown availability zone')
check(!C.s.some(s=>s.vpc===v.id&&cidr(s.cidr)[0]<=a[1]&&cidr(s.cidr)[1]>=a[0]),'InvalidSubnet.Conflict · choose an unused range')
obj={Subnet:sub(add('s',{name:label,vpc:v.id,cidr:c,az,route:'Local only'}))};break}
case 'create-key-pair':{let name=req('key-name');check(/^[\w.-]+$/.test(name)&&!A.keys.some(k=>k.name===name),'Choose a unique key name');let k={id:'key-'+(++C.seq),name,algo:'RSA',format:'pem'};A.keys.push(k);obj={KeyName:name,KeyPairId:k.id,KeyMaterial:'SIMULATED KEY ONLY'};break}
case 'create-security-group':{let v=resource('v',req('vpc-id')),name=req('group-name');req('description');check(!C.g.some(g=>g.vpc===v.id&&g.name===name),'Group already exists in this VPC');obj={GroupId:add('g',{name,vpc:v.id,rules:[]}).id};break}
case 'authorize-security-group-ingress':{let g=resource('g',req('group-id')),port=req('port'),src=req('cidr');check(req('protocol')==='tcp'&&/^\d+$/.test(port)&&+port>0&&port<=65535&&cidr(src),'Provide TCP, one valid port and an aligned CIDR');check(!g.rules.some(x=>x.port===port&&x.src===src),'Duplicate rule');g.rules.push({port,src});obj={Return:true};break}
case 'start-instances':case 'stop-instances':case 'reboot-instances':case 'terminate-instances':{let e=resource('e',req('instance-ids')),old=e.state,verb=op.split('-')[0],problem=window.ec2Act(e,verb);check(!problem,problem);obj=verb==='reboot'?{}:{[{start:'StartingInstances',stop:'StoppingInstances',terminate:'TerminatingInstances'}[verb]]:[{InstanceId:e.id,PreviousState:{Name:old.toLowerCase()},CurrentState:{Name:e.state.toLowerCase()}}]};break}
case 'run-instances':{
let s=resource('s',req('subnet-id')),g=resource('g',req('security-group-ids')),key=A.keys.find(k=>k.name===opt('key-name')),image=req('image-id')
check(!opt('instance-type')||sizes.some(z=>z[0]===opt('instance-type')&&z[3]==='x86_64'),'InvalidParameterValue · use '+sizes.filter(z=>z[3]==='x86_64').map(z=>z[0]).join(', '))
check(g.vpc===s.vpc,'Security group and subnet must share a VPC')
check(!opt('key-name')||key,'Unknown key. Use aws ec2 create-key-pair --key-name demo')
check(image==='ami-lab-linux'&&(!opt('count')||opt('count')==='1'),'This exercise supports --image-id ami-lab-linux and one instance per launch')
let [n,end]=cidr(s.cidr),ip
for(n+=4;n<end;n++){let test=[24,16,8,0].map(j=>(n>>>j)&255).join('.');if(!C.e.some(e=>e.sub===s.id&&e.privateIP===test)){ip=test;break}}
check(ip,'Subnet exhausted')
let e=add('e',{name:label,ami:images[0][1],arch:'x86_64',size:opt('instance-type')||'t3.micro',sub:s.id,group:g.id,pub:'Disabled',role:'',http:'Stopped',state:'Running',tags:[],key:key?.id||'',login:'ec2-user',privateIP:ip,protect:'Disabled',monitor:'Disabled',metadata:'Required',userData:''})
A.disks.push({id:'vol-'+(++C.seq),owner:e.id,root:true,gib:8,type:'gp3',enc:'Enabled',az:s.az,iops:3000,keep:false});window.ec2Pending(e);obj={Instances:[instance(e)]};break}
}
if(!op.startsWith('describe'))change(op)
}else if(svc==='iam'){
let role=r=>({RoleName:r.name,RoleId:r.id,Arn:'arn:aws:iam::'+account+':role/'+r.name})
if(op==='list-roles')obj={Roles:C.r.map(role)}
if(op==='get-role'){let r=C.r.find(y=>y.name===req('role-name'));check(r,'NoSuchEntity · role not found');obj={Role:role(r)}}
if(op==='list-users')obj={Users:A.principals.map(y=>({UserName:y.name,UserId:y.id}))}
if(op==='list-groups')obj={Groups:A.teams.map(y=>({GroupName:y.name,GroupId:y.id}))}
}else{
let [kind,collection,prop]=({lambda:['Lambda','Functions','FunctionName'],sqs:['SQS','QueueUrls'],sns:['SNS','Topics','TopicArn'],rds:['RDS','DBInstances','DBInstanceIdentifier'],dynamodb:['DynamoDB','TableNames'],cloudformation:['CloudFormation','StackSummaries','StackName'],cloudwatch:['CloudWatch','MetricAlarms','AlarmName'],ecs:['ECS','clusterArns'],eks:['EKS','clusters']})[svc]
let records=A.extra.filter(r=>r.kind===kind||r.kind.startsWith(kind+' '))
obj={[collection]:records.map(r=>{let v=svc==='sqs'?'https://sqs.'+region+'.amazonaws.com/'+account+'/'+r.name:svc==='sns'||svc==='ecs'?'arn:aws:'+svc+':'+region+':'+account+':'+(svc==='ecs'?'cluster/':'')+r.name:r.name;return prop?{[prop]:v}:v})}
}
return format(project(obj,opt('query')),mode)
}
function tokenize(line,depth){
let list=[],word='',quote='',active=false
function flush(){if(active)list.push({word});word='';active=false}
for(let i=0;i<line.length;i++){
let c=line[i]
if(quote&&c===quote){quote='';continue}
if(!quote&&['"',"'"].includes(c)){quote=c;active=true;continue}
if(!quote&&/\s/.test(c)){flush();continue}
if(!quote&&'|>;'.includes(c)){flush();if(c==='>'&&line[i+1]==='>'){c='>>';i++}list.push({op:c});continue}
if(quote!=="'"&&c==='\\'&&i<line.length-1)c=line[++i]
else if(quote!=="'"&&c==='$'){
if(line[i+1]==='('){let end=line.indexOf(')',i+2);check(end>=0&&depth<2,'Invalid command substitution');c=execute(line.slice(i+2,end),depth+1).trim();i=end}
else{let match=line.slice(i+1).match(/^\{(\w+)\}|^(\w+|\?)/);if(match){let k=match[1]||match[2];c=k==='?'?String(t.code):Object.hasOwn(t.env,k)?t.env[k]:'';i+=match[0].length}}
}
word+=c;active=true
}
check(!quote,'Unclosed quote');flush();return list
}
function shell(args,input){
let [op,...a]=args,x=a[0],y=a[1],lines=s=>s.replace(/\n$/,'').split('\n')
if(!op)return ''
if(op==='aws')return aws(a)
if(op==='help')return help
if(op==='clear'){t.lines=[];return ''}
if(op==='history')return db().history.map((v,j)=>'  '+(j+1)+'  '+v).join('\n')
if(op==='echo')return (x==='-n'?a.slice(1):a).join(' ')+(x==='-n'?'':'\n')
if(op==='date')return new Date().toString()
if(op==='whoami')return t.env.USER
if(op==='pwd')return t.cwd
if(op==='env')return Object.entries(t.env).map(([k,v])=>k+'='+v).join('\n')
if(op==='unset'){delete t.env[x];return ''}
if(op==='export'||op.includes('=')){for(let pair of op==='export'?a:args){let i=pair.indexOf('='),k=pair.slice(0,i);check(i>0&&/^[A-Za-z_]\w*$/.test(k)&&k!=='__proto__','Use NAME=value');t.env[k]=pair.slice(i+1)}return ''}
if(op==='cd'){let k=path(x||home);check(dir(k),'No such directory');t.cwd=k;return ''}
if(op==='mkdir'){let k=path(x==='-p'?y||'':x||'');check(k!==home,'Supply a directory name');if(x==='-p'){let dirs=[];while(!dir(k)){dirs.unshift(k);k=parent(k)}for(let v of dirs){check(!Object.hasOwn(db().files,v),'File exists');db().dirs.push(v)}}else{check(dir(parent(k))&&!dir(k)&&!Object.hasOwn(db().files,k),'Path exists or missing parent');db().dirs.push(k)}return ''}
if(op==='ls'){
let k=path(a.find(v=>!v.startsWith('-'))||'.')
if(!dir(k)){read(k);return name(k)}
return [...db().dirs,...Object.keys(db().files)].filter(v=>parent(v)===k).sort().map(v=>name(v)+(dir(v)?'/':'')).join('\n')
}
if(op==='cat')return a.length?a.map(s=>read(path(s))).join(''):input
if(op==='touch'){check(x,'Specify a filename');for(let n of a)write(path(n),'',true);return ''}
if(op==='rm'){check(a.length===1&&!x.startsWith('-'),'Use rm filename for one local file');let k=path(x);read(k);delete db().files[k];return ''}
if(['cp','mv'].includes(op)){check(x&&y,'Supply source and destination');let k=path(x),dest=dir(path(y))?path(y+'/'+name(k)):path(y);check(dest!==k,'Same file');write(dest,read(k));if(op==='mv')delete db().files[k];return ''}
if(op==='grep'){let p=x==='-i'?y:x;check(p,'Supply a search term');let file=a[x==='-i'?2:1],s=file?read(path(file)):input;return lines(s).filter(l=>x==='-i'?l.toLowerCase().includes(p.toLowerCase()):l.includes(p)).join('\n')}
if(op==='wc'){let s=y?read(path(y)):input;return String(x==='-l'?(s?lines(s).length:0):s.split(/\s+/).filter(Boolean).length)}
if(['head','tail'].includes(op)){let f=x==='-n'?a[2]:x,n=x==='-n'?+y:10,l=lines(f?read(path(f)):input);return (op==='head'?l.slice(0,n):l.slice(-n)).join('\n')}
fail('bash: '+op+': command not available in Cloudstep. Type help.')
}
function execute(line,depth=0){
let tokens=tokenize(line,depth),a=[],input='',result=[]
for(let i=0;i<=tokens.length;i++){
let token=tokens[i]
if(token&&!token.op){a.push(token.word);continue}
let val=shell(a,input);a=[];input=''
if(token?.op==='|'){input=val;continue}
if(token?.op?.startsWith('>')){let dest=tokens[++i]?.word;check(dest,'Missing redirect destination');write(path(dest),val+(val&&!val.endsWith('\n')?'\n':''),token.op==='>>');continue}
if(val)result.push(val)
}
return result.join('\n')
}
function submit(){
let line=cmd.value.trim();cmd.value='';draft=''
if(!line)return
say(prefix()+' '+line,'prompt')
if(/(aws_secret_access_key|aws_access_key_id|aws_session_token|aws configure set|AKIA[A-Z0-9]{16})/i.test(line)){t.lines.pop();say('Use sample data only. No credentials are required.','bad');paint();return}
let d=db();d.history.push(line);d.history=d.history.slice(-150);index=d.history.length
try{say(execute(line));t.code=0;if(Object.values(labs).flat().includes(line)&&!d.done.includes(line))d.done.push(line)}catch(e){t.code=1;say(e.message,'bad')}
save();if(!side.hidden)guide();paint()
}
cmd.onkeydown=e=>{
e.stopPropagation()
if(e.key==='Enter'){e.preventDefault();submit()}
if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();let h=db().history;if(index===h.length)draft=cmd.value;index=Math.max(0,Math.min(h.length,index+(e.key==='ArrowUp'?-1:1)));cmd.value=h[index]??draft}
if(e.ctrlKey&&e.key==='l'){e.preventDefault();t.lines=[];paint()}
if(e.ctrlKey&&e.key==='c'&&!window.getSelection()?.toString()){e.preventDefault();say(prefix()+' '+cmd.value+'^C');cmd.value='';t.code=130;paint()}
if(e.key==='Tab'){
e.preventDefault();let parts=cmd.value.split(/\s+/),p=parts.pop(),choices=!parts.length?builtins:parts[0]==='aws'&&parts.length===1?Object.keys(services):parts[0]==='aws'&&parts.length===2&&Object.hasOwn(services,parts[1])?services[parts[1]].split(' '):p.startsWith('s3:')?C.b.map(b=>'s3://'+b.name+'/'):[...db().dirs,...Object.keys(db().files)].filter(x=>parent(x)===t.cwd).map(name)
let hit=choices.filter(k=>k.startsWith(p));if(hit.length===1)cmd.value=cmd.value.slice(0,cmd.value.length-p.length)+hit[0]+(hit[0].endsWith('/')?'':' ');else if(hit.length){say(hit.join('  '),'note');paint()}
}
}
})()
