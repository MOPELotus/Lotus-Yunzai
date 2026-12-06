import {expect,test} from 'bun:test';
import {createMiyousheShopCatalog} from '../lib/miyoushe-shop-catalog.ts';
import {matchesTrackingGood} from '../lib/miyoushe-shop-tracking.ts';
const row={goods_id:'2026110412704',goods_name:'【原神】原石*60',type:2,price:1800,total:0,status:'online',unlimit:false,next_time:1796814000,now_time:1796572628,end:'1797418800',account_cycle_type:'forever',account_cycle_limit:1};
const rule={game:'hk4e',itemType:2 as const,mode:'category' as const,maxPrice:null,goodsIds:[],names:[],keywords:['原石'],followSameName:true};
test('official listing without game fields hydrates detail before tracker matching and preserves next sale',async()=>{
 const routes:string[]=[];
 const catalog=createMiyousheShopCatalog({async transport(url){
  routes.push(url.pathname);
  return Response.json({retcode:0,data:url.pathname.endsWith('/list')?{total:1,list:[row]}:{...row,game:'hk4e',game_biz:'hk4e_cn',sale_start_time:'1796209200'}});
 }});
 const page=await catalog.list({qq:'42',profileId:1},new URLSearchParams({game:'hk4e'}));
 expect(routes).toHaveLength(2);expect(page.goods[0]!.gameBiz).toBe('hk4e_cn');
 expect(matchesTrackingGood(rule,page.goods[0]!)).toBe(true);
 expect(page.goods[0]!.opensAt).toBe(1796814000000);
});
test('detail identity is not inferred from requested game or product name',async()=>{
 const catalog=createMiyousheShopCatalog({async transport(url){return Response.json({retcode:0,data:url.pathname.endsWith('/list')?{total:1,list:[row]}:{...row,game:'hkrpg',game_biz:'hkrpg_cn'}});}});
 const page=await catalog.list({qq:'42',profileId:1},new URLSearchParams({game:'hk4e'}));
 expect(matchesTrackingGood(rule,page.goods[0]!)).toBe(false);
});
test('missing or unreadable required identity fails polling instead of reporting no matching stock',async()=>{
 for(const unavailable of [false,true]){
  const catalog=createMiyousheShopCatalog({async transport(url){return url.pathname.endsWith('/list')?Response.json({retcode:0,data:{total:1,list:[row]}}):unavailable?new Response('',{status:403}):Response.json({retcode:0,data:row});}});
  await expect(catalog.list({qq:'42',profileId:1},new URLSearchParams({game:'hk4e'}))).rejects.toMatchObject({status:502});
 }
});
