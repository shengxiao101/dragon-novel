/** CSS follows the visible viewport; native insets handle IME and system bars on Android. */
export function installViewport(){
 const root=document.documentElement,viewport=window.visualViewport;
 let baseline=window.innerHeight,lastHeight=0,lastKeyboard:boolean|undefined,nativeKeyboard:boolean|undefined,frame=0;
 const editable=()=>document.activeElement?.matches('textarea,input:not([type=checkbox]):not([type=radio]),[contenteditable=true]')??false;
 const update=()=>{
  frame=0;
  if(viewport&&viewport.scale!==1)return; // Preserve browser pinch zoom.
  const height=Math.round(viewport?.height??window.innerHeight);
  const editing=editable();
  if(!editing)baseline=window.innerHeight;
  else baseline=Math.max(baseline,window.innerHeight);
  const keyboard=nativeKeyboard??(editing&&baseline-height>120);
  if(height!==lastHeight){root.style.setProperty('--viewport-height',height+'px');lastHeight=height}
  if(keyboard!==lastKeyboard){root.dataset.keyboard=String(keyboard);lastKeyboard=keyboard}
 };
 const schedule=()=>{if(!frame)frame=requestAnimationFrame(update)};
 const native=(event:Event)=>{nativeKeyboard=(event as Event&{keyboard?:boolean}).keyboard??(event as CustomEvent<{keyboard?:boolean}>).detail?.keyboard;schedule()};
 const rotate=()=>{baseline=window.innerHeight;schedule()};
 window.addEventListener('dragonViewport',native);window.addEventListener('resize',schedule);window.addEventListener('orientationchange',rotate);
 viewport?.addEventListener('resize',schedule);document.addEventListener('focusin',schedule);document.addEventListener('focusout',schedule);update();
 return ()=>{cancelAnimationFrame(frame);window.removeEventListener('dragonViewport',native);window.removeEventListener('resize',schedule);window.removeEventListener('orientationchange',rotate);viewport?.removeEventListener('resize',schedule);document.removeEventListener('focusin',schedule);document.removeEventListener('focusout',schedule)};
}
