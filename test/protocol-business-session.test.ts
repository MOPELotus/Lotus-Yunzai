import {expect,test} from "bun:test";
import {protocolBusinessSession} from "../lib/protocol-business-session.ts";
import {issueScopedBusinessIdentity} from "../lib/scoped-business-identity.ts";
import {protocolConversationKey} from "../lib/adapters/optional-protocol.ts";
const message={scope:{adapter:"qqbot",instance:"endpoint",account:"app"},conversation:{kind:"private" as const,id:"room"},actor:"openid",messageId:"opaque-message-id",parts:[]};
test("public protocol session keys separate accounts, conversations and actors without manufacturing QQ ids",()=>{
 const base=protocolBusinessSession({protocolMessage:message})!;
 expect(base.messageId).toBe("opaque-message-id");expect(base.actor).toBe("openid");expect(base.actorKey).toMatch(/^qqbot_[a-f0-9]{64}$/);
 for(const other of [{...message,actor:"other"},{...message,conversation:{...message.conversation,id:"other"}},{...message,scope:{...message.scope,account:"other"}}])expect(protocolBusinessSession({protocolMessage:other})?.key).not.toBe(base.key);
 expect(protocolBusinessSession({})).toBeUndefined();
 expect(protocolBusinessSession({protocolMessage:{...message,scope:{...message.scope,adapter:"icqq"}}})).toBeUndefined();
});
test("scoped protocol session rejects forged and wrong-conversation capabilities and stops on revoke",async()=>{
 let current=true;const life=new AbortController();
 const cap=issueScopedBusinessIdentity({protocolActor:message.actor,realmKey:"a".repeat(64),principal:"b".repeat(64),authRevision:"fixture-r1",conversationKey:protocolConversationKey(message),storageOwnerKey:"qqbot_"+"b".repeat(64),dataRoot:"/var/tmp/session-fixture",store:{} as never,current:()=>current,signal:life.signal});
 const session=protocolBusinessSession({protocolMessage:message,profileOwner:cap})!;await session.verify();
 expect(protocolBusinessSession({protocolMessage:message,profileOwner:{...cap}})).toBeUndefined();
 expect(protocolBusinessSession({protocolMessage:{...message,conversation:{...message.conversation,id:"other"}},profileOwner:cap})).toBeUndefined();
 expect(protocolBusinessSession({protocolMessage:{...message,actor:"other"},profileOwner:cap})).toBeUndefined();
 current=false;expect(session.current()).toBe(false);await expect(session.verify()).rejects.toMatchObject({name:"AbortError"});
});
