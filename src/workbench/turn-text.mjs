// Desktop can append multiple user messages, asynchronous questions and
// answers to ONE native turn. Preserve its identity for paging and controls.
function userText(content) {
  const text=(content || []).filter(part=>part.type==='text').map(part=>part.text).join('\n');
  const reply=/^\s*<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>\s*$/.exec(text);
  if (!reply) return text;
  try {
    const rows=JSON.parse(reply[1]);
    if (Array.isArray(rows) && rows.length && rows.every(row=>typeof row?.questionItemId==='string' &&
        typeof row.question==='string' && typeof row.answer==='string' && row.answer.trim())) {
      return rows.map(({answer},i)=>rows.length===1 ? answer : (i+1)+'. '+answer).join('\n');
    }
  } catch { /* Keep literal user text if the wrapper is not a valid reply. */ }
  return text;
}

// Prefer completed live items or longer complete fragments, keeping the
// original position of an item already saved between two user messages.
function visibleItems(turn, stream) {
  const history=turn.items || [];
  if (turn.status!=='inProgress' || stream?.turnId!==turn.id || !stream.items.size) return history;
  const result=[], pending=new Map(stream.items);
  const savedIds=new Set(history.filter(item=>item.type==='agentMessage').map(item=>item.id));
  const append=(id,fragment)=>{
    if (fragment.text) result.push({...fragment,type:'agentMessage',id});
  };
  for (const item of history) {
    if (item.type!=='agentMessage' || !pending.has(item.id)) { result.push(item); continue; }
    for (const [id,fragment] of pending) {
      if (id===item.id) break;
      if (!savedIds.has(id)) { append(id,fragment); pending.delete(id); }
    }
    const live=pending.get(item.id);
    pending.delete(item.id);
    const useLive=live.text && (!item.text || live.completed || (!live.partial && live.text.length>=item.text.length));
    result.push(useLive ? {...item,...live} : item);
  }
  for (const [id,fragment] of pending) append(id,fragment);
  return result;
}

export function workbenchTurnText(turn, stream, activity) {
  const users=[], answers=[], progress=[], layout=[];
  let partial=false;
  for (const item of visibleItems(turn,stream)) {
    let role, text;
    if (item.type==='userMessage') { role='u'; text=userText(item.content); }
    else if (item.type==='plan') { role='p'; text=item.text; }
    else if (item.type==='agentMessage') {
      role=item.delivery==='async' ? 'q' : item.phase==='commentary' ? 'p' : 'a';
      text=item.text;
      if (item.partial) partial=true;
    }
    if (typeof text!=='string' || !text) continue;
    (role==='u' ? users : role==='a' ? answers : progress).push(text);
    layout.push([role,text.length]);
  }
  // Keep the compact single-exchange format. Complex turns carry only
  // ordered roles and UTF-16 lengths in addition to the original strings.
  const simple=/^u?p?a?$/.test(layout.map(([role])=>role).join(''));
  return {
    userText:users.join('\n\n'),
    assistantText:answers.join('\n\n'),
    progress:progress.join('\n\n') || (simple ? activity : ''),
    ...(!simple && {layout}),
    ...(partial && {liveTextPartial:true}),
  };
}
