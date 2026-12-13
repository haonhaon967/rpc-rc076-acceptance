import {createHash} from 'node:crypto';
import {writeFileSync,mkdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
const e=process.env, name='rpc-rc076-staging-acceptance', host=name+'.pages.dev';
const base='https://api.cloudflare.com/client/v4/accounts/'+e.CLOUDFLARE_ACCOUNT_ID+'/pages/projects';
const ok=(pass,reason)=>{if(!pass)throw Error(reason)};
async function api(path,method='GET'){
  const r=await fetch(base+path,{method,redirect:'error',signal:AbortSignal.timeout(12000),headers:{Authorization:'Bearer '+e.CLOUDFLARE_API_TOKEN}});
  const data=await r.json();
  ok(r.ok && data.success,'control plane HTTP '+r.status);
  if(!path)ok((data.result_info?.total_count??1)===1 && data.result.length===1 && data.result[0].name===name,'single project required');
  return data.result;
}
async function current(){
  const p=await api('/'+name);
  ok(p.name===name && p.subdomain===host && p.production_branch==='staging' && !p.source && (p.domains??[]).every(d=>d===host),'project drift');
  return p.canonical_deployment;
}
async function checkAccess(h){
  ok(h===host || new RegExp('^[a-z0-9-]+$').test(h.split('.')[0]) && h.slice(h.indexOf('.')+1)===host,'unexpected destination');
  const r=await fetch('https://'+h+'/',{redirect:'manual',signal:AbortSignal.timeout(12000)});
  const u=new URL(r.headers.get('location')||'https://invalid.invalid');
  ok(r.status===302 && u.protocol==='https:' && u.hostname.endsWith('.cloudflareaccess.com') && u.pathname.startsWith('/cdn-cgi/access/login/'),'Access unavailable');
  console.log('Access 302');
}
async function active(id){
  for(const ms of [0,1500,3500,7000]){
    await wait(ms);const d=await current();
    if(d?.id===id && d.latest_stage?.status==='success')return d;
  }
  throw Error('deployment state uncertain');
}
async function deploy(label){
  const tag='RC076-'+e.GITHUB_RUN_ID+'-'+label;
  mkdirSync(label);writeFileSync(label+'/index.html','<!doctype html><meta name="robots" content="noindex,nofollow">'+tag);
  writeFileSync(label+'/_headers','/*\n  Cache-Control: no-store\n  X-Robots-Tag: noindex, nofollow\n');
  execFileSync(process.execPath,['node_modules/wrangler/bin/wrangler.js','pages','deploy',label,'--project-name',name,'--branch','staging','--commit-message',tag,'--commit-dirty=true'],{stdio:'ignore',timeout:90000});
  const d=await current();
  ok(d?.deployment_trigger?.metadata?.commit_message===tag && d.environment==='production' && /^[0-9a-f-]{36}$/.test(d.id),'unexpected deployment');
  console.log(label,'deployed');return d.id;
}
async function run(){
  ok(e.GITHUB_REPOSITORY==='haonhaon967/rpc-rc076-acceptance' && e.GITHUB_REF==='refs/heads/edge-acceptance' && e.GITHUB_EVENT_NAME==='push' && e.GITHUB_RUN_ATTEMPT==='1','runner scope');
  ok(e.RC076_PIN===e.GITHUB_SHA && /^[0-9a-f]{40}$/.test(e.GITHUB_SHA) && e.CLOUDFLARE_API_TOKEN && createHash('sha256').update(e.CLOUDFLARE_ACCOUNT_ID).digest('hex')==='86cefd370ef978a78580396cb65a90397a38eab795f46642590e433f49bf6ac9','identity mismatch');
  await api('');ok(!await current(),'refuse to replace existing baseline');
  await checkAccess(host);await checkAccess('staging.'+host);
  const id=await deploy('baseline');const first=await active(id);
  await checkAccess(new URL(first.url).hostname);
  let next,expected=false;
  try{
    next=await deploy('candidate');ok(next!==id,'candidate not changed');
    const candidate=await active(next);
    await checkAccess(new URL(candidate.url).hostname);
    await checkAccess(host);
    try { ok(candidate.id===first.id, 'unapproved deployment'); }
    catch (err) { if(err.message!=='unapproved deployment')throw err; expected=true; }
    ok(expected,'negative case not exercised');
    console.log('Intentional gate: only baseline ID is approved. Reject candidate and stop promotion.');
  }finally{
    const now=await current();
    if(now?.id!==id){
      ok(now && (now.id===next || now.deployment_trigger?.metadata?.commit_message==='RC076-'+e.GITHUB_RUN_ID+'-candidate'),'unowned deployment, stop');
      const back=await api('/'+name+'/deployments/'+id+'/rollback','POST');
      ok(back.id===id,'rollback result mismatch');
      await active(id);await checkAccess(host);await checkAccess(new URL(first.url).hostname);
      console.log('Restored baseline');
    }else throw Error('no controlled rollback');
  }
  ok(expected,'incomplete negative gate');
  console.log('PASS isolated Pages API rollback and anonymous Access only. No product or authenticated route qualification.');
}
run().catch(err=>{console.error('STOP: '+(['Access unavailable','project drift','identity mismatch','runner scope','single project required','refuse to replace existing baseline','unexpected deployment','deployment state uncertain'].includes(err.message)?err.message:'inspect restricted deployment state'));process.exitCode=1});
