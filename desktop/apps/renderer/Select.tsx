import {t} from '../../../shared/language.mjs'
import React,{useRef,useState} from 'react'
import * as Primitive from '@radix-ui/react-select'
import {Check,ChevronDown,ChevronUp} from 'lucide-react'

type Props={value:string|number;onChange:(event:{target:{value:string}})=>void;children:React.ReactNode;disabled?:boolean;className?:string;id?:string;title?:string;'aria-label'?:string}
/** One themed menu for all app selectors, including menus inside scrollable dialogs. */
export function Select({value,onChange,children,disabled,className='',...props}:Props){
  const [open,setOpen]=useState(false),trigger=useRef<HTMLButtonElement>(null)
  const options=React.Children.toArray(children).filter(React.isValidElement) as React.ReactElement<{value?:string|number;children:React.ReactNode;disabled?:boolean}>[]
  // Radix reserves an empty string for clearing; our forms intentionally offer “inherit”.
  const encode=(value:unknown)=>`v:${String(value??'')}`
  return <Primitive.Root value={encode(value)} onValueChange={next=>onChange({target:{value:next.slice(2)}})} disabled={disabled} open={open} onOpenChange={next=>{if(!next||!trigger.current?.matches(':disabled'))setOpen(next)}}>
    <Primitive.Trigger {...props} ref={trigger} data-value={String(value)} className={`dragon-select ${className}`}><Primitive.Value placeholder={t("请选择")}/><Primitive.Icon className="dragon-select-chevron"><ChevronDown size={15}/></Primitive.Icon></Primitive.Trigger>
    <Primitive.Portal><Primitive.Content data-dragon-select-content="" className="dragon-select-menu" position="popper" sideOffset={6} collisionPadding={12}>
      <Primitive.ScrollUpButton className="dragon-select-scroll"><ChevronUp size={15}/></Primitive.ScrollUpButton>
      <Primitive.Viewport className="dragon-select-options">{options.map(option=>{
        const optionValue=option.props.value??option.props.children
        return <Primitive.Item className="dragon-select-option" key={encode(optionValue)} value={encode(optionValue)} disabled={option.props.disabled}>
          <Primitive.ItemText>{option.props.children}</Primitive.ItemText><Primitive.ItemIndicator className="dragon-select-check"><Check size={14}/></Primitive.ItemIndicator>
        </Primitive.Item>
      })}</Primitive.Viewport>
      <Primitive.ScrollDownButton className="dragon-select-scroll"><ChevronDown size={15}/></Primitive.ScrollDownButton>
    </Primitive.Content></Primitive.Portal>
  </Primitive.Root>
}
