/** Offline local RC. From repo with DSH_INSTALL_DIR: <fresh lib> <new output dir> [version] (default rc.1). */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { join, resolve, dirname } from 'node:path'

const previous = '0.11.2-local.3-rc.1'
const [libArg, outArg, version = previous] = process.argv.slice(2)
assert.ok([previous, '0.11.2-local.3-rc.2'].includes(version), 'Unsupported local RC')
assert.ok(libArg && outArg && process.env.DSH_INSTALL_DIR)
const host = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const tar = host('tar'), semver = host('semver'), yaml = host('yaml')
const pkg = 'dsh-plugin-subscriptions', old = '0.11.2-local.2'
const lib = resolve(libArg), out = resolve(outArg)
assert.equal(fs.realpathSync(lib), lib)
assert.ok(out.startsWith(resolve('.worktrees') + '/'))
fs.mkdirSync(out)
const name = v => `${pkg}-${v}.tgz`
const file = v => join(out, name(v))
const hash = f => createHash('sha256').update(fs.readFileSync(f)).digest('hex')
const text = f => fs.readFileSync(f, 'utf8')
const read = f => JSON.parse(text(f))
const json = data => JSON.stringify(data, null, 2) + '\n'
const list = dir => fs.readdirSync(dir, {recursive:true}).filter(p => {
  const s = fs.lstatSync(join(dir,p)); assert.ok(s.isFile() || s.isDirectory()); return s.isFile()
}).sort()
const unpack = async v => {
  const cwd = join(out,v), entries = new Set()
  fs.mkdirSync(cwd)
  await tar.extract({file:file(v), cwd, strict:true, filter:(p,e) => {
    assert.equal(e.type, 'File'); assert.match(p, /^package\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*$/)
    assert.ok(!entries.has(p)); entries.add(p); return true
  }})
  const root = join(cwd,'package'), files = list(root)
  assert.equal(entries.size, files.length)
  const m = read(join(root,'package.json'))
  assert.equal(m.name,pkg); assert.equal(m.version,v); assert.ok(m.private && !m.scripts && !m.devDependencies)
  assert.deepEqual(yaml.parse(text(join(root,m.dsh.bundle.patch))), [{insert:[{id:'llm-subscriptions',name:pkg}]}])
  for (const key of ['.','./client']) for (const f of Object.values(m.exports[key])) assert.ok(files.includes(f.slice(2)))
  for (const lang of ['zh','en']) {
    const {meta} = read(join(root,m.exports['./locale/*.json'].replace('*',lang)))
    assert.ok(meta.title && meta.description)
  }
  new (host('saxes').SaxesParser)().write(text(join(root,m.exports['./icon']))).close()
  console.log(v, files.length, 'files', fs.statSync(file(v)).size, 'bytes', hash(file(v)))
  return {root,files,m}
}
async function baseline(v, digest) {
  const archive = join('releases',v,name(v))
  assert.equal(hash(archive),digest)
  fs.copyFileSync(archive,file(v),fs.constants.COPYFILE_EXCL)
  assert.equal(hash(file(v)),digest)
  return unpack(v)
}
const stable = await baseline(old,'423da450208cd49e8e0c93cb330cf78aef2ed80813b5a995d158072891d3bef1')
const manifest = structuredClone(stable.m)
const checksums = [version,old]
if (version !== previous) {
  assert.ok(semver.gt(version,previous))
  await baseline(previous,'137fd8a4519093cbbaa7d992070bef839b57ddfd571295a0d27aab537b9a60b7')
  checksums.splice(1,0,previous)
}
const source = read('package.json')
for (const field of ['dependencies','peerDependencies','dsh','name','license','main','types']) assert.deepEqual(manifest[field],source[field])
for (const [key,val] of Object.entries(source.exports)) assert.deepEqual(manifest.exports[key],val)
assert.ok(semver.gt(version,old) && semver.lt(version,'0.11.2'))
manifest.version = version
manifest.engines = {dsh:'^0.3.0-rc.4'}
manifest.description = 'Local release candidate: subscription routing, session continuity and transport diagnostics. Not an upstream release.'
const dst = join(out,'stage')
function put(p,data) {
  fs.mkdirSync(dirname(join(dst,p)),{recursive:true})
  fs.writeFileSync(join(dst,p),data,{flag:'wx',mode:0o644})
}
put('package.json',json(manifest))
for(const p of ['LICENSE','cordis.patch.yml']) {
  assert.equal(hash(p),hash(join(stable.root,p))); put(p,fs.readFileSync(p))
}
put('icon.svg',fs.readFileSync(join(stable.root,'icon.svg')))
const zh = '在设置 → 订阅中管理八个服务商，查看账号额度、冷却状态和 Codex 传输诊断。默认使用 SSE，Zstd 与原生预压缩默认关闭。原生预压缩可能增加一次请求。'
const en = 'Manage eight providers in Settings → Subscriptions. Inspect quota, cooldowns and Codex transport. SSE is the default. Zstd and native precompaction are off by default. Precompaction may add a request.'
put('locale/zh.json',json({meta:{title:'订阅服务（本地候选版）',description:zh}}))
put('locale/en.json',json({meta:{title:'Subscriptions (local RC)',description:en}}))
const note = '基于 V1ki/dsh-plugin-subscriptions 95526aa（MIT），非上游发行版。不要并行加载同名插件。传输统计不是账单。中断后请先确认有副作用的工具是否已执行。内置 DeepSeek 出站不受插件控制：敏感会话请另开对话并仅复制必要的公开内容。'
put('README.zh.md',`# 订阅服务 · ${version}\n\n${zh}\n\n${note}\n`)
put('README.md',`# Subscriptions · ${version}\n\n${en}\n\nLocal build based on V1ki/dsh-plugin-subscriptions 95526aa (MIT). Do not run two copies. Transport statistics are not bills. Verify side effects before retrying tools. The host's built-in DeepSeek route can forward earlier reasoning. Start a new conversation for sensitive switches.\n\n${zh}\n\n${note}\n`)
const sources = list('src').filter(p=>/\.tsx?$/.test(p) && !p.endsWith('.d.ts'))
const expected = sources.flatMap(p=>['.js','.d.ts'].map(ext=>p.replace(/\.tsx?$/,ext)))
assert.deepEqual(list(lib),[...expected,'client.js','client.js.map'].sort(), 'Use a clean build; lib must match src')
for (const p of [...expected,'client.js']) {
  let data = text(join(lib,p))
  if(p==='client.js') data=data.replace(/^\/\/# sourceMappingURL=client\.js\.map\s*$/m,'')
  assert.ok(!/sourceMappingURL=|\/storage\/Users\/|\/data\/storage\/el2|-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(data),p)
  put('lib/'+p,data)
}
const files = list(dst)
await tar.create({file:file(version),cwd:dst,prefix:'package/',portable:true,noMtime:true,gzip:true},files)
const rc = await unpack(version)
assert.deepEqual(rc.files,files)
for(const f of files) assert.equal(hash(join(rc.root,f)),hash(join(dst,f)),f)
assert.deepEqual(stable.files.filter(p=>!files.includes(p)),[])
console.log('Added vs local.2:',files.filter(p=>!stable.files.includes(p)))
fs.writeFileSync(join(out,'SHA256SUMS'),checksums.map(v=>`${hash(file(v))}  ${name(v)}\n`).join(''),{flag:'wx'})
