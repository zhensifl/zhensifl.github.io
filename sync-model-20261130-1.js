/* Mergeable daily counters. Each page instance owns its own monotonic stream. */
const ACTIVITY_FIELDS=['completed','reviews','new','spelling','attempts','correct','errors','listening'];
const countValue=value=>Math.max(0,Number(value)||0);
const uniqueIds=ids=>[...new Set(ids.map(String))].sort();
function maxCounts(a={},b={}){
  const out={ratings:{}};
  ACTIVITY_FIELDS.forEach(key=>out[key]=Math.max(countValue(a[key]),countValue(b[key])));
  ['again','hard','good','easy'].forEach(key=>out.ratings[key]=Math.max(countValue(a.ratings?.[key]),countValue(b.ratings?.[key])));
  return out;
}
function activityParts(row={},words={},day){
  if(row.sync)return structuredClone(row.sync);
  return {base:maxCounts(row),baseNewIds:Object.entries(words).filter(([,w])=>w.learnedOn===day).map(([id])=>id),streams:{}};
}
function materializeActivity(sync){
  const result=maxCounts(sync.base),newIds=new Set(sync.baseNewIds||[]);
  const legacyNew=Math.max(result.new,newIds.size);
  result.new=legacyNew;
  result.completed=Math.max(result.completed,result.reviews+legacyNew);
  const initialNew=newIds.size;
  for(const stream of Object.values(sync.streams)){
    ACTIVITY_FIELDS.filter(key=>key!=='new').forEach(key=>result[key]+=countValue(stream[key]));
    Object.keys(result.ratings).forEach(key=>result.ratings[key]+=countValue(stream.ratings?.[key]));
    (stream.newIds||[]).forEach(id=>newIds.add(String(id)));
  }
  result.new+=newIds.size-initialNew;
  return {...result,sync};
}
function mergeActivity(a,b,wordsA,wordsB,day){
  const left=activityParts(a,wordsA,day),right=activityParts(b,wordsB,day);
  const sync={base:maxCounts(left.base,right.base),baseNewIds:uniqueIds([...(left.baseNewIds||[]),...(right.baseNewIds||[])]),streams:{}};
  for(const id of new Set([...Object.keys(left.streams),...Object.keys(right.streams)])){
    const x=left.streams[id]||{},y=right.streams[id]||{};
    sync.streams[id]={...maxCounts(x,y),newIds:uniqueIds([...(x.newIds||[]),...(y.newIds||[])])};
  }
  return materializeActivity(sync);
}
function recordActivity(progress,day,actor,wordId,wasNew,hadError,errors,listening,rating,quick=false){
  const sync=activityParts(progress.activity[day],progress.words,day);
  const stream=sync.streams[actor]||{...maxCounts(),newIds:[]};
  stream.completed++;if(!quick){stream.spelling++;stream.attempts++;stream.correct+=hadError?0:1}
  stream.reviews+=wasNew?0:1;
  stream.errors+=countValue(errors);stream.listening+=listening?1:0;
  stream.ratings[rating]=(stream.ratings[rating]||0)+1;
  if(wasNew)stream.newIds=uniqueIds([...stream.newIds,wordId]);
  sync.streams[actor]=stream;
  progress.activity[day]=materializeActivity(sync);
}
function mergeSetting(a,b,key,fallback){
  const left=a.settingClocks?.[key],right=b.settingClocks?.[key];
  if(left!==undefined||right!==undefined){
    if(countValue(left)!==countValue(right))return countValue(left)>countValue(right)?a[key]:b[key];
    if(!countValue(left)&&countValue(a.settingsBaselineAt)!==countValue(b.settingsBaselineAt))return countValue(a.settingsBaselineAt)>countValue(b.settingsBaselineAt)?a[key]:b[key];
    return [a[key]??fallback,b[key]??fallback].sort((x,y)=>JSON.stringify(x).localeCompare(JSON.stringify(y)))[1];
  }
  return (countValue(a.updatedAt)>=countValue(b.updatedAt)?a[key]:b[key])??fallback;
}

/* Favorites are independent per-word LWW registers, including removal tombstones.
   Equal clocks prefer removal, then the greatest actor by code-unit order. */
function normalizeFavorites(input){
  const normalized={};
  if(!input||typeof input!=="object"||Array.isArray(input))return normalized;
  for(const id of Object.keys(input).sort((a,b)=>Number(a)-Number(b))){
    if(!/^[1-9]\d*$/.test(id)||!Number.isSafeInteger(Number(id)))continue;
    const value=input[id];
    if(!value||typeof value!=="object"||Array.isArray(value)||!Object.hasOwn(value,"saved")||typeof value.saved!=="boolean")continue;
    const updatedAt=Object.hasOwn(value,"updatedAt")&&value.updatedAt!==undefined?value.updatedAt:0;
    if(!Number.isSafeInteger(updatedAt)||updatedAt<0)continue;
    const actor=Object.hasOwn(value,"actor")&&typeof value.actor==="string"?value.actor:"";
    normalized[id]={saved:value.saved,updatedAt,actor};
  }
  return normalized;
}
function mergeFavorites(a,b){
  const left=normalizeFavorites(a),right=normalizeFavorites(b),merged={};
  for(const id of [...new Set([...Object.keys(left),...Object.keys(right)])].sort((a,b)=>Number(a)-Number(b))){
    const x=left[id],y=right[id];
    let winner=x||y;
    if(x&&y){
      if(x.updatedAt!==y.updatedAt)winner=x.updatedAt>y.updatedAt?x:y;
      else if(x.saved!==y.saved)winner=x.saved?y:x;
      else winner=x.actor>=y.actor?x:y;
    }
    merged[id]={...winner};
  }
  return merged;
}
function nextFavoriteClock(records,now=Date.now()){
  let latest=0;
  for(const record of Object.values(normalizeFavorites(records)))latest=Math.max(latest,record.updatedAt);
  if(latest===Number.MAX_SAFE_INTEGER)throw new RangeError("Favorite clock exceeds the safe integer range");
  const current=Number.isSafeInteger(now)&&now>=0?now:Date.now();
  return Math.max(current,latest+1);
}
function restoreFavorites(snapshot,current,actor,now=Date.now()){
  const imported=normalizeFavorites(snapshot),existing=normalizeFavorites(current),known=mergeFavorites(imported,existing),restored={};
  const updatedAt=nextFavoriteClock(known,now),restoreActor=typeof actor==="string"?actor:"";
  for(const id of Object.keys(known))restored[id]={saved:imported[id]?.saved===true,updatedAt,actor:restoreActor};
  return restored;
}

/* Reset/backup restore creates a new study-history epoch. A device with an
   older epoch cannot reintroduce records deliberately replaced elsewhere. */
function normalizeProgressEpoch(value){
  if(!value||typeof value!=="object"||!Number.isSafeInteger(value.updatedAt)||value.updatedAt<=0)return {updatedAt:0,actor:""};
  return {updatedAt:value.updatedAt,actor:typeof value.actor==="string"?value.actor:""};
}
function compareProgressEpoch(a,b){
  const left=normalizeProgressEpoch(a?.progressEpoch),right=normalizeProgressEpoch(b?.progressEpoch);
  return left.updatedAt!==right.updatedAt?Math.sign(left.updatedAt-right.updatedAt):left.actor===right.actor?0:left.actor>right.actor?1:-1;
}
function nextProgressEpoch(current,stored,actor,now=Date.now()){
  const latest=Math.max(normalizeProgressEpoch(current?.progressEpoch).updatedAt,normalizeProgressEpoch(stored?.progressEpoch).updatedAt);
  if(latest===Number.MAX_SAFE_INTEGER)throw new RangeError("Progress epoch exceeds the safe integer range");
  return {updatedAt:Math.max(Number.isSafeInteger(now)&&now>=0?now:Date.now(),latest+1),actor:typeof actor==="string"?actor:""};
}
function progressStateFingerprint(value){
  return JSON.stringify(value,(_key,entry)=>entry&&typeof entry==="object"&&!Array.isArray(entry)?Object.fromEntries(Object.keys(entry).sort().map(key=>[key,entry[key]])):entry);
}
