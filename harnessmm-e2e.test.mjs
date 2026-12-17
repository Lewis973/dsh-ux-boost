import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const llmStub = `
export function createUserMessage(input){ return { ...input, role: 'user', id: 'msg-' + Math.random() } }
export class LlmError extends Error { constructor(message, code){ super(message); this.code = code } }
`
const toolsStub = `
export function defineTool(o){ return o }
export function projectToolSchema(d){ return { name: d.name, description: d.description, parameters: d.parameters } }
`
registerHooks({ resolve(spec, ctx, next){ if (spec === '@deepseek-ai/dsh-llm') return { url: 'data:text/javascript,' + encodeURIComponent(llmStub), shortCircuit: true }; if (spec === '@deepseek-ai/dsh-tools') return { url: 'data:text/javascript,' + encodeURIComponent(toolsStub), shortCircuit: true }; return next(spec, ctx) } })
const m = await import('./harnessmm/index.mjs')
const { appendReceiptMetadata } = await import('./harnessmm/controller.mjs')
const DEFAULTS = { enabled:true, autoImprove:false, autoImproveAfterTurns:20, autoImproveCooldownMs:86400000, iterations:2, episodeTimeoutMs:300000, maximumCandidates:16, maximumFastSteps:8, maximumPublicBytes:65536, pythonExecutable:'python', dshExecutable:'dsh', trainingProfile:'harnessmm-training', corpusPath:'x' }

const tool = { name: 'bash', description: 'shell', parameters: { type:'object', properties:{ command:{type:'string'} }, required:['command'], additionalProperties:false } }
const n = (id,after,cmd) => ({ candidate_id:id, predecessor_id:after, tool:'bash', arguments:{command:cmd}, guard:{return_code:0}, required_receipt_fields:['return_code'], expected_local_cost:{selector_upper_tokens:8192}, dependency_ids:[] })
const bank = (nodes) => ({ role:'assistant', content:[ { type:'text', text: '<CHISEL_PLAN>' + JSON.stringify({candidates:nodes}) + '</CHISEL_PLAN>' }, { type:'tool-call', id:'root', name:'bash', arguments:'{"command":"prepare"}' } ] })
const receipt = (id, text = '{"return_code":0,"stdout":"OK","stderr":null}') => { let rendered = text; try { const v = JSON.parse(text); if (Number.isSafeInteger(v.return_code)) rendered = appendReceiptMetadata({name:'bash'}, { isError:false, value:{ kind:'foreground', exitCode:v.return_code, signal:null, stderr:{text:'', truncated:false} }, content:[{type:'text', text}] }, {kind:'accept'}).content[0].text } catch {} return { role:'tool', toolCallId:id, content:[{type:'text', text:rendered}] } }
const collect = async (stream) => { const chunks = []; for await (const c of stream) chunks.push(c); return chunks }
const callOf = (chunks) => chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')?.block
function setup(){ const dir = mkdtempSync(join(tmpdir(),'hmm-e2e-')); const hooks = new Map(); const tools = new Map(); const sections = []; const ctx = { on:(n,f)=>hooks.set(n,f), effect:()=>()=>{}, tools:{ register:(t)=>tools.set(t.name,t), getAll:()=>[] }, systemPrompt:{ section:(s)=>sections.push(s) }, logger:{warn:()=>{}} }; m.apply(ctx, { ...DEFAULTS, dataDirectory: dir }); return { dir, hooks, tools, sections } }

test('hook-level: an authored bank substitutes the next native bash call without calling the slow model, and certifies it', async () => {
  const f = setup()
  try {
    const stream = f.hooks.get('llm/stream')
    const agentId = 'e2e-agent'
    const slow = async function*(){ yield { type:'usage', usage:{ inputTokens:35000, outputTokens:5000, totalTokens:40000 } }; yield { type:'finish', reason:{kind:'stop'} } }
    // step 0: a slow call establishes the observed token baseline for this route
    const first = await collect(stream({ sessionId: agentId, provider:'bharatcode', model:'model', messages:[{role:'user', content:[{type:'text', text:'task'}]}], tools:[tool], signal: new AbortController().signal }, slow, 'b0'))
    assert.ok(first.length > 0)
    // step 1: the assistant authored a <CHISEL_PLAN> bank and the root bash already returned its receipt
    const messages = [ { role:'user', content:[{type:'text', text:'compile then test'}] }, bank([n('A','root','compile'), n('B','A','test')]), receipt('root') ]
    const opts = { sessionId: agentId, provider:'bharatcode', model:'model', messages, tools:[tool], signal: new AbortController().signal }
    let slowCalls = 0
    const chunks = await collect(stream(opts, async function*(){ slowCalls++; yield* slow() }, 'b1'))
    assert.equal(slowCalls, 0, 'slow model must not be called for the substituted step')
    const subCall = callOf(chunks)
    assert.ok(subCall, 'expected a substituted tool call')
    assert.equal(subCall.name, 'bash')
    assert.deepEqual(JSON.parse(subCall.arguments), { command: 'compile' })
    // the substituted call is dispatched: tools/execute sees the pending authored action, tools/result feeds the receipt
    const execSub = { name:'bash', callId: subCall.id, agent:{ id: agentId }, arguments: JSON.parse(subCall.arguments) }
    const execHook = f.hooks.get('tools/execute'); let dispatched = false
    await execHook(execSub, async () => { dispatched = true; return { isError:false, content:[{type:'text', text:'OK'}] } })
    assert.equal(dispatched, true)
    const baseResult = { isError:false, value:{ kind:'foreground', exitCode:0, signal:null, stderr:{text:'', truncated:false} }, content:[{type:'text', text:'{"return_code":0,"stdout":"OK","stderr":null}'}] }
    const post = f.hooks.get('tools/post-execute')
    const decided = await post(execSub, baseResult, async () => ({ kind:'accept' }))
    const resultText = decided.content?.[0]?.text ?? baseResult.content[0].text
    const resultHook = f.hooks.get('tools/result')
    resultHook(execSub, { ...baseResult, content:[{type:'text', text: resultText}] })
    // step 2: next stream sees the certificate-bearing receipt; successor B ('test') is substituted
    const messages2 = [ ...messages, { role:'assistant', content:[{type:'tool-call', id: subCall.id, name:'bash', arguments: subCall.arguments}] }, { role:'tool', toolCallId: subCall.id, content:[{type:'text', text: resultText}] } ]
    let slowCalls2 = 0
    const chunks2 = await collect(stream({ ...opts, messages: messages2 }, async function*(){ slowCalls2++; yield* slow() }, 'b2'))
    assert.equal(slowCalls2, 0)
    const subCall2 = callOf(chunks2)
    assert.ok(subCall2, 'expected the second substituted tool call')
    assert.deepEqual(JSON.parse(subCall2.arguments), { command: 'test' })
    const stats = JSON.parse((await import('node:fs')).readFileSync(f.dir + '/stats.json', 'utf8'))
    console.log('E2E_STATS', JSON.stringify(stats))
    assert.ok(stats.substitutions >= 1, 'expected a substitution certificate, got ' + JSON.stringify(stats))
  } finally { rmSync(f.dir, { recursive:true, force:true }) }
})
