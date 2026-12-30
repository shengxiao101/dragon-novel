import {updateBuild} from '../shared/update-build.mjs'
import {defineConfig} from 'vite'
import react from '@vitejs/plugin-react'
export default defineConfig({plugins:[react(),updateBuild(true)],base:'./',server:{fs:{allow:['.', '../shared']},host:'127.0.0.1',port:5178,strictPort:true,watch:{ignored:['**/artifacts/**','**/.dev-data/**','**/test-results/**','**/packages/novel-domain/legacy/**']}},build:{outDir:'dist',emptyOutDir:true},publicDir:'public'})
