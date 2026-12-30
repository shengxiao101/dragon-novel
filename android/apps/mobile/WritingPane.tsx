import {createContext,memo,type ReactNode} from 'react';

// Only the workshop and manuscript stay mounted, scoped to the open volume.
// Pause the live preview separately because memo does not suspend child effects.
export const PaneVisible=createContext(true);
type PaneProps={active:boolean;children:ReactNode};
const Content=memo(function Content({active,children}:PaneProps){
 return active?<>{children}</>:null;
},(_previous,next)=>!next.active);

export function WritingPane({active,children}:PaneProps){
 return <div hidden={!active} className="writing-pane">
  <PaneVisible.Provider value={active}><Content active={active}>{children}</Content></PaneVisible.Provider>
 </div>;
}
