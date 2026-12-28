import {openRadio,BrowserRadio} from './browser-radio.mjs?v=bf9445e3b392';
const $=id=>document.getElementById(id);
let adapter=null,scope='',launching=false;
export function serverUrl(value){
  const url=new URL(value);
  if(url.username||url.password||url.search||url.hash||url.pathname!=='/')throw new Error('Use only the server address and port, without credentials or a path.');
  const loopback=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  if(url.protocol!=='https:'&&!(url.protocol==='http:'&&loopback))throw new Error('Use HTTPS for a remote server. HTTP is allowed only for localhost.');
  return url.origin;
}
export class ServerConnection {
  constructor(base,key){this.base=serverUrl(base);this.key=key;}
  async api(path,data){
    if(!/^\/api\/(state|map|messages|radio|channels)(\?|$)/.test(path))throw new Error('Unsupported server request.');
    const headers={Authorization:'Bearer '+this.key};const options={headers,credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(20000)};
    if(data!==undefined){options.method='POST';headers['Content-Type']='application/json';options.body=JSON.stringify(data);}
    let response;
    try{response=await fetch(this.base+path,options);}catch(_){throw new Error('Server unreachable. Check its address, website access key, and browser local-network permission.');}
    if(response.status===401||response.status===403)throw new Error('Access denied. Create a new website access key in the local Oak Mesh app.');
    let value;try{value=await response.json();}catch(_){throw new Error('The address did not return an Oak Mesh response.');}
    if(!response.ok)throw new Error(value.error||'Server request failed.');return value;
  }
  // Closing this browser must not disconnect the server's radio collector.
  async close(){}
}
function boot(){
  window.OakConnection={api:(path,data)=>adapter.api(path,data),storageKey:key=>'oak-client:'+scope+':'+key};
  return new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.src='app.js?v=007c8430a4e9';
    script.onload=()=>{
      $('connection-setup').hidden=true;
      document.querySelector('.workspace').hidden=false;
      resolve();
    };
    script.onerror=()=>{
      script.remove();
      document.querySelector('.workspace').hidden=true;
      $('connection-setup').hidden=false;
      reject(new Error('Chat could not load. Check your internet connection and try again.'));
    };
    document.body.append(script);
  });
}
function showProgress(stage,{name,done,total}={}){
  const panel=$('radio-progress');
  if(name)$('radio-device').textContent=name;
  if($('radio-stage').textContent!==stage)$('radio-stage').textContent=stage;
  $('radio-count').textContent=done==null?'':total?done+' / '+total:String(done);
  const meter=$('radio-meter');
  meter.hidden=!total;
  if(total){meter.max=total;meter.value=done;}
  if(panel.hidden){
    panel.hidden=false;
    panel.scrollIntoView({block:'nearest'});
  }
}
function setBusy(busy){
  launching=busy;
  $('choose-bluetooth').disabled=busy||!navigator.bluetooth;
  $('choose-usb').disabled=busy||!navigator.serial;
  $('server-connect').disabled=busy;
}
async function start(mode){
  if(launching)return;
  if(mode==='server')$('server-options').open=true;
  const button=$(mode==='server'?'server-connect':'choose-'+mode);
  const status=$('setup-status');
  button.after(status);
  status.textContent=mode==='server'?'Connecting to server…':'Choose your companion radio…';
  setBusy(true);
  let link,timer,chatOpen=false;
  const panel=$('radio-progress');
  const progress=(stage,counts)=>{
    if(!timer){
      const started=performance.now();
      $('radio-elapsed').textContent='0s';
      timer=setInterval(()=>{$('radio-elapsed').textContent=Math.floor((performance.now()-started)/1000)+'s';},1000);
    }
    showProgress(stage,counts);
  };
  try{
    if(mode==='server'){
      adapter=new ServerConnection($('server-url').value.trim(),$('server-key').value.trim());
      if(!adapter.key)throw new Error('Enter the website access key from your server.');
      const state=await adapter.api('/api/state');if(!state?.radio||!Array.isArray(state.channels)||!Array.isArray(state.nodes))throw new Error('This is not a compatible Oak Mesh server.');
      scope='server:'+adapter.base+':'+(state.radio.public_key||'default');
      // Tab-scoped login survives refresh; it is never embedded in a URL or HTML asset.
      try{localStorage.setItem('oak-last-server',adapter.base);}catch(_){}
      try{sessionStorage.setItem('oak-active-server',JSON.stringify({base:adapter.base,key:adapter.key}));}catch(_){}
      await boot();
    }else{
      link=await openRadio(mode,progress);
      await new BrowserRadio(link,mode).initialize({progress,openChat:async radio=>{
        adapter=radio;
        scope='radio:'+radio.key;
        progress('Opening chat');
        await boot();
        chatOpen=true;
        document.querySelector('.chat-header').after(panel);
      }});
      panel.hidden=true;
      window.poll(true);
    }
    $('server-key').value='';
  }catch(error){
    if(link)await (adapter||link).close().catch(()=>{});
    if(chatOpen){
      adapter.error=error.message||'Radio setup stopped.';
      panel.classList.add('failed');
      showProgress(adapter.error);
      $('radio-cancel').textContent='Change connection';
      window.poll(true);
      return;
    }
    panel.hidden=true;
    adapter=null;
    try{sessionStorage.removeItem('oak-active-server');}catch(_){}
    status.textContent=error.name==='NotFoundError'?'No device selected.':error.message||'Could not connect.';
    status.scrollIntoView({block:'nearest'});
  }finally{clearInterval(timer);setBusy(false);}
}
if(typeof document!=='undefined'&&$('connection-setup')){
  try{$('server-url').value=serverUrl(localStorage.getItem('oak-last-server')||'http://127.0.0.1:8765');}catch(_){}
  $('server-form').addEventListener('submit',event=>{event.preventDefault();start('server');});
  $('choose-bluetooth').addEventListener('click',()=>start('bluetooth'));
  $('choose-usb').addEventListener('click',()=>start('usb'));
  $('radio-cancel').addEventListener('click',()=>$('change-connection').click());
  setBusy(false);$('setup-status').textContent='';
  if(!navigator.bluetooth)$('bluetooth-note').textContent='Bluetooth is unavailable in this browser. Android Chrome supports it; iPhone Safari does not.';
  if(!navigator.serial)$('usb-note').textContent='For USB Serial, open this page in desktop Chrome or Edge.';
  $('change-connection').addEventListener('click',async()=>{try{sessionStorage.removeItem('oak-active-server');}catch(_){}await adapter?.close();location.reload();});
  window.addEventListener('pagehide',()=>{adapter?.close().catch(()=>{});},{once:true});
  try{const saved=JSON.parse(sessionStorage.getItem('oak-active-server')||'null');if(saved&&typeof saved.key==='string'){ $('server-url').value=serverUrl(saved.base);$('server-key').value=saved.key;start('server');}}catch(_){}
}
