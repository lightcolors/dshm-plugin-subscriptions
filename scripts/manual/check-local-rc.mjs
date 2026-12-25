/** Pass the verified pack-local-rc output dir and optional version (default rc.1). No real profile or online requests. */
import assert from 'node:assert/strict'
import { createRequire, findPackageJSON, registerHooks, isBuiltin } from 'node:module'
import { readFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
const dir = resolve(process.argv[2])
const core = join(process.env.DSH_INSTALL_DIR,'package.json')
const host = createRequire(core), local = createRequire(import.meta.url)
const tmp = mkdtempSync(join(tmpdir(),'subscriptions-offline-'))
process.env.HOME = process.env.DSH_HOME = tmp
delete process.env.DSH_PROFILE_DIR
delete process.env.DSH_PROFILE
const prereq = host('semver'), { Context } = host('@deepseek-ai/cordis')
const text = f => readFileSync(f,'utf8')
const read = f => JSON.parse(text(f))
// Install dir may be the CLI package itself or the deployment root with hoisted peers.
const dshVersion = read(findPackageJSON('@deepseek-ai/dsh',core)).version
const pkg = 'dsh-plugin-subscriptions', stable = '0.11.2-local.2', previous = '0.11.2-local.3-rc.1'
const rc = process.argv[3] ?? previous
assert.ok([previous, '0.11.2-local.3-rc.2'].includes(rc), 'Unsupported local RC')
const sequence = rc === previous ? [stable,rc,stable] : [stable,previous,rc,previous,rc,stable]
const versions = {}, modules = new Set()
const settings = read(`releases/${stable}/codex-settings.json`)
const providers = ['codex','claude','grok','copilot','google-ai-ultra','kimi','glm','qwen']
const denied = () => { throw Error('Unexpected network request in release check') }
globalThis.fetch = denied
const configs = [{},settings,{providers:['codex','kimi'],models:{kimi:[{id:'fixture'}]},pool:{strategy:'priority', enabled:false},streamIdleTimeoutMs:12345}]
const clientModules = new Map(['react','react/jsx-runtime','react-dom','react-dom/client','@deepseek-ai/dsh-client-store'].map(k=>[k,local(k)]))
const browser = {window:{},console, setTimeout,clearTimeout,URL,URLSearchParams,TextEncoder,TextDecoder,AbortController,Blob,Response,Headers,Request,fetch:denied, document:{compatMode:'CSS1Compat',createElement:()=>({})}}
browser.window.addEventListener = browser.window.removeEventListener = () => {}
const rows=[]
browser.window.__ModuleLoader__={load:row=>rows.push(row)}
const context = vm.createContext(browser)
const requireBrowser = name => {assert.ok(clientModules.has(name),name); return clientModules.get(name)}
vm.runInContext(text(host.resolve('@deepseek-ai/dsh-client-ui-primitives/client')),context)
for(const {id,chunk,factory} of rows) clientModules.set(chunk?'./'+chunk:id,factory(requireBrowser))
const rootUrl = pathToFileURL(dir+'/').href
const hooks = registerHooks({resolve(spec,ctx,next) {
  if (!ctx.parentURL?.startsWith(rootUrl) || isBuiltin(spec)) return next(spec,ctx)
  if (spec.startsWith('@deepseek-ai/')) {
    assert.ok(Object.hasOwn(versions,spec.split('/').slice(0,2).join('/')),spec)
    modules.add(spec);return next(spec,{...ctx,parentURL:pathToFileURL(core).href})
  }
  if (spec === 'undici') {modules.add(spec);return next(spec,{...ctx,parentURL:import.meta.url})}
  const found = next(spec,ctx)
  assert.ok(found.url.startsWith(new URL('../',ctx.parentURL.split('/package/')[0]+'/package/lib/').href),spec)
  return found
}})
let defaults,reference
const ctx = new Context(), routes = new Map()
const { LlmRuntime } = host('@deepseek-ai/dsh-llm')
const llm = new LlmRuntime(ctx)
const active = llm.adapters
ctx.provide('connection',{fetch:{register(r){assert.ok(!routes.has(r.path));routes.set(r.path,r);return async()=>routes.delete(r.path)}}})
for (const v of sequence) {
  const root = join(dir,v,'package'), m = read(join(root,'package.json'))
  assert.equal(m.name,pkg);assert.equal(m.version,v)
  for (const [dep,range] of Object.entries({...m.peerDependencies,...m.dependencies})) {
    const version = dep==='undici'?local('undici/package.json').version:read(findPackageJSON(dep,core)).version
    assert.ok(prereq.satisfies(version,range,{includePrerelease:true}),dep);versions[dep]=version
  }
  if (m.engines) assert.ok(prereq.satisfies(dshVersion,m.engines.dsh))
  const plugin = await import(pathToFileURL(join(root,m.main)))
  assert.equal(plugin.name,pkg)
  const parsed = configs.map(c=> {
    const value = plugin.Config(structuredClone(c))
    if (value.pool) value.pool.autoAccounts ??= value.pool.autoFamilies ?? true
    return value
  })
  defaults ??= parsed; assert.deepEqual(parsed,defaults)
  assert.deepEqual(parsed[0].providers,providers)
  assert.deepEqual(Object.keys(settings).map(k=>parsed[0][k]),[false,'sse',false])
  for (const [k,val] of Object.entries(settings)) assert.equal(parsed[1][k],val)
  rows.length=0
  vm.runInContext(text(join(root,m.exports['./client'].default)),context)
  assert.equal(rows.length,1);assert.equal(rows[0].id,pkg)
  const ui = rows[0].factory(requireBrowser)
  assert.equal(typeof ui.apply,'function');assert.equal(typeof ui.SubscriptionsPage,'function')
  const runtime = ctx.plugin(plugin,structuredClone(settings))
  try {
    const deadline = Date.now()+4000
    while (!routes.size && Date.now()<deadline) await new Promise(r=>setImmediate(r))
    for(const p of providers)assert.ok(active.has(p),p)
    const paths = [...routes.keys()].sort();reference ??= paths
    assert.deepEqual(paths,v===stable?reference:[...reference,'/api/subscriptions-auth.accountDiagnostics'].sort())
    const method = 'subscriptions-auth.codexMetrics',path = '/api/'+method
    const response = await routes.get(path).fetch(new Request('http://127.0.0.1'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:'offline',method,payload:{}})}))
    assert.equal(response.status,200);assert.equal((await response.json()).result.ok,true)
    console.log(v,'providers',active.size,'routes',routes.size,'metrics, config, client factory OK')
  } finally { await runtime.dispose() }
  assert.equal(routes.size,0);assert.equal(active.size,0)
}
hooks.deregister()
console.log('DSH',dshVersion,'versions',versions,'host imports',[...modules].sort())
