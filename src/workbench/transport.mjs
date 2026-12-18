import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { simulatorCommandPrefix, validateWorkbenchArgs, workbenchOperations } from './contract.mjs';
import { createSnapshotClient, createSnapshotPeer, snapshotQueries } from './sync.mjs';

const fail = (status,message,code) => Object.assign(new Error(message),{status,...(code && {code})});
const invalidTransport = () => fail(503,'工作台插件需要返回消息传输接口 send({sessionId,text})。','invalid_transport');
const validSession = id => typeof id==='string' && id.length<=1024 && Boolean(id.trim());
const record = value => value!==null && typeof value==='object' && !Array.isArray(value);
const validId = id => typeof id==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const errorStatus = status => Number.isInteger(status) && status>=400 && status<=599;
const unknownOutcome = () => fail(409,'操作的受理结果待确认，请刷新工作台核对后再继续。','outcome_unknown');

export function publicTransportCode(error) {
  if (error.status===409 && error.code==='outcome_unknown') return error.code;
  if ([502,503,504].includes(error.status) && error.code==='transport_unavailable') return error.code;
}

function encode(sessionId, operation, data) {
  return {sessionId,text:simulatorCommandPrefix+operation+'\n'+JSON.stringify(data)};
}

export function decodeTransportMessage(message) {
  if (!record(message) || !validSession(message.sessionId) || typeof message.text!=='string') return null;
  const text=message.text.trimStart();
  if (!text.startsWith(simulatorCommandPrefix)) return null;
  const separator=text.indexOf('\n');
  if (separator===-1) return null;
  try {
    const data=JSON.parse(text.slice(separator+1));
    if (!record(data) || !validId(data.id)) return null;
    return {operation:text.slice(simulatorCommandPrefix.length,separator).trimEnd(),data};
  } catch { return null; }
}

// Only explicit, public peer errors cross the message boundary. Transport
// exceptions can contain credentials or addresses and do not establish whether
// an upstream write ran.
function publicFailure(error, writing) {
  if (errorStatus(error?.status) && typeof error.message==='string' && error.message.trim()) {
    return {status:error.status,message:error.message,code:publicTransportCode(error)};
  }
  if (writing) return publicFailure(unknownOutcome(),false);
  return {status:500,message:'对端暂时无法处理工作台请求。'};
}

export function transportErrorReply(sessionId,id,error,writing=false) {
  return encode(sessionId,'reply',{id,error:publicFailure(error,writing)});
}

export function createTransportPeer(sendSimulatorCommand,{local=false}={}) {
  const snapshot=createSnapshotPeer();
  return async function receive(message,scope) {
    const frame=decodeTransportMessage(message);
    if (!frame || frame.operation==='reply') throw fail(400,'工作台请求消息格式无效。');
    const {operation,data:{id,args}}=frame;
    let writing=false;
    try {
      if (!workbenchOperations.includes(operation)) throw fail(404,'工作台操作不存在。');
      if (Object.hasOwn(frame.data,'v') || Object.hasOwn(frame.data,'b')) {
        const body=await snapshot(JSON.stringify([scope,message.sessionId]),operation,frame.data,
          query=>sendSimulatorCommand(simulatorCommandPrefix+operation,query,{compactHistory:!local}));
        return encode(message.sessionId,'reply',{id,...body});
      }
      // Unversioned messages from previous clients still use the original envelope.
      validateWorkbenchArgs(operation,args);
      writing=Object.hasOwn(args,'requestId');
      const result=await sendSimulatorCommand(simulatorCommandPrefix+operation,args);
      if (result===undefined) throw Error('Missing result');
      return encode(message.sessionId,'reply',{id,result});
    } catch (error) {
      return transportErrorReply(message.sessionId,id,error,writing);
    }
  };
}

export async function createTransportBackend(createBackend,{sessionId,timeoutMs=25_000,unversionedDirectory=false}={}) {
  if (typeof createBackend!=='function' || (sessionId!==undefined && !validSession(sessionId)) ||
      !Number.isInteger(timeoutMs) || timeoutMs<1 || timeoutMs>2_147_483_647) throw invalidTransport();
  const pending=new Map(), snapshots=createSnapshotClient();
  let session, closed=false, closing;

  function take(id) {
    const call=pending.get(id);
    if (call) { clearTimeout(call.timer);pending.delete(id); }
    return call;
  }

  function onMessage(message) {
    if (closed || !session || message?.sessionId!==session) return;
    const frame=decodeTransportMessage(message);
    if (frame?.operation!=='reply') return;
    const {id,error}=frame.data;
    const call=take(id);
    if (!call) return;
    const hasResult=Object.hasOwn(frame.data,'result'), hasError=Object.hasOwn(frame.data,'error');
    if (!call.snapshot && hasResult && !hasError && Object.keys(frame.data).length===2) call.resolve(frame.data);
    else if (call.snapshot && !hasResult && !hasError) {
      call.resolve(frame.data);
    } else if (!hasResult && record(error) && errorStatus(error.status) && typeof error.message==='string' && error.message.trim()) {
      if (call.snapshot && error.status===400 && error.message==='工作台操作参数无效。') {
        call.reject(fail(502,'接收端不支持增量同步，请升级接收端 Codex Proxy。','transport_unavailable'));
      } else call.reject(fail(error.status,error.message,publicTransportCode(error)));
    } else call.reject(call.writing ? unknownOutcome() : fail(502,'对端返回了无效的工作台答复。','transport_unavailable'));
  }

  const channel=await createBackend(Object.freeze({onMessage}));
  // Legacy directory deployments also had a send method, with incompatible
  // arguments. Uploaded packages already declare their API version.
  const legacy=unversionedDirectory && ['projects','threads','content','read'].every(op=>typeof channel?.[op]==='function');
  if (!channel || typeof channel.send!=='function' || legacy ||
      (channel.dispose!==undefined && typeof channel.dispose!=='function') ||
      (channel.sessionId!==undefined && !validSession(channel.sessionId))) {
    if (typeof channel?.dispose==='function') { try { await channel.dispose(); } catch {} }
    throw invalidTransport();
  }
  session=channel.sessionId ?? sessionId ?? 'workbench-'+randomUUID();

  function exchange(operation,body,slowQuery,snapshot=false) {
    if (closed) return Promise.reject(fail(503,'工作台消息传输已关闭。'));
    const id=randomBytes(12).toString('base64url'), envelope=encode(session,operation,{id,...body});
    const deferred=Promise.withResolvers(), writing=Boolean(body.args && Object.hasOwn(body.args,'requestId'));
    const rejectDelivery=(status,text) => {
      const call=take(id);
      if (call) call.reject(writing ? unknownOutcome() : fail(status,text,'transport_unavailable'));
    };
    const timer=setTimeout(()=>rejectDelivery(504,'等待工作台答复超时，请检查机器人回调、接收端版本和插件的收件通道。'),slowQuery ? 90_000 : timeoutMs);
    pending.set(id,{...deferred,writing,timer,snapshot});
    // Register before send: the peer can call onMessage synchronously. An
    // acknowledgement of delivery can also arrive after the actual result.
    try {
      Promise.resolve(channel.send(envelope)).catch(()=>rejectDelivery(503,'工作台消息未能送达。'));
    } catch { rejectDelivery(503,'工作台消息未能送达。'); }
    return deferred.promise;
  }
  const backend=Object.fromEntries(workbenchOperations.map(op=>[op,async (args={},slowQuery,onRevision)=>{
    validateWorkbenchArgs(op,args);
    if (snapshotQueries.has(op)) {
      let earliest=0;
      return snapshots.query(op,args,async body=>{
        // A cache miss can require one repair inside the same scheduler slot.
        // Give a slow channel the same minimum spacing as the UI.
        if (slowQuery && earliest>Date.now()) await delay(earliest-Date.now());
        earliest=Date.now()+1500;
        return exchange(op,body,slowQuery,true);
      },onRevision);
    }
    if (op==='read') return (await exchange(op,{args},slowQuery)).result;
    snapshots.afterWrite();
    try {
      const {result}=await exchange(op,{args},slowQuery);
      if (op==='forkThread') snapshots.rememberFork(args,result?.thread?.id);
      return result;
    }
    finally { snapshots.afterWrite(); }
  }]));
  backend.dispose=()=>{
    if (!closed) {
      closed=true;
      snapshots.clear();
      for (const id of pending.keys()) {
        const call=take(id);
        call.reject(call.writing ? unknownOutcome() : fail(503,'工作台消息传输已关闭。'));
      }
      closing=Promise.resolve().then(()=>channel.dispose?.());
    }
    return closing;
  };
  return backend;
}
