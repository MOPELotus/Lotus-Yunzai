import {test,expect} from 'bun:test';import {mkdtemp,rm,lstat,readdir} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {createQqBotProfileCommands} from '../lib/adapters/qqbot-profiles.ts';import {createQqBotExecuteDestinations} from '../lib/adapters/qqbot-execute-destinations.ts';import type {ProtocolIncomingMessage} from '../lib/adapters/optional-protocol.ts';
test('destination ledger records only matching observed capabilities and preserves private signed targets across restart',async()=>{
 const root=await mkdtemp(join(tmpdir(),'lotus-execute-dest-')),signal=new AbortController().signal,profiles=createQqBotProfileCommands({directory:join(root,'profiles')});let ledger=createQqBotExecuteDestinations({directory:join(root,'destinations'),signal});
 const message:ProtocolIncomingMessage={scope:{adapter:'qqbot',instance:'x',account:'app'},conversation:{kind:'group',transportKind:'group',id:'group'},actor:'a',messageId:'actual-event',parts:[]};
 try{const cap=(await profiles.resolveProfileScope(message,signal))!,target={scope:message.scope,conversation:message.conversation,token:'a'.repeat(43)};
 expect(await ledger.observe(message,target,cap)).toBe(true);expect(await ledger.observe({...message,actor:'b'},target,cap)).toBe(false);expect(await ledger.observe(message,{...target,conversation:{...target.conversation,id:'other'}},cap)).toBe(false);
 await ledger.close();ledger=createQqBotExecuteDestinations({directory:join(root,'destinations'),signal});const entry=(await ledger.lookup(cap))!;expect(entry.target).toEqual(target);await entry.verify();expect(await ledger.lookup({...cap})).toBeUndefined();
 const files=await readdir(join(root,'destinations'));expect(files).toHaveLength(1);expect((await lstat(join(root,'destinations',files[0]!))).mode&0o777).toBe(0o600);
 await profiles.revokeProtocolScope(message.scope,message.conversation,message.actor,{eventId:'remove'});expect(entry.current()).toBe(false);await expect(entry.verify()).rejects.toThrow();const newCap=(await profiles.resolveProfileScope(message,signal))!;expect(await ledger.lookup(newCap)).toBeUndefined();
 expect(await ledger.observe({...message,messageId:'new-observed'},target,newCap)).toBe(true);expect(await ledger.lookup(newCap)).toBeDefined();
 }finally{await ledger.close();await profiles.close();await rm(root,{recursive:true,force:true});}
});
