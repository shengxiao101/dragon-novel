import ts from 'typescript'
import {readFileSync} from 'node:fs'
import {dirname,resolve,relative,isAbsolute} from 'node:path'
export function inspectPureCode(text,file='module.mjs'){
  const tree=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS),imports=[],failures=[]
  const visit=node=>{
    if((ts.isImportDeclaration(node)||ts.isExportDeclaration(node))&&node.moduleSpecifier)imports.push(node.moduleSpecifier.text)
    if((ts.isImportDeclaration(node)||ts.isExportDeclaration(node))&&node.moduleSpecifier?.text==='node:crypto'){
      const bindings=node.importClause?.namedBindings
      if(!bindings||!ts.isNamedImports(bindings)||node.importClause?.name||bindings.elements.some(item=>(item.propertyName?.text??item.name.text)!=='createHash'))failures.push('禁止隐式随机源')
    }
    if(ts.isIdentifier(node)&&node.text==='crypto')failures.push('禁止隐式随机源')
    if(ts.isCallExpression(node)){
      const expr=node.expression
      if(expr.kind===ts.SyntaxKind.ImportKeyword){if(node.arguments[0]?.text==='node:crypto')failures.push('禁止动态导入随机源');if(node.arguments.length===1&&ts.isStringLiteral(node.arguments[0]))imports.push(node.arguments[0].text);else failures.push('动态导入必须为静态路径')}
      if(ts.isIdentifier(expr)&&['fetch','require','eval','Function','setTimeout','setInterval'].includes(expr.text))failures.push(`禁止调用${expr.text}`)
      if(ts.isPropertyAccessExpression(expr)&&['Date.now','Math.random','performance.now'].includes(expr.getText(tree)))failures.push(`禁止隐式环境${expr.getText(tree)}`)
      if(ts.isIdentifier(expr)&&expr.text==='Date'&&!node.arguments.length)failures.push('禁止隐式当前时间')
    }
    if(ts.isNewExpression(node)&&ts.isIdentifier(node.expression)&&['Date','Function'].includes(node.expression.text)&&(!node.arguments?.length||node.expression.text==='Function'))failures.push('禁止隐式时间或动态代码')
    if(ts.isIdentifier(node)&&node.text==='process')failures.push('禁止宿主process')
    if(ts.isPropertyAccessExpression(node)&&['globalThis.setTimeout','globalThis.setInterval','globalThis.eval','globalThis.Function','globalThis.performance','globalThis.fetch','globalThis.process','globalThis.Date','globalThis.Math'].includes(node.getText(tree)))failures.push('禁止绕过环境边界')
    if(ts.isElementAccessExpression(node)&&['globalThis','crypto','Date','Math','process','performance'].includes(node.expression.getText(tree)))failures.push('禁止动态访问环境')
    ts.forEachChild(node,visit)
  }
  visit(tree);return {imports,failures:[...new Set(failures)]}
}
export function checkPureGraph(entries,root,{crypto=true,sharedRoots=[]}={}){
  const visited=new Set(),pending=[...entries]
  while(pending.length){const file=resolve(pending.pop());if(visited.has(file))continue;visited.add(file)
    if(![root,...sharedRoots].some(base=>{const rel=relative(base,file);return !rel.startsWith('..')&&!isAbsolute(rel)}))throw Error(`模块越界：${file}`)
    if(file.endsWith('.json'))continue
    const result=inspectPureCode(readFileSync(file,'utf8'),file)
    if(result.failures.length)throw Error(`${file}: ${result.failures.join('；')}`)
    for(const dependency of result.imports){if(crypto&&dependency==='node:crypto')continue;if(!dependency.startsWith('.'))throw Error(`禁止外部依赖：${dependency}`);pending.push(resolve(dirname(file),dependency))}
  }
  return visited
}
