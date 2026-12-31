import {readFileSync} from 'node:fs'
import {DEFAULT_REPOSITORY,repository} from './updates.mjs'
export function updateBuild(desktop=false) {
  const repo = repository(process.env.VITE_RELEASE_REPO || process.env.GITHUB_REPOSITORY || DEFAULT_REPOSITORY) || DEFAULT_REPOSITORY
  const version = JSON.parse(readFileSync('package.json','utf8')).version
  return {
    name:'dragon-release-channel',
    config:()=>({resolve:{dedupe:['react','react-dom','lucide-react']}, define:{
      'import.meta.env.VITE_RELEASE_REPO':JSON.stringify(repo),
      'import.meta.env.VITE_APP_VERSION':JSON.stringify(version)
    }}),
    generateBundle(){
      if (!desktop) return
      this.emitFile({type:'asset',fileName:'release.json',source:JSON.stringify({repo})})
      this.emitFile({type:'asset',fileName:'updates.mjs',source:readFileSync(new URL('./updates.mjs',import.meta.url))})
    }
  }
}
