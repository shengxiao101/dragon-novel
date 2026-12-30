import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {resolve,join,relative,isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {unzipSync} from 'fflate';
import assert from 'node:assert/strict';
const at=process.argv.indexOf('--source');if(at<0)throw Error('显式指定 --source <dragon-novel源码目录>');
const source=resolve(process.argv[at+1]),root=resolve(import.meta.dirname,'..'),output=join(root,'test-results/native');
const tempRoot=resolve(tmpdir()),temporary=mkdtempSync(join(tempRoot,'dragon-cross-device-')),project=join(temporary,'import');mkdirSync(project);
const {createDesktopService}=await import(pathToFileURL(join(source,'packages/workflow-runtime/service.mjs')));
const credentials={resolve:async()=>({value:''}),describe:async()=>({configured:false,writable:true}),set:async()=>({ok:true}),unset:async()=>({ok:true})};
let service;
try{
 const files=unzipSync(readFileSync(join(output,'android-export.zip')));
 for(const [path,bytes]of Object.entries(files)){if(path.endsWith('/'))continue;const file=resolve(project,path),rel=relative(project,file);assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));mkdirSync(resolve(file,'..'),{recursive:true});writeFileSync(file,bytes);}
 service=await createDesktopService({home:join(temporary,'library'),credentials});const work=await service.importProject(project);
 assert.equal(work.genre,'奇幻推理','移动端题材应写入桌面备份清单');
 const before=await service.call('workspace.read',{projectId:work.id});assert.equal(before.workflowGate.preparationComplete,true,'移动端准备卡在桌面应继续有效');
 const library=await service.call('presets.list',{projectId:work.id});
 assert.equal(library.presets.length,1);
 const presetId=library.presets[0].id;
 assert.equal(library.bindings.project,presetId);
 assert.equal(library.bindings.pins.review,1);
 const preset=await service.call('presets.read',{presetId});
 const saved=await service.call('presets.save',{presetId,expectedRevision:preset.revision,text:preset.text.replace('保留预设','桌面预设修订')});
 assert.equal(saved.revision,2);
 const updated=await service.call('presets.list',{projectId:work.id});
 assert.equal(updated.effective.prose.revision,2);assert.equal(updated.effective.review.revision,1);
 assert.equal((await service.call('worldbooks.list',{projectId:work.id})).books.length,1);
 const chapter=await service.call('chapter.read',{projectId:work.id,volume:'volume-01',number:1});assert.equal(chapter.text,'手机端正式正文，等待桌面修改。');assert.equal(chapter.adopted,true);
 await service.call('chapter.save',{projectId:work.id,volume:'volume-01',number:1,expectedVersion:chapter.version,text:'桌面编辑后的正文。'});
 const metadata=await service.call('library.read',{projectId:work.id});
 await service.call('library.update',{projectId:work.id,title:work.title,idea:work.idea,genre:'桌面改版题材',expectedVersion:metadata.version});
 await service.exportProject(work.id,join(output,'desktop-return.zip'));
 console.log('Android ZIP → 实际桌面服务导入 → 门禁/预设/世界书验证 → 桌面编辑正文 → 桌面 ZIP 导出通过。');
}finally{
 await service?.close();const rel=relative(tempRoot,temporary);if(rel&&!rel.startsWith('..')&&!isAbsolute(rel)&&rel.startsWith('dragon-cross-device-'))rmSync(temporary,{recursive:true,force:true});
}
