import {normalizePlanetSymbolCommand} from '../command-prefix.ts';
import type {Game} from '../../packages/account/index.ts';
export interface QqBotExecuteQuery {readonly command:string;readonly games:readonly (Game|'planet')[];readonly profileId?:number;readonly publicOnly:boolean}
/** Explicit reviewed query grammar: unmatched commands never reach a delegated registry. */
export function qqBotExecuteQuery(command:string):QqBotExecuteQuery|undefined{
 const raw=normalizePlanetSymbolCommand(command.trim());if(raw.length>512||/[\r\n\p{Cc}]/u.test(raw)||/(?:登录|注销|绑定|导入|导出|删除|清空|签到|兑换|购买|订阅|设置|开启|关闭|更新|刷新|确认|代操作|执行|验证码)/u.test(raw))return;
 const planet=/^#(?:星布谷地|谷地)(战绩|资料|图鉴|居民|抽卡记录|抽取记录)(?:\s*档案\s*([1-9]\d{0,2}))?$/u.exec(raw);
 if(planet)return{command:raw.replace(/^#谷地/u,'#星布谷地'),games:['planet'],profileId:planet[2]?Number(planet[2]):undefined,publicOnly:false};
 if(/^#星球名片(?:\s*档案\s*[1-9]\d{0,2})?$/u.test(raw))return{command:raw,games:['planet'],profileId:/档案\s*([1-9]\d{0,2})$/u.exec(raw)?.[1]?Number(/档案\s*([1-9]\d{0,2})$/u.exec(raw)![1]):undefined,publicOnly:false};
 const m=/^(#?(?:原神)?|\*|#星铁|[%％]|#(?:绝区零|zzz))(?:(全部|全|多))?(体力|树脂|开拓力|便笺|便签|查询体力|note)([1-9]\d{0,2})?$/iu.exec(raw);
 if(m){const games:readonly Game[]=m[1]==='*'||m[1]==='#星铁'?['sr']:/[%％]|绝区零|zzz/iu.test(m[1]!)?['zzz']:m[2]||m[3]==='体力'&&!m[1]?.includes('原神')?['gs','sr','zzz']:['gs'];return{command:raw,games,profileId:m[4]?Number(m[4]):undefined,publicOnly:false};}
 const game=/^(\*|#星铁|[%％]|#(?:绝区零|zzz)|&|#(?:谷地|星布谷地)|#(?:原神)?)(.+)$/iu.exec(raw);
 if(game&&/^(?:抽卡记录|抽取记录|抽卡分析|战绩|资料|居民|图鉴|月账|深渊|幻想真境剧诗|混沌回忆|虚构叙事|末日幻影|式舆防卫战|危局强袭战|[\p{L}\p{N}·]{1,30}面板)([1-9]\d{0,2})?$/u.test(game[2]!)){
  const id=/([1-9]\d{0,2})$/u.exec(game[2]!)?.[1];return{command:raw,games:[game[1]==='*'||game[1]==='#星铁'?'sr':/[%％]|绝区零|zzz/iu.test(game[1]!)?'zzz':game[1]==='&'||game[1]==='#谷地'||game[1]==='#星布谷地'?'planet':'gs'],profileId:id?Number(id):undefined,publicOnly:false};
 }
 if(/^#(?:天气[\p{L} ]{1,40}|[\p{L}\p{N}·]{1,30}(?:图鉴|攻略))$/u.test(raw))return{command:raw,games:[],publicOnly:true};
}
