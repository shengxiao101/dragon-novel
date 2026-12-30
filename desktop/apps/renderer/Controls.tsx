import {t} from '../../../shared/language.mjs'
import React, { createContext, useContext, useCallback, useRef, useState, useEffect } from 'react'
import { X, Feather } from 'lucide-react'
export function useSingleAction() {
  const lock = useRef(false)
  const [pending, setPending] = useState(false)
  async function once<T>(task: () => Promise<T>) {
    if (lock.current) return
    lock.current = true
    setPending(true)
    try { return await task() }
    finally { lock.current = false; setPending(false) }
  }
  return { pending, once }
}
export function Button({
  children,
  onClick,
  variant = 'secondary',
  disabled = false,
  className = '',
  type = 'button',
  title,
}: any) {
  return (
    <button
      type={type}
      className={`button ${variant} ${className}`}
      onClick={onClick}
      disabled={disabled}
      title={title}
    >
      {children}
    </button>
  )
}
type EditorState = { dirty: boolean; saving: boolean }
const EditorContext = createContext<{ state: React.MutableRefObject<EditorState>; close: () => void } | null>(
  null,
)
export function useModalEditor(dirty: boolean, saving: boolean, cancel: () => void) {
  const context = useContext(EditorContext),
    ref = context?.state
  React.useLayoutEffect(() => {
    if (ref) ref.current = { dirty, saving }
    return () => {
      if (ref) ref.current = { dirty: false, saving: false }
    }
  }, [ref, dirty, saving])
  return context?.close ?? cancel
}
export function Modal({ title, description, children, onClose, wide = false, className = '', dirty = false, saving = false }: any) {
  const editor = useRef<EditorState>({ dirty: false, saving: false })
  const [confirm, setConfirm] = useState(false)
  const close = useCallback(() => {
    if (saving || editor.current.saving) return
    if (dirty || editor.current.dirty) {
      setConfirm(true)
      return
    }
    onClose()
  }, [onClose, dirty, saving])
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !e.defaultPrevented &&
        !document.querySelector('[data-dragon-select-content]') &&
        !e.isComposing
      ) {
        e.preventDefault()
        if (confirm) setConfirm(false)
        else close()
      }
    }
    document.addEventListener('keydown', fn)
    return () => document.removeEventListener('keydown', fn)
  }, [close, confirm])
  return (
    <div
      className="modal-scrim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) confirm ? setConfirm(false) : close()
      }}
    >
      <section
        className={`modal ${wide ? 'wide' : ''} ${className}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        inert={confirm}
      >
        <header>
          <div>
            <span className="eyebrow">DRAGON NOVEL</span>
            <h2>{title}</h2>
            {description && <p>{description}</p>}
          </div>
          <button className="icon-button" onClick={close} aria-label={t("关闭弹窗")}>
            <X size={19} />
          </button>
        </header>
        <EditorContext.Provider value={{ state: editor, close }}>{children}</EditorContext.Provider>
      </section>
      {confirm && (
        <section
          role="alertdialog"
          className="modal leave-editor"
          aria-modal="true"
          aria-label={t("放弃未保存的修改？")}
        >
          <h2>{t("放弃未保存的修改？")}</h2>
          <footer className="modal-actions">
            <Button onClick={onClose}>{t("放弃修改")}</Button>
            <button className="button primary" autoFocus onClick={() => setConfirm(false)}>
              {t("继续编辑")}
            </button>
          </footer>
        </section>
      )}
    </div>
  )
}
export function Empty({ icon: Icon = Feather, title, description, action }: any) {
  return (
    <div className="empty">
      <div className="empty-emblem">
        <Icon size={30} strokeWidth={1.3} />
      </div>
      <h3>{title}</h3>
      <p>{description}</p>
      {action}
    </div>
  )
}
