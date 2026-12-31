// Used by the settings UI and independently by the packaged desktop host.
export const DEFAULT_REPOSITORY = 'shengxiao101/dragon-novel'

export function repository(value) {
  if (typeof value !== 'string') return ''
  const slug = value.trim().replace(/^https:\/\/github\.com\//i,'').replace(/\/$/,'').replace(/\.git$/i,'')
  return /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i.test(slug) && !/\/\.{1,2}$/.test(slug) ? slug : ''
}

function parts(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w-]+(?:\.[\w-]+)*))?$/.exec(version)
  if (!match || version.includes('_') || version.length > 100) throw Error('incompatible')
  const pre = match[4]?.split('.')
  if (pre?.some(v => /^0\d+$/.test(v))) throw Error('incompatible')
  return [match.slice(1,4), pre]
}
export function newer(version, current) {
  const [a, x] = parts(version), [b, y] = parts(current)
  const compare = (u,v) => {
    const n = /^\d+$/.test(u), m = /^\d+$/.test(v)
    if (n !== m) return !n
    return n ? BigInt(u) > BigInt(v) : u > v
  }
  for(let i=0;i<3;i++) if(a[i]!==b[i]) return compare(a[i],b[i])
  if (!x || !y) return !!y
  for(let i=0;i<Math.min(x.length,y.length);i++) if(x[i]!==y[i]) return compare(x[i],y[i])
  return x.length > y.length
}
const names = {
  setup:['Setup','-x64.exe'], portable:['Portable','-x64.exe'],
  appimage:['Linux','-x64.AppImage'], archive:['Linux','-x64.tar.gz'], android:['Android','.apk']
}
export async function latest(repo, kind, current, request=fetch) {
  if (!repo || repository(repo)!==repo || !Object.hasOwn(names,kind)) throw Error('source')
  const response = await request('https://api.github.com/repos/'+repo+'/releases/latest',{
    credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000)
  })
  if (!response.ok) throw Error(response.status===404?'missing':'network')
  const release = await response.json()
  if (release.draft || release.prerelease || !/^v[0-9][\w.-]*$/.test(release.tag_name) || !Array.isArray(release.assets)) throw Error('incompatible')
  const [type,end]=names[kind], start='DragonNovel-'+type+'-'
  const matches = release.assets.filter(({name})=>name.startsWith(start) && name.endsWith(end))
  if(matches.length!==1) throw Error('incompatible')
  const {name,digest,size,state}=matches[0]
  const version = name.slice(start.length,-end.length)
  if(!newer(version,current)) return null
  if(state!=='uploaded'||!Number.isSafeInteger(size)||size<=0||size>1024**3||!/^sha256:[a-f0-9]{64}$/.test(digest)) throw Error('unverified')
  return {repo,version,name,size,hash:digest.slice(7),url:'https://github.com/'+repo+'/releases/download/'+release.tag_name+'/'+name}
}
