import {updateBuild} from '../shared/update-build.mjs'
import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({plugins:[react(),updateBuild(false)],server:{fs:{allow:['.', '../shared']},port:5188,strictPort:true,watch:{ignored:['**/android/**','**/test-results/**','**/artifacts/**','**/.tools/**']}},build:{target:'es2022',outDir:'dist'}});
