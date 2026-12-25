// Live EC2 behaviour: instance lifecycle, AWS-style instance screen, and Back/refresh support.
// Simulation only. Loaded after the main script, before CloudShell.
(()=>{
const DELAY={pending:8000,checks:12000,stopping:8000,shutting:8000,rebooting:6000,keepTerminated:300000}
A.terminated??=[]
let selectedId='',tab='Details',query=''
const gone=()=>A.terminated
const anyInstance=id=>find('e',id)||gone().find(e=>e.id===id)

// Longer, AWS-shaped IDs for new resources
const oldAdd=add
add=function(kind,obj){
 const o=oldAdd(kind,obj)
 const prefix={v:'vpc',s:'subnet',g:'sg',e:'i'}[kind]
 if(prefix)o.id=prefix+'-0'+[...Array(16)].map(()=>Math.floor(Math.random()*16).toString(16)).join('')
 return o
}
const publicIp=e=>e.pub==='Enabled'&&e.state==='Running'?(e.publicIP??='198.51.100.'+(1+parseInt(e.id.slice(-4),16)%250)):''

function setState(e,state,ms,next){e.state=state;e.until=Date.now()+ms;e.next=next}
function pending(e){setState(e,'Pending',DELAY.pending,'Running');delete e.publicIP;delete e.checksAt}

// Returns an error message, or '' when the request was accepted
function act(e,action){
 if(action==='start'){if(e.state!=='Stopped')return 'IncorrectInstanceState · Only a stopped instance can be started.';pending(e)}
 else if(action==='stop'){if(e.state!=='Running')return 'IncorrectInstanceState · Only a running instance can be stopped.';setState(e,'Stopping',DELAY.stopping,'Stopped');delete e.publicIP}
 else if(action==='reboot'){if(e.state!=='Running')return 'IncorrectInstanceState · Only a running instance can be rebooted.';setState(e,'Rebooting',DELAY.rebooting,'Running')}
 else if(action==='terminate'){
  if(e.state==='Shutting-down'||e.state==='Terminated')return 'IncorrectInstanceState · This instance is already terminating.'
  if(e.protect==='On')return 'OperationNotPermitted · Turn off termination protection first.'
  if(linked(e.id).length)return 'DependencyViolation · Detach this instance from its application first.'
  setState(e,'Shutting-down',DELAY.shutting,'Terminated');delete e.publicIP
 }
 log(action[0].toUpperCase()+action.slice(1)+' requested · '+e.id)
 return ''
}

function finish(e){
 const was=e.state
 e.state=e.next;delete e.until;delete e.next
 if(e.state==='Running'&&was==='Pending')e.checksAt=Date.now()+DELAY.checks
 if(e.state==='Terminated'){
  A.disks=A.disks.filter(d=>d.owner!==e.id||d.keep)
  for(const d of A.disks)if(d.owner===e.id){d.owner='';d.root=false}
  C.e=C.e.filter(x=>x.id!==e.id)
  e.goneAt=Date.now();gone().push(e)
 }
 log('Instance '+e.id+' is now '+e.state.toLowerCase())
}

function checks(e){
 if(e.state!=='Running')return '–'
 return e.checksAt&&Date.now()<e.checksAt?'<span class="st wait">◔ Initializing</span>':'<span class="st ok">✔ 3/3 checks passed</span>'
}
function badge(e){
 const cls=e.state==='Running'?'ok':e.state==='Stopped'||e.state==='Terminated'?'off':'wait'
 const icon={ok:'✔',off:'⊖',wait:'◔'}[cls]
 return '<span class="st '+cls+'">'+icon+' '+esc(e.state)+'</span>'
}

function visible(){
 const q=query.toLowerCase()
 return [...C.e,...gone()].filter(e=>[e.name,e.id,e.state,e.size].join(' ').toLowerCase().includes(q))
}
function table(){
 const list=visible()
 if(!list.length)return '<p class="muted center">No instances match. Choose Launch instances to create one.</p>'
 return '<div class="scroll"><table class="ec2t"><thead><tr>'+['','Name','Instance ID','Instance state','Instance type','Status check','Availability Zone','Public IPv4 address','Private IPv4 address'].map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+list.map(e=>
 '<tr class="'+(e.id===selectedId?'sel':'')+'" onclick="ec2Select('+quote(e.id)+')"><td><input type="radio" name="ec2pick" aria-label="Select '+esc(e.name)+'" '+(e.id===selectedId?'checked':'')+'></td><td>'+esc(e.name)+'</td><td><a>'+esc(e.id)+'</a></td><td>'+badge(e)+'</td><td>'+esc(e.size)+'</td><td>'+checks(e)+'</td><td>'+esc(find('s',e.sub)?.az||'–')+'</td><td>'+esc(publicIp(e)||'–')+'</td><td>'+esc(e.state==='Terminated'?'–':e.privateIP||'–')+'</td></tr>').join('')+'</tbody></table></div>'
}

function graph(e,title,unit,scale){
 if(e.state!=='Running')return '<div class="chart"><b>'+title+'</b><p class="muted">No data. The instance is not running.</p></div>'
 const now=Math.floor(Date.now()/5000),seed=parseInt(e.id.slice(-3),16)||1
 const points=[...Array(30)].map((_,i)=>{const n=now-29+i;return Math.max(.03,.3+.17*Math.sin((n+seed)/4)+.1*Math.sin((n*3+seed)/7))})
 return '<div class="chart"><b>'+title+'</b> <small>'+(points[29]*scale).toFixed(1)+' '+unit+' · simulated</small><svg viewBox="0 0 290 80" preserveAspectRatio="none"><polyline fill="none" stroke="#0972d3" stroke-width="2" points="'+points.map((v,i)=>i*10+','+(80-v*80).toFixed(1)).join(' ')+'"/></svg></div>'
}

function detail(){
 const e=anyInstance(selectedId)
 if(!e)return '<section><h2>Select an instance</h2><p class="muted">Choose an instance above to see its details.</p></section>'
 const s=find('s',e.sub),v=find('v',s?.vpc),g=find('g',e.group),r=find('r',e.role),ip=publicIp(e)
 const tabs=['Details','Status and alarms','Monitoring','Security','Networking','Storage','Tags']
 let body=''
 if(tab==='Details')body=matrix([['Instance ID',e.id],['Instance state',e.state],['Instance type',e.size],['Public IPv4 address',ip],['Private IPv4 address',e.privateIP],['AMI',e.ami],['VPC ID',v?.id],['Subnet ID',s?.id],['IAM role',r?.name],['Key pair',A.keys.find(k=>k.id===e.key)?.name],['Termination protection',e.protect||'Off'],['Monitoring',e.monitor||'Basic']])
 if(tab==='Status and alarms')body=e.state!=='Running'?'<p class="muted">Status checks run only while the instance is running.</p>':e.checksAt&&Date.now()<e.checksAt?'<p class="st wait">◔ Initializing status checks</p>':matrix([['System reachability','Passed'],['Instance reachability','Passed'],['Attached EBS reachability','Passed']])
 if(tab==='Monitoring')body='<div class="charts">'+graph(e,'CPU utilization','%',100)+graph(e,'Network in','KB',900)+graph(e,'Network out','KB',600)+'</div>'
 if(tab==='Security')body=matrix([['Security group',g?g.name+' ('+g.id+')':''],['IAM role',r?.name]])+'<h3>Inbound rules</h3>'+(g?.rules.length?'<table class="ec2t"><thead><tr><th>Protocol</th><th>Port range</th><th>Source</th></tr></thead><tbody>'+g.rules.map(x=>'<tr><td>TCP</td><td>'+esc(x.port)+'</td><td>'+esc(x.src)+'</td></tr>').join('')+'</tbody></table>':'<p class="muted">No inbound rules.</p>')
 if(tab==='Networking')body=matrix([['VPC',v?v.name+' · '+v.cidr:''],['Subnet',s?s.name+' · '+s.cidr:''],['Availability Zone',s?.az],['Route 0.0.0.0/0',s?.route],['Public IPv4',ip],['Private IPv4',e.privateIP]])
 if(tab==='Storage')body=A.disks.filter(d=>d.owner===e.id).map(d=>item(d.id,d.gib+' GiB · '+d.type+' · '+(d.keep?'Retain':'Delete on termination'))).join('')||'<p class="muted">No volumes attached.</p>'
 if(tab==='Tags')body=matrix([['Name',e.name],...(e.tags||[])])
 return '<section class="pane"><h2>Instance: '+esc(e.id)+' ('+esc(e.name)+')</h2><div class="tabs" role="tablist">'+tabs.map((t,i)=>btn(t,'ec2Tab('+i+')',t===tab?'on':'')).join('')+'</div>'+body+'</section>'
}

function screen(){
 const e=find('e',selectedId),can={start:e?.state==='Stopped',stop:e?.state==='Running',reboot:e?.state==='Running',terminate:!!e&&e.state!=='Shutting-down'}
 const action=(label,name)=>'<button '+(can[name]?'':'disabled')+' onclick="ec2Do(\''+name+'\')">'+label+'</button>'
 return '<section><div class="row spread wrap"><h2>Instances ('+visible().length+')</h2><div class="row wrap">'+btn('⟳','ec2Refresh()')+
 (e?btn('Connect','ec2Connect()'):'<button disabled>Connect</button>')+
 '<details class="menu"><summary>Instance state ▾</summary><div>'+action('Start instance','start')+action('Stop instance','stop')+action('Reboot instance','reboot')+action('Terminate (delete) instance','terminate')+'</div></details>'+
 btn('Launch instances','desk(3,&quot;launch&quot;)','primary')+'</div></div><input id="ec2q" type=text placeholder="Find instance by attribute or tag" value="'+esc(query)+'" oninput="ec2Filter(this.value)"><div id="ec2rows">'+table()+'</div></section><div id="ec2detail">'+detail()+'</div>'
}

function paint(){
 const rows=$('ec2rows');if(!rows)return
 const host=rows.closest('section').parentElement
 const menuOpen=host.querySelector('.menu')?.open,focused=document.activeElement?.id==='ec2q'
 const box=document.createElement('div');box.innerHTML=screen()
 host.querySelector('#ec2rows').replaceWith(box.querySelector('#ec2rows'))
 host.querySelector('#ec2detail').replaceWith(box.querySelector('#ec2detail'))
 host.querySelector('.menu').replaceWith(box.querySelector('.menu'))
 host.querySelector('.menu').open=!!menuOpen
 if(focused)$('ec2q').focus()
}
window.ec2Select=id=>{selectedId=id;paint()}
window.ec2Tab=i=>{tab=['Details','Status and alarms','Monitoring','Security','Networking','Storage','Tags'][i];paint()}
window.ec2Filter=q=>{query=q;$('ec2rows').innerHTML=table()}
window.ec2Refresh=()=>paint()
window.ec2Connect=()=>desk(3,selectedId)
window.ec2Do=name=>{
 const e=find('e',selectedId);if(!e)return
 if(name==='terminate'&&!confirm('Terminate '+e.id+'? On termination, the default root volume is deleted.'))return
 const problem=act(e,name)
 desk(3,'',problem?'':'Successfully initiated '+(name==='terminate'?'termination':name==='stop'?'stopping':name==='start'?'starting':'rebooting')+' of '+e.id)
 if(problem)$('notice').innerHTML='<div class="bad">'+esc(problem)+'</div>'
}

const oldConsole=ecConsole
ecConsole=function(){
 if(editing==='')return screen()
 if(!['launch','keys','images','plans','disks'].includes(editing)&&!find('e',editing)&&gone().some(e=>e.id===editing)){selectedId=editing;editing='';return screen()}
 return oldConsole()
}
toggleInstance=function(id){
 const e=find('e',id);if(!e)return
 const problem=act(e,e.state==='Running'?'stop':'start')
 if(problem)return error(problem)
 success(3,e,e.state,view===3&&editing===id?id:'')
}
const oldRemove=removeResource
removeResource=function(kind,id){
 if(kind!=='e')return oldRemove(kind,id)
 const e=find('e',id);if(!e||!confirm('Terminate '+e.name+'?'))return
 const problem=act(e,'terminate')
 if(problem)return error(problem)
 selectedId=id;desk(3,'','Successfully initiated termination of '+id)
}
const oldLaunch=launchServer
launchServer=function(){
 const before=new Set(C.e.map(e=>e.id))
 oldLaunch()
 const made=C.e.filter(e=>!before.has(e.id))
 if(!made.length)return
 made.forEach(pending);save();selectedId=made[0].id;tab='Details';query=''
 desk(3,'','Successfully initiated launch of '+made.map(e=>e.id).join(', '))
}

window.ec2Act=(e,name)=>act(e,name)
window.ec2Pending=pending

setInterval(()=>{
 const now=Date.now();let changed=false
 for(const e of [...C.e])if(e.until&&now>=e.until){finish(e);changed=true}
 for(const e of C.e)if(e.checksAt&&now>=e.checksAt){delete e.checksAt;changed=true}
 const n=gone().length;A.terminated=gone().filter(e=>now-e.goneAt<DELAY.keepTerminated);if(n!==A.terminated.length)changed=true
 if(changed)save()
 if(page!==4||view!==3)return
 if(editing===''&&(changed||tab==='Monitoring'&&now%5000<1000))paint()
 else if(changed&&find('e',editing)&&!document.activeElement?.matches('input,select,textarea'))draw()
},1000)

// Back button and refresh keep you on the same console screen
let restoring=false
const route=()=>'#/console/'+view+(editing?'/'+encodeURIComponent(editing):'')
const oldDesk=desk
desk=function(...args){
 oldDesk(...args)
 if(!restoring&&page===4&&location.hash!==route())history.pushState(null,'',route())
}
function restore(){
 const m=location.hash.match(/^#\/console\/(\d+)(?:\/(.*))?$/)
 restoring=true
 try{if(m&&+m[1]<=16)desk(+m[1],decodeURIComponent(m[2]||''));else if(page===4&&!location.hash)desk(0)}
 catch{desk(0)}
 restoring=false
}
addEventListener('popstate',restore)

const style=document.createElement('style')
style.textContent=`
.sim .st{font-weight:600;white-space:nowrap}.sim .st.ok{color:#037f0c}.sim .st.off{color:#5f6b7a}.sim .st.wait{color:#0972d3}
.sim .ec2t{width:100%;border-collapse:collapse;font-size:14px}.sim .ec2t th,.sim .ec2t td{padding:9px 10px;border-bottom:1px solid #e9ebed;text-align:left;white-space:nowrap}
.sim .ec2t tbody tr{cursor:pointer}.sim .ec2t tr.sel{background:#f0fbff}.sim .ec2t a{color:#0972d3}
.sim #ec2q{width:100%;margin:12px 0}
.sim .menu{position:relative}.sim .menu summary{list-style:none;cursor:pointer;border:1px solid #0972d3;border-radius:20px;padding:8px 14px;color:#0972d3;font-weight:600}
.sim .menu div{position:absolute;right:0;top:42px;z-index:20;background:#fff;border:1px solid #b6bec9;border-radius:8px;box-shadow:0 8px 20px #0003;min-width:240px}
.sim .menu div button{display:block;width:100%;text-align:left;border:0;border-radius:0}
.sim .tabs{display:flex;gap:2px;overflow:auto;border-bottom:1px solid #d5dbdb;margin-bottom:14px}
.sim .tabs button{border:0;border-bottom:3px solid transparent;border-radius:0;white-space:nowrap}.sim .tabs button.on{border-bottom-color:#0972d3}
.sim .charts{display:flex;flex-wrap:wrap;gap:12px}.sim .chart{flex:1;min-width:240px;border:1px solid #d5dbdb;border-radius:8px;padding:12px}.sim .chart svg{width:100%;height:80px}
.sim .center{text-align:center;padding:20px}.sim button{white-space:nowrap}`
document.head.append(style)

if(location.hash.startsWith('#/console/'))restore()
})()
