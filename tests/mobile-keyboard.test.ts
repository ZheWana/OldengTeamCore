import { expect, it } from "vitest";
import { keyboardBounds } from "../src/ui/mobile-keyboard";

it.each([
  [640,0,640,0,0,640],
  [410,0,410,230,0,410],
  [640,0,410,0,230,410],
  [640,0,640,230,230,410],
  [640,20,420,230,230,390],
  [640,20,350,230,270,350],
  [540,0,540,230,130,410]
])("fits the visible area without double-counting IME (%i,%i,%i,%i)",(layout,top,height,inset,gap,space)=>{
  expect(keyboardBounds(layout,640,top,height,inset)).toEqual({top,gap,height:space});
});
