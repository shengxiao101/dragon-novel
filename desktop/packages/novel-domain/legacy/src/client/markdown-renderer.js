import { Lexer as MarkdownLexer } from '../vendor/marked.esm.js'

// Render tokens as React nodes. Raw HTML is text, never executable markup.
export function createMarkdownRenderer(h) {
  const entities={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:'\u00a0'}
  const decode=value=>String(value??'').replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,(_,name)=>{
    if(name[0]!=='#')return entities[name.toLowerCase()]
    const n=name[1].toLowerCase()==='x'?parseInt(name.slice(2),16):Number(name.slice(1))
    return n>0&&n<=0x10ffff&&!(n>=0xd800&&n<=0xdfff)?String.fromCodePoint(n):'\ufffd'
  })
  const url=value=>{const s=decode(value).trim();return !/[\u0000-\u0020\u007f]/.test(s)&&(/^(https?:|mailto:)/i.test(s)||/^#[\w\u0080-\uffff-]*$/.test(s))?s:null}
  function nodes(tokens,depth=0){
    if(depth>128)return tokens.map(t=>t.raw??t.text??'').join('')
    return tokens.map((token,key)=>{
      const children=()=>nodes(token.tokens??[],depth+1)
      switch(token.type){
        case 'space': return null
        case 'heading': return h(`h${Math.min(6,Math.max(1,token.depth))}`,{key},children())
        case 'paragraph': return h('p',{key},children())
        case 'text': return token.tokens?children():decode(token.text)
        case 'escape': return decode(token.text)
        case 'strong': return h('strong',{key},children())
        case 'em': return h('em',{key},children())
        case 'del': return h('del',{key},children())
        case 'codespan': return h('code',{key},decode(token.text))
        case 'code': return h('pre',{key},h('code',null,token.text))
        case 'br': return h('br',{key})
        case 'hr': return h('hr',{key})
        case 'blockquote': return h('blockquote',{key},children())
        case 'link': {const href=url(token.href);return href?h('a',{key,href,title:token.title,rel:'noopener noreferrer',target:href[0]==='#'?undefined:'_blank'},children()):h('span',{key},children())}
        case 'image': {const src=url(token.href);return src&&/^https?:/i.test(src)?h('img',{key,src,alt:decode(token.text),title:token.title,loading:'lazy'}):decode(token.text)}
        case 'html': return /^<br\s*\/?>(?:\s*)$/i.test(token.raw??'')?h('br',{key}):token.raw??token.text
        case 'list': return h(token.ordered?'ol':'ul',{key,...(token.ordered?{start:token.start}:{})},token.items.map((item,index)=>h('li',{key:index},item.task?h('input',{type:'checkbox',checked:item.checked,disabled:true,'aria-label':item.text}):null,nodes(item.tokens,depth+1))))
        case 'table': {
          const cell=(entry,index,tag)=>h(tag,{key:index,...(token.align[index]?{align:token.align[index]}:{})},nodes(entry.tokens,depth+1))
          return h('div',{key,className:'dsw-markdown-table',tabIndex:0},h('table',null,h('thead',null,h('tr',null,token.header.map((c,i)=>cell(c,i,'th')))),h('tbody',null,token.rows.map((row,i)=>h('tr',{key:i},row.map((c,j)=>cell(c,j,'td')))))))
        }
        default: return token.tokens?children():decode(token.raw??token.text)
      }
    })
  }
  function Markdown({text='',className='',breaks=false}){
    try{return h('div',{className:`dsw-markdown ${className}`.trim()},nodes(MarkdownLexer.lex(String(text),{gfm:true,breaks})))}
    catch{return h('pre',{className:'dsw-markdown-fallback'},String(text))}
  }
  const plain=(tokens,depth=0)=>depth>128?'':tokens.map(token=>{
    if(token.type==='html')return ''
    if(token.type==='table')return [...token.header,...token.rows.flat()].map(cell=>plain(cell.tokens,depth+1)).join(' ')
    if(token.type==='list')return token.items.map(item=>plain(item.tokens,depth+1)).join(' ')
    return token.tokens?plain(token.tokens,depth+1):decode(token.text??'')
  }).join(' ')
  Markdown.summary=text=>{try{return plain(MarkdownLexer.lex(String(text??''),{gfm:true})).replace(/\s+/g,' ').trim()}catch{return String(text??'').replace(/^#+\s*/gm,'').trim()}}
  return Markdown
}
