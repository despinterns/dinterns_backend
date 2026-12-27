// One bounded, process-local slot per public read. Never use for account data.
export function publicRead<T>(load:()=>Promise<T>,ttlMs:number){
  let slot:{value:Promise<T>;until:number}|undefined;
  function read(){
    if(slot&&slot.until>Date.now())return slot.value;
    const value=Promise.resolve().then(load);
    slot={value,until:Infinity};
    // An older read may finish after an admin invalidation or a newer read.
    void value.then(()=>{
      if(slot?.value===value)slot.until=Date.now()+ttlMs;
    },()=>{
      if(slot?.value===value)slot=undefined;
    });
    return value;
  }
  return {read,clear(){slot=undefined;}};
}
