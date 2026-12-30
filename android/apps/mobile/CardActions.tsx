import {t} from '../../../shared/language.mjs'
import {createContext, useCallback, useMemo, useContext, useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode} from 'react';
import {Copy, Pencil, Trash2, X} from 'lucide-react';
import './card-actions.css';

type Actions = {title: string; edit: () => void; copy?: () => void; remove: () => void};
type Active = {actions: Actions; source: HTMLElement};
type Press = {pointerId: number; x: number; y: number; timer: ReturnType<typeof setTimeout>};
type Controls = {bind: (actions: Actions) => HTMLAttributes<HTMLElement>; dismiss: () => boolean};

const Context = createContext<Controls | null>(null);
export const useCardActions = () => useContext(Context)!;
const interactive = 'button,a,input,select,textarea,label,[contenteditable=true],[role=button]';

function fromControl(target: EventTarget | null, card: HTMLElement) {
  const control = target instanceof Element ? target.closest(interactive) : null;
  return control && control !== card && card.contains(control);
}

export function CardActionsProvider({children}: {children: ReactNode}) {
  const [active, setActive] = useState<Active | null>(null);
  const selected = useRef<Active | null>(null);
  const pending = useRef<Press | null>(null);
  const suppressClick = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);

  const cancelPress = useCallback(() => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
  }, []);
  const dismiss = useCallback(() => {
    cancelPress();
    const current = selected.current;
    if (!current) return false;
    selected.current = null;
    dialog.current?.close();
    setActive(null);
    current.source.focus({preventScroll: true});
    return true;
  }, [cancelPress]);
  const open = useCallback((actions: Actions, source: HTMLElement) => {
    if (!source.isConnected || source.matches(':disabled') || selected.current) return;
    const target = {actions, source};
    selected.current = target;
    setActive(target);
  }, []);

  useEffect(() => {
    const move = (event: PointerEvent) => {
      const press = pending.current;
      if (press?.pointerId === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) cancelPress();
    };
    const stop = (event: PointerEvent) => {if (pending.current?.pointerId === event.pointerId) cancelPress()};
    const down = () => {
      // A new gesture can interact with the menu. The release from the opening gesture cannot.
      suppressClick.current = false;
      cancelPress();
    };
    const click = (event: MouseEvent) => {
      if (!suppressClick.current || !event.detail) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('pointermove', move, {capture: true, passive: true});
    window.addEventListener('pointerup', stop, true);
    window.addEventListener('pointercancel', stop, true);
    window.addEventListener('scroll', cancelPress, true);
    window.addEventListener('blur', cancelPress);
    window.addEventListener('click', click, true);
    return () => {
      cancelPress();
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', stop, true);
      window.removeEventListener('pointercancel', stop, true);
      window.removeEventListener('scroll', cancelPress, true);
      window.removeEventListener('blur', cancelPress);
      window.removeEventListener('click', click, true);
    };
  }, []);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => element.close();
  }, [active]);

  const bind = useCallback((actions: Actions): HTMLAttributes<HTMLElement> => ({
    'aria-haspopup': 'dialog',
    onPointerDown(event) {
      if (event.pointerType !== 'touch' || !event.isPrimary || fromControl(event.target, event.currentTarget)) return;
      const source = event.currentTarget;
      const {pointerId, clientX, clientY} = event;
      pending.current = {pointerId, x: clientX, y: clientY, timer: setTimeout(() => {
        pending.current = null;
        suppressClick.current = true;
        open(actions, source);
      }, 500)};
    },
    onContextMenu(event) {
      if (fromControl(event.target, event.currentTarget)) return;
      event.preventDefault();
      event.stopPropagation();
      if ((event.nativeEvent as PointerEvent).pointerType === 'touch' && !pending.current) return;
      if (pending.current) {
        cancelPress();
        suppressClick.current = true;
      }
      open(actions, event.currentTarget);
    },
    onKeyDown(event) {
      if (fromControl(event.target, event.currentTarget)) return;
      if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') {
        event.preventDefault();
        open(actions, event.currentTarget);
      }
    },
  }), [cancelPress,open]);
  const controls=useMemo(()=>({bind,dismiss}),[bind,dismiss]);

  const act = (action: 'edit' | 'copy' | 'remove') => {
    const current = selected.current;
    if (!current) return;
    selected.current = null;
    setActive(null);
    dialog.current?.close();
    current.actions[action]?.();
  };

  return <Context.Provider value={controls}>
    {children}
    {active && <dialog className="card-actions-dialog" ref={dialog} aria-labelledby="card-actions-title"
      onCancel={event => {event.preventDefault();dismiss()}}
      onClick={event => {if (event.target === event.currentTarget) dismiss()}}>
      <header>
        <h2 id="card-actions-title">{active.actions.title}</h2>
        <button className="icon" aria-label={t("关闭卡片菜单")} onClick={dismiss}><X size={20}/></button>
      </header>
      <button className="card-action" onClick={() => act('edit')}><Pencil size={19}/>{t("编辑")}</button>
      {active.actions.copy&&<button className="card-action" onClick={() => act('copy')}><Copy size={19}/>{t("复制预设")}</button>}
      <button className="card-action danger" onClick={() => act('remove')}><Trash2 size={19}/>{t("删除")}</button>
    </dialog>}
  </Context.Provider>;
}
