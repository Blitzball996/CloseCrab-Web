'use strict';
const $=id=>document.getElementById(id);
let language=localStorage.getItem('mobile-language')||'zh-CN';
let token=new URLSearchParams(location.search).get('token')||sessionStorage.getItem('remote-token')||'';
if(token){sessionStorage.setItem('remote-token',token);history.replaceState(null,'',location.pathname);}
let sessions=[],selected=null,socket=null,generation=0,retry=null,online=false,ready=false,pending=false,creating=false;
let blocks=[],lastType='',approval=null,renderQueued=false,follow=true;
const drafts=new Map();
let turnId='',goal=null;
function resetTask(){turnId='';goal=null;}
function showTask(){
 const busy=online&&!ready&&turnId&&!approval;
 const empty=pending||!$('draft').value.trim();
 $('steer').hidden=$('queue').hidden=!busy;
 $('steer').disabled=$('queue').disabled=empty;
 $('set-goal').hidden=!online||!ready||empty||!!goal&&!['complete','completed'].includes(goal.status);
 $('objective').hidden=!goal;
 if(!goal)return;
 const cn={active:'工作中',paused:'已暂停',blocked:'遇到阻碍',review:'待你验收',complete:'已完成',budget:'达到预算',budgetLimited:'达到预算'};
 $('goal-status').textContent=(language==='en'?goal.status:cn[goal.status]||goal.status)+' · '+(goal.calls||0)+' / '+(goal.limit||'∞')+' · '+(goal.tokens||0)+' tokens';
 $('goal-text').textContent=goal.objective;
 $('goal-evidence').textContent=(goal.checks||[]).map(c=>(c.passed===true?'✓ ':c.passed===false?'× ':'… ')+(c.path||c.value)).join(' · ');
 $('goal-resolve').hidden=!ready||!goal.pending;
 $('goal-resolve').textContent=(language==='en'?'Checked':'已核对')+' · '+(goal.pending?.tool||'');
 $('goal-resume').hidden=!ready||!!goal.pending||!['paused','blocked'].includes(goal.status);
 $('goal-accept').hidden=!ready||goal.status!=='review';
}
function submitGoal(action){
 if(!ready||pending||!online)return;
 pending=true;socket.send(JSON.stringify({type:'input',data:'/goal '+action}));status();
}
$('set-goal').onclick=()=>submitGoal(JSON.stringify({objective:$('draft').value.trim()}));
$('goal-resume').onclick=()=>submitGoal('resume');
$('goal-resolve').onclick=()=>{if(confirm(language==='en'?'Have you verified the interrupted operation? The goal will remain paused.':'已核对上次中断操作的结果？确认后目标仍保持暂停。'))submitGoal('resolve');};
$('goal-accept').onclick=()=>submitGoal('accept');
for(const mode of ['steer','queue'])$(mode).onclick=()=>{
 if(!turnId||pending||!online||ready||!$('draft').value.trim())return;
 const requestId=Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
 pending=true;socket.send(JSON.stringify({type:'addition',turnId,mode,requestId,content:$('draft').value}));status();
};
const words={
 goal:['设为目标','Set goal'],steer:['补充当前任务','Steer'],queue:['排到下一条','Queue'],signoff:['确认完成','Accept'],resumeGoal:['继续目标','Resume goal'],
 sessions:['会话','Conversations'],new:['新建会话','New conversation'],working:['正在处理','Working'],
 latest:['回到最新','Jump to latest'],synced:['与桌面共享','Shared with desktop'],connect:['连接你的工作室','Connect your studio'],
 token:['访问令牌','Access token'],connectAction:['连接','Connect'],connected:['已连接桌面','Desktop connected'],
 offline:['连接中断，正在重连','Disconnected, reconnecting'],idle:['准备就绪','Ready'],sending:['正在发送','Sending'],
 waiting:['等待确认','Approval needed'],empty:['想法，从这里开始','Start with an idea'],emptyText:['此刻，接着你的灵感聊。','Pick up where inspiration left off.'],
 thinking:['思考过程','Reasoning'],tool:['工具执行','Tool execution'],submit:['提交','Submit'],custom:['其他回答','Other response'],studio:['工作室','Studio'],overview:['概览','Overview'],company:['公司','Company'],monitor:['监视器','Monitor'],history:['历史','History'],largeTask:['大型任务','Large tasks'],connections:['连接','Connections'],loading:['加载中…','Loading…'],refresh:['刷新','Refresh'],loadMore:['加载更多','Load more'],pause:['暂停','Pause'],resume:['继续','Resume'],cancel:['取消','Cancel'],retry:['重试','Retry'],continue:['继续下一步','Continue'],restore:['恢复','Restore'],emptyStudio:['暂无可显示的工作室数据','No Studio data is available'],
 failed:['连接失败，请检查令牌或桌面服务。','Connection failed. Check the token or desktop service.'],
 placeholder:['发消息，接着聊…','Message BlitzCode…'],gone:['此会话已关闭或移入回收站','This conversation was closed or moved to the recycle bin'],
 uncertain:['发送未确认，请查看会话后再重试','Delivery unconfirmed. Check the conversation before retrying'],
 createWait:['正在桌面创建会话…','Creating a desktop conversation…'],stop:['停止生成','Stop generation'],send:['发送','Send'],
 close:['关闭','Close'],theme:['切换主题','Switch theme']
};
const tr=key=>(words[key]||[key,key])[language==='en'?1:0];
function notice(message=''){$('notice').textContent=message;$('notice').hidden=!message;}
function icons(){window.lucide?.createIcons();}
function localize(){
 document.documentElement.lang=language;$('language').value=language;
 document.querySelectorAll('[data-i18n]').forEach(el=>el.textContent=tr(el.dataset.i18n));
 $('draft').placeholder=tr('placeholder');
 for(const [id,key] of [['sessions-button','sessions'],['new-session','new'],['studio-button','studio'],['theme','theme'],['close-sessions','close'],['stop','stop'],['send','send']]){$(id).title=tr(key);$(id).setAttribute('aria-label',tr(key));}
 renderSessions();render();status();
}
function status(){
 showTask();
 $('draft').disabled=!selected;
 $('connection').textContent=online?tr('connected'):tr('offline');
 $('activity').hidden=!online||ready||!!approval;
 $('composer-status').textContent=pending?tr('sending'):approval?tr('waiting'):ready?tr('idle'):online?tr('working'):tr('offline');
 $('send').disabled=!online||!ready||pending||!$('draft').value.trim();
 $('send').hidden=online&&!ready&&!pending;
 $('stop').hidden=!online||ready||pending;
 $('stop').disabled=!!approval;
 $('new-session').disabled=creating;$('drawer-new').disabled=creating;
 const item=sessions.find(s=>s.id===selected);
 $('conversation-title').textContent=item?.title||tr('new');$('model').textContent=item?.model||'';
}
async function api(path,options={}){
 const response=await fetch(path,{...options,headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,...options.headers}});
 if(response.status===401){if(!$('login-dialog').open)$('login-dialog').showModal();throw new Error(tr('failed'));}
 const data=await response.json();if(!response.ok)throw new Error(data.error||tr('failed'));return data;
}
let refreshing=false;
async function refresh(){
 if(refreshing||!token)return;refreshing=true;
 try{
  sessions=await api('/api/sessions');renderSessions();
  if(!selected&&sessions.length)openSession(sessions[0].id);
  else if(selected&&!sessions.some(s=>s.id===selected)){generation++;socket?.close();selected=null;online=false;ready=false;blocks=[];approval=null;render();notice(tr('gone'));}
  status();
 }catch(error){notice(error.message);}finally{refreshing=false;}
}
function renderSessions(){
 const root=$('session-list');root.replaceChildren();
 for(const item of sessions){
  const button=document.createElement('button');button.className='session-item'+(item.id===selected?' selected':'');
  const title=document.createElement('span');title.textContent=item.title||tr('new');button.append(title);
  if(item.alive&&!item.ready){const spinner=document.createElement('span');spinner.className='busy';spinner.setAttribute('aria-label',tr('working'));button.append(spinner);}
  else{const state=document.createElement('small');state.textContent=item.alive?tr('idle'):tr('offline');button.append(state);}
  button.onclick=()=>{openSession(item.id);$('sessions-dialog').close();};root.append(button);
 }
}
function openSession(id){
 stopVoice();
 if(selected===id&&socket?.readyState===WebSocket.OPEN)return;
 if(selected)drafts.set(selected,$('draft').value);
 generation++;clearTimeout(retry);socket?.close();selected=id;resetTask();blocks=[];lastType='';approval=null;pending=false;online=false;ready=false;follow=true;
 $('draft').value=drafts.get(id)||'';resizeDraft();notice();render();renderSessions();connect(generation);
}
function connect(version){
 if(version!==generation||!selected)return;
 const ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/?session='+encodeURIComponent(selected)+'&token='+encodeURIComponent(token));
 socket=ws;
 ws.onmessage=({data})=>{
  if(version!==generation||socket!==ws)return;
  let message;try{message=JSON.parse(data);}catch{return;}
  if(message.type==='shared'){online=message.online;ready=message.ready;status();}
  if(message.type==='snapshot'){resetTask();blocks=[];lastType='';approval=null;for(const event of message.events||[])receive(event);scheduleRender();}
  if(message.type==='agent_event'){receive(message.event);scheduleRender();}
  if(message.type==='input_accepted'){pending=false;if($('draft').value===message.content||message.content==='/goal '+JSON.stringify({objective:$('draft').value.trim()})){$('draft').value='';drafts.delete(selected);resizeDraft();}status();}
  if(message.type==='input_error'){pending=false;notice(message.error);status();}
 };
 ws.onclose=event=>{
  if(version!==generation||socket!==ws)return;
  online=false;ready=false;if(pending){pending=false;notice(tr('uncertain'));}status();
  if(event.code===4001){sessionStorage.removeItem('remote-token');token='';if(!$('login-dialog').open)$('login-dialog').showModal();return;}
  retry=setTimeout(()=>connect(version),1500);
 };
 ws.onerror=()=>{};
}
function receive(event){
 if(event.type==='turn_start')turnId=event.turnId||'';
 if(event.type==='ready')turnId='';
 if(event.type==='goal'){
  goal=event.data;
  if(!goal||goal.status==='active')$('objective').open=false;
  else if(['blocked','paused','review'].includes(goal.status))$('objective').open=true;
 }
 if(event.type==='history_reset')resetTask();
 if(event.type==='addition_received')notice(event.mode==='queue'?tr('queue')+' ✓':tr('steer')+' ✓');
 if(event.type==='addition_cancelled')notice(tr('stop')+' · '+event.content);
 if(event.type==='history_reset'){blocks=[];lastType='';approval=null;}
 if(event.type==='ready'){ready=true;const item=sessions.find(s=>s.id===selected);if(item){item.model=event.model||item.model;item.ready=true;}lastType='';}
 if(['user','command','turn_start','choice'].includes(event.type)){ready=false;const item=sessions.find(s=>s.id===selected);if(item)item.ready=false;}
 if(event.type==='choice')approval=event;
 if(event.type==='choice_resolved'&&approval?.requestId===event.requestId)approval=null;
 const type=event.type;
 let content=event.content||'';
 if(type==='user'&&content.startsWith('Goal: ')&&content.endsWith('Do not repeat completed side effects.'))
   content=content.slice(6).split(/\n(Run this exact foreground Bash command after editing:|Required nonempty file:|Verify the outcome with tools\.)/)[0];
 if(type==='command'&&content.startsWith('/review evidence '))content='/review';
 if(['user','text','thinking','command_output','error','tool_start','tool_result','command'].includes(type)){
  const previous=blocks.at(-1);
  if(['text','thinking','command_output'].includes(type)&&lastType===type&&previous)previous.content+=content;
  else blocks.push({type,content,name:event.name||event.tool||'',id:event.seq});
  if(type==='user'){const item=sessions.find(s=>s.id===selected);if(item&&(!item.title||item.title==='新会话'))item.title=content.slice(0,36);}
  lastType=type;
 }else if(type==='turn_start'||type==='complete')lastType='';
 status();
}
function scheduleRender(){if(renderQueued)return;renderQueued=true;requestAnimationFrame(()=>{renderQueued=false;render();});}
function render(){
 const root=$('messages'),opened=new Set([...root.querySelectorAll('details[open]')].map(el=>el.dataset.key));
 root.replaceChildren();
 if(!blocks.length){const empty=document.createElement('div');empty.className='empty';const img=document.createElement('img');img.src='/logo.png';img.alt='';const h=document.createElement('h2');h.textContent=tr('empty');const p=document.createElement('p');p.textContent=tr('emptyText');empty.append(img,h,p);root.append(empty);}
 for(const [index,block] of blocks.entries()){
  const article=document.createElement('article');article.className='message';
  if(block.type==='user'){article.classList.add('user');article.textContent=block.content;}
  else if(block.type==='text'){article.classList.add('assistant');article.innerHTML=DOMPurify.sanitize(marked.parse(block.content),{FORBID_TAGS:['img','video','audio','iframe','form','input']});article.querySelectorAll('a').forEach(a=>{a.target='_blank';a.rel='noopener noreferrer';});}
  else if(block.type==='error'){article.classList.add('error');article.textContent=block.content;}
  else{const details=document.createElement('details');details.dataset.key=String(block.id||index);details.open=opened.has(details.dataset.key);const summary=document.createElement('summary');summary.textContent=block.type==='thinking'?tr('thinking'):block.type.startsWith('tool')?tr('tool')+(block.name?' · '+block.name:''):block.type==='command'?block.content:'BlitzCode';const pre=document.createElement('pre');pre.textContent=block.content;details.append(summary,pre);article.append(details);}
  root.append(article);
 }
 renderApproval();status();
 if(follow)$('timeline').scrollTop=$('timeline').scrollHeight;
}
let renderedApproval=null;
function renderApproval(){
 const panel=$('approval');panel.hidden=!approval;
 if(!approval){panel.replaceChildren();renderedApproval=null;return;}
 if(renderedApproval===approval.requestId)return;renderedApproval=approval.requestId;panel.replaceChildren();
 const title=document.createElement('h3');title.textContent=approval.title;panel.append(title);
 const answer=(index,text='')=>{if(socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify({type:'answer',requestId:approval.requestId,index,text}));};
 for(const [index,label] of (approval.options||[]).entries()){const button=document.createElement('button');button.textContent=label;button.onclick=()=>answer(index);panel.append(button);}
 if(approval.allowCustom){const input=document.createElement('input');input.placeholder=tr('custom');input.setAttribute('aria-label',tr('custom'));const button=document.createElement('button');button.textContent=tr('submit');button.onclick=()=>{if(input.value.trim())answer(-1,input.value);};panel.append(input,button);}
}
async function createSession(){
 if(creating)return;creating=true;status();notice(tr('createWait'));
 try{const session=await api('/api/sessions',{method:'POST',body:'{}'});await refresh();openSession(session.id);$('sessions-dialog').close();notice();}
 catch(error){notice(error.message);}finally{creating=false;status();}
}
function resizeDraft(){$('draft').style.height='auto';$('draft').style.height=Math.min($('draft').scrollHeight,150)+'px';}
$('composer').onsubmit=event=>{event.preventDefault();if(!online||!ready||pending||!$('draft').value.trim()||socket?.readyState!==WebSocket.OPEN)return;pending=true;follow=true;notice();socket.send(JSON.stringify({type:'input',data:$('draft').value}));status();};
$('draft').oninput=()=>{if(selected)drafts.set(selected,$('draft').value);resizeDraft();status();};
$('draft').onkeydown=event=>{if(event.key==='Enter'&&(event.ctrlKey||event.metaKey)){event.preventDefault();$('composer').requestSubmit();}};
$('stop').onclick=()=>{if(socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify({type:'input',data:String.fromCharCode(27)}));};
$('new-session').onclick=createSession;$('drawer-new').onclick=createSession;
$('sessions-button').onclick=()=>{$('sessions-dialog').showModal();void refresh();};
$('close-sessions').onclick=()=>$('sessions-dialog').close();
$('sessions-dialog').onclick=event=>{if(event.target===$('sessions-dialog')){const r=event.target.getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)event.target.close();}};
$('timeline').onscroll=()=>{const el=$('timeline');follow=el.scrollHeight-el.scrollTop-el.clientHeight<80;$('jump').hidden=follow;};
$('jump').onclick=()=>{follow=true;$('timeline').scrollTop=$('timeline').scrollHeight;$('jump').hidden=true;};
$('language').onchange=()=>{language=$('language').value;localStorage.setItem('mobile-language',language);renderedApproval=null;localize();};
document.documentElement.dataset.theme=localStorage.getItem('mobile-theme')||'paper';
$('theme').onclick=()=>{const theme=document.documentElement.dataset.theme==='paper'?'studio':'paper';document.documentElement.dataset.theme=theme;localStorage.setItem('mobile-theme',theme);};
$('login').onsubmit=async event=>{event.preventDefault();token=$('token').value.trim();try{await api('/api/sessions');sessionStorage.setItem('remote-token',token);$('login-dialog').close();$('token').value='';notice();await refresh();}catch(error){$('login-error').textContent=error.message;}};
$('login-dialog').addEventListener('cancel',event=>event.preventDefault());
icons();localize();if(!token)$('login-dialog').showModal();else void refresh();
setInterval(()=>{if(!document.hidden)void refresh();},3000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh();});
let recognition=null,voiceTimer=null,voiceStarted=0,voiceInterim='';
const voicePreview=document.createElement('div');voicePreview.className='voice-preview';voicePreview.hidden=true;voicePreview.setAttribute('role','status');$('composer').before(voicePreview);
function stopVoice(){recognition?.stop();}
function finishVoice(){recognition=null;clearInterval(voiceTimer);$('voice').classList.remove('recording');$('voice').setAttribute('aria-pressed','false');voicePreview.hidden=true;voiceInterim='';}
$('voice').onclick=async()=>{
 if(recognition){stopVoice();return;}
 const Speech=window.SpeechRecognition||window.webkitSpeechRecognition;
 if(!Speech||!window.isSecureContext){notice(language==='en'?'Voice input requires a supported browser and HTTPS. Open the internet URL in your system browser.':'语音输入需要支持语音识别的浏览器和 HTTPS。请在系统浏览器打开公网地址。');return;}
 if(!selected)return;
 const current=new Speech();recognition=current;const session=selected;current.lang=language==='en'?'en-US':'zh-CN';current.continuous=true;current.interimResults=true;
 current.onstart=()=>{voiceStarted=Date.now();$('voice').classList.add('recording');$('voice').setAttribute('aria-pressed','true');voicePreview.hidden=false;voiceTimer=setInterval(()=>{const seconds=Math.floor((Date.now()-voiceStarted)/1000);voicePreview.textContent=(language==='en'?'Listening ':'正在录入 ')+Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0')+' / 5:00  '+voiceInterim+'…';if(seconds>=300)stopVoice();},200);};
 current.onresult=event=>{if(selected!==session)return;let final='';voiceInterim='';for(let i=event.resultIndex;i<event.results.length;i++){if(event.results[i].isFinal)final+=event.results[i][0].transcript;else voiceInterim+=event.results[i][0].transcript;}if(final){$('draft').value+=($('draft').value?' ':'')+final;drafts.set(session,$('draft').value);resizeDraft();status();}};
 current.onerror=event=>{
  if(event.error==='aborted'||event.error==='no-speech')return;
  const messages={
   'not-allowed':language==='en'?'Microphone permission was denied. Allow microphone access in the browser address settings, then try again.':'麦克风权限被拒绝。请在浏览器地址栏设置中允许麦克风后重试。',
   'service-not-allowed':language==='en'?'This browser or its embedded webview blocks the speech service. Open the HTTPS link in Chrome, Edge, or Safari instead of WeChat.':'当前浏览器或内置网页容器禁止语音服务。请复制 HTTPS 地址，在 Chrome、Edge 或 Safari 中打开，不要在微信内置页面使用。',
   'audio-capture':language==='en'?'No microphone is available. Check the phone microphone and permissions.':'没有可用的麦克风，请检查手机麦克风和浏览器权限。',
   'network':language==='en'?'The speech service could not be reached. Check the network and try again.':'无法连接语音服务，请检查网络后重试。'
  };
  notice(messages[event.error]||(language==='en'?'Voice recognition error: ':'语音识别错误：')+event.error);
 };
 current.onend=finishVoice;
 try{
  if(navigator.mediaDevices?.getUserMedia){
   const stream=await navigator.mediaDevices.getUserMedia({audio:true});
   stream.getTracks().forEach(track=>track.stop());
  }
  current.start();notice();
 }catch(error){
  finishVoice();
  const name=error?.name||'';
  notice(name==='NotAllowedError'||name==='PermissionDeniedError'
   ?(language==='en'?'Microphone permission was denied. Allow it in browser settings and retry.':'麦克风权限被拒绝，请在浏览器设置中允许后重试。')
   :(language==='en'?'Unable to start voice input. Open the HTTPS link in Chrome, Edge, or Safari.':'无法启动语音输入，请在 Chrome、Edge 或 Safari 中打开 HTTPS 地址。'));
 }
};
document.addEventListener('visibilitychange',()=>{if(document.hidden)stopVoice();});
window.addEventListener('pagehide',stopVoice);

// Studio bridge. This is intentionally a separate data plane from the
// conversation WebSocket. The desktop filters the response before it crosses
// the private bridge, while this page renders unknown future fields safely.
const studioState={tab:'snapshot',data:null,error:'',loading:false,historyBefore:'',historyHasMore:false};
const studioSensitive=/^(?:key|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|secret|password|credential|authorization|cliargs)$/i;
function studioLabel(value){return typeof value==='string'?value:(value==null?'—':JSON.stringify(value));}
function studioSafe(value,depth=0){
 if(depth>3||value==null)return document.createTextNode(studioLabel(value));
 if(typeof value!=='object')return document.createTextNode(studioLabel(value));
 if(Array.isArray(value)){const list=document.createElement('div');list.className='studio-list';value.slice(0,100).forEach(item=>list.append(studioSafe(item,depth+1)));return list;}
 const card=document.createElement('div');card.className='studio-card';
 for(const [key,item] of Object.entries(value)){if(studioSensitive.test(key))continue;const row=document.createElement('div');row.className='studio-row';const label=document.createElement('strong');label.textContent=key;const text=document.createElement('span');text.append(studioSafe(item,depth+1));row.append(label,text);card.append(row);}
 return card;
}
function studioCard(title,fields){
 const card=document.createElement('section');card.className='studio-card';const h=document.createElement('h3');h.textContent=title;card.append(h);
 const dl=document.createElement('dl');for(const [key,value] of fields){if(studioSensitive.test(key))continue;const dt=document.createElement('dt');dt.textContent=key;const dd=document.createElement('dd');dd.textContent=studioLabel(value);dl.append(dt,dd);}card.append(dl);return card;
}
function studioActionButton(action,extra={}){const button=document.createElement('button');button.type='button';button.dataset.studioAction=action;button.dataset.studioPayload=JSON.stringify(extra);button.textContent=tr(action);return button;}
function renderStudio(){
 const root=$('studio-content');if(!root)return;root.replaceChildren();
 document.querySelectorAll('[data-studio-tab]').forEach(button=>button.setAttribute('aria-selected',button.dataset.studioTab===studioState.tab?'true':'false'));
 if(studioState.loading){const p=document.createElement('p');p.className='studio-loading';p.textContent=tr('loading');root.append(p);return;}
 if(studioState.error){const p=document.createElement('p');p.className='studio-error';p.textContent=studioState.error;root.append(p);}
 const data=studioState.data;
 if(!data){const p=document.createElement('p');p.className='studio-empty';p.textContent=tr('emptyStudio');root.append(p);return;}
 const empty=()=>{const p=document.createElement('p');p.className='studio-empty';p.textContent=tr('emptyStudio');root.append(p);};
 const rows=Array.isArray(data)?data:(data.rows||data.items||data.reports||data.sessions||[]);
 if(studioState.tab==='history'&&data.detail){
   root.append(studioCard(data.detail.title||data.detail.source||tr('history'),Object.entries(data.detail).filter(([k])=>!['messages','events'].includes(k)).slice(0,14)));
   if(Array.isArray(data.detail.messages))data.detail.messages.slice(-100).forEach(message=>root.append(studioCard(message.role||'message',[['text',String(message.text||message.content||'').slice(0,4000)]])));
 }
 else if(studioState.tab==='history'&&rows.length){rows.forEach((row,index)=>{const title=row.title||row.task||row.staffName||row.source||`${tr('history')} ${index+1}`;const card=studioCard(title,Object.entries(row).filter(([k])=>!['messages','events','summary'].includes(k)).slice(0,12));if(row.summary){const p=document.createElement('p');p.textContent=String(row.summary).slice(0,4000);card.append(p);}const actions=document.createElement('div');actions.className='studio-action-row';if(row.id||row.key)actions.append(studioActionButton('open',{key:row.key||row.id,cwd:row.cwd||row.folder||''}));card.append(actions);root.append(card);});}
 else if(studioState.tab==='history')empty();
 else if(studioState.tab==='large-task'){
   const queues=data.queues||data.tasks||(data.queue?[{...data.queue,state:data.controller}]:rows);const queueList=(Array.isArray(queues)?queues:[queues]).filter(Boolean);if(!queueList.length)empty();queueList.forEach((queue,index)=>{const title=queue.title||queue.objective||queue.project||`${tr('largeTask')} ${index+1}`;const card=studioCard(title,Object.entries(queue).filter(([k])=>!['tickets','reports','jobs','state'].includes(k)).slice(0,14));const state=queue.state||queue.controller;const total=Number(queue.total||queue.count||queue.tickets?.length||state?.phaseIds?.length||0),done=Number(queue.completed||queue.done||queue.reports?.length||state?.phaseReports?.length||0);if(total){const progress=document.createElement('div');progress.className='studio-progress';const fill=document.createElement('i');fill.style.width=Math.min(100,Math.round(done/total*100))+'%';progress.append(fill);card.append(progress);const p=document.createElement('p');p.textContent=`${done} / ${total}`;card.append(p);}if(state?.stage){const status=document.createElement('p');status.className='studio-muted';status.textContent=studioLabel(state.stage);card.append(status);}const actions=document.createElement('div');actions.className='studio-action-row';for(const action of (queue.allowedActions||data.allowedActions||['pause','resume','cancel','retry','continue'])){if(['pause','resume','cancel','retry','continue','restore','open'].includes(action))actions.append(studioActionButton(action,{id:queue.id||queue.projectId||'',project:queue.project||queue.folder||data.path||'',path:queue.project||queue.folder||data.path||'',theme:data.theme}));}card.append(actions);root.append(card);});}
 else if(studioState.tab==='connections'){
   const profiles=data.profiles||rows;const list=(Array.isArray(profiles)?profiles:[profiles]).filter(Boolean);if(!list.length)empty();list.forEach((profile,index)=>root.append(studioCard(profile.name||`Profile ${index+1}`,Object.entries(profile).filter(([k])=>!studioSensitive.test(k)).slice(0,14))));
 }
 else if(studioState.tab==='company'){
   const company=data.company||data.organization;company?root.append(studioSafe(company)):empty();
 }
 else if(studioState.tab==='monitor'){
   const agents=data.agents||data.monitorAgents||rows;if(Array.isArray(agents)&&agents.length)agents.forEach((agent,index)=>root.append(studioCard(agent.name||agent.title||`Agent ${index+1}`,Object.entries(agent).slice(0,14))));else empty();
 }
 else if(studioState.tab==='snapshot'){
   root.append(studioSafe(data));
   const metadata=data.sessionTrashMetadata||{};const trash=Object.entries(metadata);
   if(trash.length){const section=document.createElement('section');section.className='studio-card';const h=document.createElement('h3');h.textContent=language==='en'?'Recycle bin':'回收站';section.append(h);trash.slice(0,100).forEach(([sessionId,meta])=>{const row=document.createElement('div');row.className='studio-row';const label=document.createElement('strong');label.textContent=meta&&typeof meta==='object'&&meta.title||sessionId;const actions=document.createElement('span');actions.append(studioActionButton('restore',{sessionId}));row.append(label,actions);section.append(row);});root.append(section);}
 }
 else {root.append(studioSafe(data));}
 if(studioState.tab==='history'&&studioState.historyHasMore){const pager=document.createElement('div');pager.className='studio-page';const button=document.createElement('button');button.type='button';button.textContent=tr('loadMore');button.onclick=()=>loadStudio('history',{before:studioState.historyBefore,append:true});pager.append(button);root.append(pager);}
}
async function studioApi(tab,payload={},method='GET'){
 const query=method==='GET'?'?'+new URLSearchParams(Object.entries(payload).filter(([,value])=>value!==undefined&&value!==null&&value!=='')).toString():'';
 const options=method==='GET'?{}:{method,body:JSON.stringify(payload)};
 return api('/api/studio/'+encodeURIComponent(tab)+query,options);
}
async function loadStudio(tab=studioState.tab,options={}){
 if(!token)return;studioState.tab=tab;studioState.loading=true;studioState.error='';if(!options.append)studioState.data=null;renderStudio();
 try{const response=await studioApi(tab,options, 'GET');if(response.data===undefined||response.data===null)throw new Error('Desktop returned no Studio data.');const data=response.data;if(options.append&&studioState.data&&Array.isArray(studioState.data.rows)&&Array.isArray(data.rows))data.rows=[...studioState.data.rows,...data.rows];studioState.data=data;studioState.historyBefore=data.nextBefore||data.before||'';studioState.historyHasMore=Boolean(data.hasMore||data.has_more);}
 catch(error){studioState.error=error.message||String(error);}
 finally{studioState.loading=false;renderStudio();}
}
async function sendStudioAction(action,payload){
 if(action==='open'&&payload.key){await loadStudio('history',{key:payload.key});return;}
 if(action==='restore'&&payload.sessionId)action='trash.restore';
 if(['cancel','trash.restore'].includes(action)&&!window.confirm(language==='en'?`Confirm ${action}?`:`确认${tr(action==='trash.restore'?'restore':action)}？`))return;
 studioState.loading=true;studioState.error='';renderStudio();
 try{const response=await studioApi('action',{action,...payload},'POST');const result=response.data;if(!result||typeof result!=='object'||Array.isArray(result)||Object.keys(result).length===0||result.ok===false||result.accepted===false)throw new Error('Desktop returned no successful Studio action result.');await loadStudio(studioState.tab);}
 catch(error){studioState.error=error.message||String(error);studioState.loading=false;renderStudio();}
}
function setupStudio(){
 $('studio-button').onclick=()=>{$('studio-dialog').showModal();void loadStudio('snapshot');};
 $('close-studio').onclick=()=>$('studio-dialog').close();
 $('studio-dialog').onclick=event=>{if(event.target===$('studio-dialog'))$('studio-dialog').close();};
 document.querySelectorAll('[data-studio-tab]').forEach(button=>button.onclick=()=>void loadStudio(button.dataset.studioTab));
 $('studio-content').onclick=event=>{const button=event.target.closest('[data-studio-action]');if(!button)return;let payload={};try{payload=JSON.parse(button.dataset.studioPayload||'{}');}catch{}void sendStudioAction(button.dataset.studioAction,payload);};
}
setupStudio();
setInterval(()=>{if($('studio-dialog')?.open&&!studioState.loading)void loadStudio(studioState.tab);},5000);
