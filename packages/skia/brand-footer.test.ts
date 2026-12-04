import { expect, test } from 'bun:test';
import type { CanvasRenderingContext2D } from 'skia-canvas';
import { brandFooterText, captureBrandFooter } from './brand-footer.ts';
test('game signatures normalize known suffixes and explicit game overrides stale names', () => {
 expect(brandFooterText('Created By Lotus-Yunzai')).toBe('Lotus-Yunzai');
 expect(brandFooterText('Lotus-Yunzai · StarRail')).toBe('Lotus-Yunzai · 崩坏：星穹铁道');
 expect(brandFooterText('Lotus-Yunzai · ZZZ','原神')).toBe('Lotus-Yunzai · 原神');
 expect(brandFooterText('Lotus-Yunzai · 图鉴 · 1/7','星布谷地')).toBe('Lotus-Yunzai · 星布谷地');
});
function fixture(scale:number){
 let t={a:scale,b:0,c:0,d:scale,e:7,f:11};const stack:any[]=[];const calls:any[]=[];
 const ctx:any={font:'old',textAlign:'left',textBaseline:'top',globalAlpha:.3,globalCompositeOperation:'multiply',fillStyle:'red',
 getTransform:()=>({...t}),setTransform(a:number,b:number,c:number,d:number,e:number,f:number){t={a,b,c,d,e,f};},
 measureText(){throw Error('no readback');},save(){stack.push({...t,font:ctx.font});},restore(){const old=stack.pop();t={a:old.a,b:old.b,c:old.c,d:old.d,e:old.e,f:old.f};ctx.font=old.font;},
 fillText(...args:unknown[]){calls.push({args,font:ctx.font,transform:{...t},align:ctx.textAlign,color:ctx.fillStyle,alpha:ctx.globalAlpha});}};
 return {ctx:ctx as CanvasRenderingContext2D,calls,nested(a:number){t.a*=a;t.d*=a;}};
}
test('footer normalization follows raster transforms without touching a body mention or duplicating signatures',()=>{
 for(const scale of [1,.25]){
  const {ctx,calls,nested}=fixture(scale);const original=ctx.fillText;
  const restore=captureBrandFooter(ctx,2440,2000,4,'绝区零');nested(4);
  ctx.fillText('Lotus-Yunzai',40,350);ctx.fillText('Created By Lotus-Yunzai',100,470);ctx.fillText('Lotus-Yunzai · ZZZ',100,480);
  expect(calls).toHaveLength(2);expect(calls[0].args).toEqual(['Lotus-Yunzai',40,350]);
  expect(calls[1].args).toEqual(['Lotus-Yunzai · 绝区零',305,490,586]);expect(calls[1].font).toContain('normal 14px');
  expect(calls[1].transform.a).toBe(scale*4);expect(calls[1].alpha).toBe(1);
  restore();expect(ctx.fillText).toBe(original);
 }
});
test('wide templates keep their own logical footer size rather than scaling typography with the canvas width',()=>{
 const {ctx,calls,nested}=fixture(1);
 const restore=captureBrandFooter(ctx,6384,2320,4,'原神');nested(4*1.4);
 ctx.fillText('Lotus-Yunzai · Genshin',570,400);
 expect(calls).toHaveLength(1);
 expect(Number.parseFloat(calls[0].font.replace('normal ',''))).toBeCloseTo(19.6);
 expect(calls[0].args[0]).toBe('Lotus-Yunzai · 原神');
 restore();
});
