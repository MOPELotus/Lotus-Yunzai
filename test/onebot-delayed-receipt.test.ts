import {expect,test}from'bun:test';
import{OneBotCalls,type OneBotAction}from'../lib/adapters/onebot-calls.ts';

test('delayed send confirmation preserves original-photo callbacks without submitting twice',async()=>{
 for(const kind of ['reply','confirmed']as const){
  const calls=new OneBotCalls(),frames:OneBotAction[]=[],delivered:number[]=[];
  const send=(frame:OneBotAction)=>{frames.push(frame);setTimeout(()=>calls.receive({echo:frame.echo,status:'ok',retcode:0,data:{message_id:1517374951}}),5100);return true;};
  try{
   const callback=(id:number)=>{delivered.push(id)};
   const outcome=kind==='reply'?await calls.replyWithReceipt(send,{group_id:77,message:[{type:'image',data:{file:'fixture'}}]},undefined,undefined,callback)
    :await calls.sendConfirmed(send,{group_id:77},[{type:'image',data:{file:'fixture'}}],undefined,callback);
   expect(outcome).toBe(kind==='reply'?true:'confirmed');expect(delivered).toEqual([1517374951]);expect(frames).toHaveLength(1);
  }finally{calls.close();}
 }
},15000);
