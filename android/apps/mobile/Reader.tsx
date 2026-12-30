import {t} from '../../../shared/language.mjs'
import {memo, useMemo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties} from 'react';
import {ArrowLeft, BookOpen, ChevronLeft, ChevronRight, List, Minus, Moon, MoreHorizontal, Plus, SlidersHorizontal, Sun, X} from 'lucide-react';
import {request} from './bridge';
import './reader.css';

import type {ReadingSession} from './reader-session';

type Theme = 'paper' | 'light' | 'mint' | 'dark';
type Preferences = {theme:Theme;dayTheme:Exclude<Theme,'dark'>;font:number;spacing:number;inset:number};
const spacingOptions=['紧凑','适中','宽松'];
const insetOptions=['窄','标准','宽'];
const defaults:Preferences={theme:'paper',dayTheme:'paper',font:20,spacing:1,inset:1};
const themes = {paper: '护眼', light: '浅色', mint: '青瓷', dark: '夜间'} as const;
const minFont = 16;
const maxFont = 30;
const preferenceKey = 'dragon-reading-preferences';
function readPreferences(): Preferences {
  try {
    const value = JSON.parse(localStorage.getItem(preferenceKey) ?? '{}');
    const theme:Theme=Object.keys(themes).includes(value.theme)?value.theme:'paper';
    const day=theme==='dark'?value.dayTheme:theme;
    return {
      theme,dayTheme:day==='light'||day==='mint'?day:'paper',
      font:Number.isInteger(value.font)&&value.font>=minFont&&value.font<=maxFont?value.font:defaults.font,
      spacing:[0,1,2].includes(value.spacing)?value.spacing:defaults.spacing,
      inset:[0,1,2].includes(value.inset)?value.inset:defaults.inset,
    };
  } catch {return defaults}
}

type Page = {text: string} | {error: string};
type MenuPage = 'actions' | 'directory' | 'appearance';
type Anchor = {index: number; offset: number; relative?: boolean};
const bufferSize = 2;
const chapterName = (number: number) => `第 ${number} 章`;
const proseHeading = (text: string) => text.trimStart().match(/^#{1,6}[^\S\r\n]+([^\r\n]+)/u)?.[1].trim();

function proseParts(text: string) {
  const lines = text.trim().split(/\r\n?|\n/u);
  const title = proseHeading(lines[0]);
  return {title, paragraphs: (title ? lines.slice(1) : lines).map(line => line.trim()).filter(Boolean)};
}

const ChapterText = memo(function ChapterText({number, text}: {number: number; text: string}) {
  const {title, paragraphs} = proseParts(text);
  return <>
    <h1>{title ?? chapterName(number)}</h1>
    {paragraphs.length ? paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)
      : <p className="reader-message">{t("本章暂无正文。")}</p>}
  </>;
});

export function Reader({projectId, bookTitle, session, close}: {
  projectId: string; bookTitle: string; session: ReadingSession; close: () => void;
}) {
  const {chapters, start, text} = session;
  const [center, setCenter] = useState(start);
  const [currentIndex, setCurrentIndex] = useState(start);
  const [pages, setPages] = useState<Record<number, Page>>({});
  const [menu, setMenu] = useState<MenuPage | null>(null);
  const [preferences, setPreferences] = useState(readPreferences);
  const dialog = useRef<HTMLDialogElement>(null);
  const stream = useRef<HTMLDivElement>(null);
  const progress=useRef<HTMLProgressElement>(null),progressLabel=useRef<HTMLSpanElement>(null);
  const seek=useRef<HTMLInputElement>(null),seekValue=useRef<HTMLOutputElement>(null);
  const geometry=useRef<{index:number;top:number;height:number}[]>([]);
  const viewportHeight=useRef(0),lastPercent=useRef(0),visibleIndex=useRef(start);
  const scrollFrame=useRef<number|null>(null);
  const [directoryStart,setDirectoryStart]=useState(0);
  const directorySize=60;
  const directoryCurrent = useRef<HTMLButtonElement>(null);
  const menuHeading = useRef<HTMLHeadingElement>(null);
  const pendingScroll = useRef<Anchor | null>({index: start, offset: 0});
  const inflight = useRef(new Set<number>());
  const mounted = useRef(false);
  const touchStart = useRef<{id: number; x: number; y: number; time: number} | null>(null);
  const lastTouch = useRef(-Infinity);
  const first = Math.max(0, center - bufferSize);
  const last = Math.min(chapters.length - 1, center + bufferSize);
  const bounds = useRef({first, last});
  bounds.current = {first, last};
  const current = chapters[currentIndex];
  const currentPage = pages[currentIndex];
  const currentText = currentIndex === start ? text : currentPage && 'text' in currentPage ? currentPage.text : '';
  const currentTitle = useMemo(()=>proseHeading(currentText),[currentText]) ?? chapterName(current.number);

  useLayoutEffect(() => {
    const element = dialog.current!;
    mounted.current = true;
    element.showModal();
    stream.current?.focus({preventScroll: true});
    return () => {
      mounted.current = false;
      if(scrollFrame.current!==null)cancelAnimationFrame(scrollFrame.current);
      element.close();
    };
  }, []);

  const measure=()=>{
    const box=stream.current;
    if(!box)return;
    viewportHeight.current=box.clientHeight;
    geometry.current=Array.from(box.querySelectorAll<HTMLElement>('[data-chapter-index]'),node=>({
      index:Number(node.dataset.chapterIndex),top:node.offsetTop,height:node.offsetHeight,
    }));
  };
  const locate=()=>{
    const box=stream.current;
    if(!box)return null;
    const top=box.scrollTop,line=top+Math.min(36,viewportHeight.current*.08);
    const chapter=geometry.current.find(item=>item.top+item.height>line);
    return chapter?{chapter,offset:top-chapter.top}:null;
  };
  const rememberPosition=(relative=false)=>{
    if(pendingScroll.current)return;
    const visible=locate();
    if(visible)pendingScroll.current={index:visible.chapter.index,
      offset:relative?visible.offset/Math.max(1,visible.chapter.height):visible.offset,relative};
  };
  const syncPosition=(recenter=true)=>{
    const visible=locate();
    if(!visible)return;
    const {chapter,offset}=visible,index=chapter.index;
    const extent=chapter.height-viewportHeight.current;
    const percent=extent<=0?100:Math.min(100,Math.max(0,Math.round(100*offset/extent)));
    if(seek.current){
      seek.current.disabled=extent<=0;
      if(seek.current.valueAsNumber!==percent)seek.current.valueAsNumber=percent;
      if(seekValue.current&&seekValue.current.textContent!==percent+'%')seekValue.current.textContent=percent+'%';
    }
    if(lastPercent.current!==percent){
      lastPercent.current=percent;
      if(progress.current)progress.current.value=percent;
      if(progressLabel.current)progressLabel.current.textContent=percent+'%';
    }
    if(visibleIndex.current!==index){visibleIndex.current=index;setCurrentIndex(index)}
    if(recenter&&((index===bounds.current.first&&index>0)||(index===bounds.current.last&&index<chapters.length-1))){
      rememberPosition();setCenter(index);
    }
  };
  useLayoutEffect(()=>{
    measure();
    const anchor=pendingScroll.current;
    if(anchor){
      const node=geometry.current.find(item=>item.index===anchor.index);
      pendingScroll.current=null;
      if(node&&stream.current)stream.current.scrollTop=node.top+anchor.offset*(anchor.relative?node.height:1);
    }
    syncPosition(false);
  },[pages,first,last,preferences.font,preferences.spacing,preferences.inset,menu]);
  useEffect(()=>{
    const observer=new ResizeObserver(()=>{measure();if(!pendingScroll.current)syncPosition(false)});
    if(stream.current)observer.observe(stream.current);
    return()=>observer.disconnect();
  },[]);

  const load = async (index: number) => {
    if (index === start || inflight.current.has(index)) return;
    inflight.current.add(index);
    const {volume, number} = chapters[index];
    let page: Page;
    try {
      const record = await request('chapter.read', {projectId, volume, number,textOnly:true});
      page = {text: record.text};
    } catch (error) {
      page = {error: error instanceof Error ? error.message : '读取章节失败'};
    } finally {
      inflight.current.delete(index);
    }
    if (!mounted.current || index < bounds.current.first || index > bounds.current.last) return;
    rememberPosition();
    setPages(old => ({...old, [index]: page}));
  };
  useEffect(() => {
    setPages(old => {
      const entries = Object.entries(old);
      const kept = entries.filter(([index]) => Number(index) >= first && Number(index) <= last);
      return entries.length === kept.length ? old : Object.fromEntries(kept);
    });
    let active=true;
    const nearby=[center-1,center+1,center-2,center+2,center].filter(index=>index>=first&&index<=last&&!pages[index]&&index!==start);
    // Yield between neighboring chapters so opening the reader does not queue four database reads.
    void (async()=>{
      const priority=center===start?nearby:[center,...nearby.filter(index=>index!==center)];
      for(const index of priority){
        if(!active)return;
        if(!pages[index])await load(index);
      }
    })();
    return()=>{active=false};
  }, [first,last,center]);

  useLayoutEffect(() => {
    if (menu === 'directory') {
      directoryCurrent.current?.focus({preventScroll: true});
      directoryCurrent.current?.scrollIntoView({block: 'nearest'});
    } else if (menu) menuHeading.current?.focus({preventScroll: true});
  }, [menu,directoryStart]);

  const hideMenu = () => {
    setMenu(null);
    stream.current?.focus({preventScroll: true});
  };
  const jumpTo = (index: number) => {
    if (index < 0 || index >= chapters.length) return;
    pendingScroll.current = {index, offset: 0};
    if(index===center){
      const target=geometry.current.find(item=>item.index===index);
      if(target&&stream.current){stream.current.scrollTop=target.top;pendingScroll.current=null;syncPosition(false)}
    }
    setCenter(index);
    hideMenu();
  };
  const updatePreferences = (value: typeof preferences) => {
    if (value.font!==preferences.font||value.inset!==preferences.inset||value.spacing!==preferences.spacing) rememberPosition(true);
    setPreferences(value);
    try {localStorage.setItem(preferenceKey, JSON.stringify(value))} catch {}
  };
  const selectTheme = (theme: Theme) => updatePreferences({
    ...preferences,
    theme,
    dayTheme: theme === 'dark' ? preferences.dayTheme : theme,
  });
  const seekChapter=(percent:number)=>{
    const chapter=geometry.current.find(item=>item.index===visibleIndex.current);
    if(!chapter||!stream.current||pendingScroll.current)return;
    const extent=Math.max(0,chapter.height-viewportHeight.current);
    stream.current.scrollTop=chapter.top+extent*percent/100;
    syncPosition();
  };
  const showActions = () => {if (menu) hideMenu();else setMenu('actions')};

  return <dialog className="reader-dialog" aria-label={t("阅读模式")} data-paper={preferences.theme}
    style={{'--reader-leading':[1.6,1.85,2.15][preferences.spacing],'--reader-inset':['clamp(12px,3vw,28px)','clamp(18px,5.5vw,44px)','clamp(28px,9vw,76px)'][preferences.inset],'--reader-font-size': `${preferences.font / 16}rem`} as CSSProperties} ref={dialog}
    onCancel={event => {event.preventDefault();if (menu) hideMenu();else close()}}>
    <div className="reader-shell">
      <header className="reader-header">
        <button className="reader-icon" type="button" aria-label={t("返回正文编辑")} onClick={close}><ChevronLeft size={21}/></button>
        <span title={`${bookTitle} · ${current.volumeTitle} · ${chapterName(current.number)}`}>{current.volumeTitle} · {chapterName(current.number)}</span>
        <button className="reader-icon" type="button" aria-label={t("阅读菜单")} aria-expanded={!!menu} onClick={showActions}><MoreHorizontal size={22}/></button>
      </header>
      <div className="reader-stream" tabIndex={0} aria-label={t("章节阅读区")} ref={stream}
        onScroll={() => {
          if(scrollFrame.current!==null||pendingScroll.current)return;
          scrollFrame.current=requestAnimationFrame(()=>{
            scrollFrame.current=null;
            if(mounted.current&&!pendingScroll.current)syncPosition();
          });
        }}
        onPointerDown={event => {
          if (event.pointerType === 'touch' && event.isPrimary && !(event.target as HTMLElement).closest('button')) {
            touchStart.current = {id: event.pointerId, x: event.clientX, y: event.clientY, time: performance.now()};
          }
        }}
        onPointerCancel={() => {touchStart.current = null}}
        onPointerUp={event => {
          const start = touchStart.current;
          if (!start || start.id !== event.pointerId) return;
          touchStart.current = null;
          lastTouch.current = performance.now();
          if (lastTouch.current - start.time < 500 && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 9 &&
            window.getSelection()?.isCollapsed !== false) showActions();
        }}
        onClick={event => {
          const pointerType = (event.nativeEvent as PointerEvent).pointerType;
          if (pointerType === 'touch' || (!pointerType && performance.now() - lastTouch.current < 600)) return;
          if (!(event.target as HTMLElement).closest('button') && window.getSelection()?.isCollapsed !== false) showActions();
        }}>
        {chapters.slice(first, last + 1).map((chapter, offset) => {
          const index = first + offset;
          const page = index === start ? {text} : pages[index];
          return <article className="reader-chapter" data-chapter-index={index} key={index}>
            {page && 'text' in page ? <ChapterText number={chapter.number} text={page.text}/> : <>
              <h1>{chapterName(chapter.number)}</h1>
              {page && 'error' in page ? <div className="reader-message">
                <p>{page.error}</p><button className="reader-pill" type="button" onClick={() => void load(index)}>{t("重试读取")}</button>
              </div> : <p className="reader-message" role="status">{t("正在读取章节…")}</p>}
            </>}
          </article>;
        })}
      </div>
      <footer className="reader-footer">
        <span>{currentIndex + 1} / {chapters.length}</span>
        <progress aria-label={t("本章阅读进度")} ref={progress} value={0} max={100}/>
        <span ref={progressLabel}>0%</span>
      </footer>
      {menu && <div className="reader-overlay" data-menu={menu}>
        <button type="button" className="reader-overlay-dismiss" aria-label={t("关闭阅读菜单")} onClick={hideMenu}/>
        <section className="reader-menu" aria-labelledby="reader-menu-heading">
          {menu === 'actions' ? <h2 className="reader-sr-only" id="reader-menu-heading" tabIndex={-1} ref={menuHeading}>{t("阅读菜单")}</h2> : <header>
            <button className="reader-icon" type="button" aria-label={t("返回阅读菜单")} onClick={() => setMenu('actions')}><ArrowLeft size={19}/></button>
            <h2 id="reader-menu-heading" tabIndex={-1} ref={menuHeading}>{menu === 'directory' ? t("章节目录") : t("阅读设置")}</h2>
            <button className="reader-icon" type="button" aria-label={t("收起阅读菜单")} onClick={hideMenu}><X size={19}/></button>
          </header>}
          {menu === 'actions' && <>
            <div className="reader-steps">
              <button className="reader-pill" type="button" disabled={currentIndex === 0} onClick={() => jumpTo(currentIndex - 1)}><ChevronLeft size={17}/>{t("上一章")}</button>
              <strong title={currentTitle}>{currentTitle}</strong>
              <button className="reader-pill" type="button" disabled={currentIndex === chapters.length - 1} onClick={() => jumpTo(currentIndex + 1)}>{t("下一章")}<ChevronRight size={17}/></button>
            </div>
            <div className="reader-seek">
              <span>{t("章内进度")}</span>
              <input type="range" aria-label={t("调整本章阅读进度")} min="0" max="100" ref={seek} defaultValue={lastPercent.current} onChange={e=>seekChapter(e.currentTarget.valueAsNumber)}/>
              <output ref={seekValue}>{lastPercent.current}%</output>
            </div>
            <nav className="reader-menu-actions" aria-label={t("阅读操作")}>
              <button type="button" onClick={() => {setDirectoryStart(Math.floor(currentIndex/directorySize)*directorySize);setMenu('directory')}}><List size={21}/>{t("目录")}</button>
              <button type="button" onClick={() => selectTheme(preferences.theme === 'dark' ? preferences.dayTheme : 'dark')}>
                {preferences.theme === 'dark' ? <Sun size={21}/> : <Moon size={21}/>}
                {preferences.theme === 'dark' ? t("日间") : t("夜间")}
              </button>
              <button type="button" onClick={() => setMenu('appearance')}><SlidersHorizontal size={21}/>{t("设置")}</button>
              <button type="button" onClick={close}><BookOpen size={21}/>{t("返回编辑")}</button>
            </nav>
          </>}
          {menu === 'directory' && <div className="reader-directory">
            {directoryStart>0&&<button type="button" onClick={()=>setDirectoryStart(start=>start-directorySize)}>{t("前")} {directorySize} {t("章")}</button>}
            {chapters.slice(directoryStart,directoryStart+directorySize).map((chapter, offset) => {
              const index=directoryStart+offset;
              return <div key={index}>
              {(offset===0||chapters[index - 1]?.volume !== chapter.volume) && <h3>{chapter.volumeTitle}</h3>}
              <button type="button" aria-current={index === currentIndex ? 'location' : undefined}
                ref={index === currentIndex ? directoryCurrent : undefined} onClick={() => jumpTo(index)}>
                {chapterName(chapter.number)}
              </button>
            </div>})}
            {directoryStart+directorySize<chapters.length&&<button type="button" onClick={()=>setDirectoryStart(start=>start+directorySize)}>{t("后")} {Math.min(directorySize,chapters.length-directoryStart-directorySize)} {t("章")}</button>}
          </div>}
          {menu === 'appearance' && <div className="reader-preferences">
            <div className="reader-themes" role="group" aria-label={t("纸张主题")}>
              {(Object.keys(themes) as Theme[]).map(theme => <button className="reader-pill" type="button" key={theme}
                aria-pressed={preferences.theme === theme} onClick={() => selectTheme(theme)}><i data-swatch={theme}/>{themes[theme]}</button>)}
            </div>
            <div className="reader-font-control">
              <span>{t("正文字号")}</span>
              <button className="reader-icon" type="button" aria-label={t("缩小字号")} disabled={preferences.font <= minFont} onClick={() => updatePreferences({...preferences, font: preferences.font - 2})}><Minus size={18}/></button>
              <output aria-label={t("当前字号")}>{preferences.font}</output>
              <button className="reader-icon" type="button" aria-label={t("增大字号")} disabled={preferences.font >= maxFont} onClick={() => updatePreferences({...preferences, font: preferences.font + 2})}><Plus size={18}/></button>
            </div>
            {(['spacing','inset'] as const).map(key=>{
              const label=key==='spacing'?t('正文行距'):t('页边距');
              return <div key={key} className="reader-choice" role="group" aria-label={label}>
                <span>{t(label)}</span>
                {(key==='spacing'?spacingOptions:insetOptions).map((item,index)=>
                  <button className="reader-pill" type="button" key={item} aria-pressed={index===preferences[key]}
                    onClick={()=>updatePreferences({...preferences,[key]:index})}>{item}</button>)}
              </div>;
            })}
            <button type="button" className="reader-restore" onClick={()=>updatePreferences({...defaults,theme:preferences.theme,dayTheme:preferences.dayTheme})}>{t("恢复默认排版")}</button>
          </div>}
        </section>
      </div>}
    </div>
  </dialog>;
}
