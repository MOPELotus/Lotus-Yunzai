import { prepareBuiltinFonts, builtinFontFallback } from './builtin-fonts.ts';
import type { CanvasRenderingContext2D as Context } from 'skia-canvas';
export function templateFont(ctx:Context,size:number,color:string,bold=false){prepareBuiltinFonts();ctx.font=`${bold?'bold ':''}${size}px ${builtinFontFallback}`;ctx.fillStyle=color;ctx.textBaseline='top';}
export function templateText(ctx:Context,text:unknown,x:number,y:number,width:number,size:number,color:string,bold=false){
 const value=String(text??'');templateFont(ctx,size,color,bold);
 while(size>10&&ctx.measureText(value).width>width){size--;templateFont(ctx,size,color,bold);}
 ctx.fillText(value,x,y);
}
export function templateLines(ctx:Context,text:unknown,width:number,size:number){
 templateFont(ctx,size,'#000');const out:string[]=[];let row='';for(const c of String(text??'')){if(c==='\n'||(row&&ctx.measureText(row+c).width>width)){out.push(row);row=c==='\n'?'':c;}else row+=c;}if(row)out.push(row);return out;
}
export function templateBox(ctx:Context,x:number,y:number,w:number,h:number,color:string,r=12){ctx.fillStyle=color;ctx.beginPath();ctx.roundRect(x,y,w,h,r);ctx.fill();}
export async function boundedTemplate<T extends {png:Buffer}>(image:Promise<T>,options:{signal?:AbortSignal;inlineImageByteLimit?:number}){
 options.signal?.throwIfAborted();const result=await image;options.signal?.throwIfAborted();
 if(options.inlineImageByteLimit!==undefined&&result.png.byteLength>options.inlineImageByteLimit)throw new RangeError('IMAGE_TOO_LARGE');
 return result;
}
