import type { PdfRect } from "./book-annotations";

export const fullPage: PdfRect = [0,0,1,1];

/** Scan a small unfiltered RGBA preview. Only trim a consistent paper border. */
export function detectMargins({data,width,height}: Pick<ImageData,"data"|"width"|"height">): PdfRect {
  if (width<16 || height<16 || data.length!==width*height*4) return fullPage;
  const corners = [0,width-1,width*(height-1),width*height-1];
  const paper = [0,1,2].map(c=>corners.reduce((sum,i)=>sum+data[i*4+c],0)/4);
  const differs = (i:number) => Math.max(Math.abs(data[i]-paper[0]),Math.abs(data[i+1]-paper[1]),Math.abs(data[i+2]-paper[2]))>12;
  if (Math.min(...paper)<150 || corners.some(i=>differs(4*i))) return fullPage;
  let left=width, right=0, top=height, bottom=0, ink=0;
  for (let y=0;y<height;y++) {
    for (let x=0;x<width;x++) {
      if (!differs((y*width+x)*4)) continue;
      ink++;
      left=Math.min(left,x); right=Math.max(right,x+1);
      top=Math.min(top,y); bottom=Math.max(bottom,y+1);
    }
  }
  const area=width*height;
  if (ink<area*.001 || ink>area*.96 || (right-left)*(bottom-top)<area*.15) return fullPage;
  const x=Math.max(0,left/width-.018), y=Math.max(0,top/height-.018);
  const w=Math.min(1,right/width+.018)-x, h=Math.min(1,bottom/height+.018)-y;
  return w>=.94 ? fullPage : [x,y,w,h];
}

/** Stage coordinates are always original-page coordinates, even when clipped. */
export function stageRect([x,y,w,h]: PdfRect): PdfRect {
  return [-x/w,-y/h,1/w,1/h];
}
