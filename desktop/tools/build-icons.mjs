import {chromium} from 'playwright'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true})
try{
 const page=await browser.newPage({viewport:{width:256,height:256},deviceScaleFactor:1}),svg=readFileSync('public/dragon-mark.svg','utf8'),sizes=[16,20,24,32,40,48,64,128,256],images=[]
 for(const size of sizes){await page.setViewportSize({width:size,height:size});await page.setContent(`<style>*{margin:0;padding:0}body{background:transparent}svg{width:${size}px;height:${size}px}</style>${svg}`);images.push(await page.screenshot({omitBackground:true}))}
 writeFileSync('public/dragon-mark.png',images.at(-1));mkdirSync('packaging',{recursive:true})
 const header=Buffer.alloc(6+16*sizes.length);header.writeUInt16LE(1,2);header.writeUInt16LE(sizes.length,4);let offset=header.length
 sizes.forEach((size,i)=>{const entry=6+i*16;header.writeUInt8(size===256?0:size,entry);header.writeUInt8(size===256?0:size,entry+1);header.writeUInt16LE(1,entry+4);header.writeUInt16LE(32,entry+6);header.writeUInt32LE(images[i].length,entry+8);header.writeUInt32LE(offset,entry+12);offset+=images[i].length})
 writeFileSync('packaging/dragon.ico',Buffer.concat([header,...images]));console.log('龙角羽笔图标已生成 PNG 与九种尺寸的 Windows ICO。')
}finally{await browser.close()}
