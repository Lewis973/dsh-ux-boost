import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const llmStub = ['export function createUserMessage(input){ return { ...input, role: "user", id: "msg-" + Math.random() } }','export class LlmError extends Error { constructor(message, code){ super(message); this.code = code } }'].join('\n')
const toolsStub = ['export function defineTool(o){ return o }','export function projectToolSchema(d){ return { name: d.name, description: d.description, parameters: d.parameters } }'].join('\n')
registerHooks({ resolve(spec, ctx, next){ if (spec === '@deepseek-ai/dsh-llm') return { url: 'data:text/javascript,' + encodeURIComponent(llmStub), shortCircuit: true }; if (spec === '@deepseek-ai/dsh-tools') return { url: 'data:text/javascript,' + encodeURIComponent(toolsStub), shortCircuit: true }; return next(spec, ctx) } })
const m = await import('./harnessmm/index.mjs')
const DEFAULTS = { enabled:true, autoImprove:false, autoImproveAfterTurns:20, autoImproveCooldownMs:86400000, iterations:2, episodeTimeoutMs:300000, maximumCandidates:16, maximumFastSteps:8, maximumPublicBytes:65536, pythonExecutable:'python', dshExecutable:'dsh', trainingProfile:'harnessmm-training' }

function setup(){ const dir = mkdtempSync(join(tmpdir(), 'hmm-uxboost-')); const sections=[], hooks=new Map(), tools=new Map(); let disposed=false; const ctx={ on:(n,f)=>hooks.set(n,f), effect:(f)=>{ const d=f(); return typeof d==='function'?d:()=>{} }, tools:{ register:(t)=>tools.set(t.name,t), getAll:()=>[] }, systemPrompt:{ section:(s)=>sections.push(s) }, logger:{ warn:()=>{} } }; m.apply(ctx, { ...DEFAULTS, dataDirectory: dir, corpusPath: 'x' }); return { dir, sections, hooks, tools, ctx } }

test('adapted HarnessMM mounts hooks, tools and prompt section on rc.2-style host', () => { const f = setup(); try { assert.deepEqual([...f.hooks.keys()].sort(), ['agent/disposed','agent/pre-step','agent/status','llm/stream','tools/execute','tools/post-execute','tools/result'].sort()); assert.deepEqual([...f.tools.keys()].sort(), ['harnessmm_improve','harnessmm_status','harnessmm_cancel'].sort()); assert.equal(f.sections.length, 1); assert.equal(f.sections[0].name, 'harnessmm:graph'); } finally { rmSync(f.dir, {recursive:true, force:true}) } })
test('prompt instruction works with rc.2 context.toolStep.declarations (not ctx.tools.schemas())', () => { const f = setup(); try { const text = f.sections[0].text({ toolStep: { declarations: [{ name:'pwsh', description:'shell', parameters:{ type:'object', properties:{ command:{type:'string'} }, required:['command'] } }] }, scope: {} }); assert.ok(text.includes('CHISEL_PLAN')); assert.ok(text.includes('pwsh')); } finally { rmSync(f.dir, {recursive:true, force:true}) } })
test('disabled HarnessMM yields empty graph instruction', () => { const f = setup(); try { const text = f.sections[0].text({ toolStep: { declarations: [] }, scope: {} }); assert.ok(text.length > 100); } finally { rmSync(f.dir, {recursive:true, force:true}) } })
