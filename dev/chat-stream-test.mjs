// The host LLM stream protocol, exercised without a browser or a model.
//
//   node dev/chat-stream-test.mjs
//
// A reply that produced no text used to end the stream silently: the chat bubble
// stayed blank and there was nothing to act on. The DSH host reports adapter
// failures as a terminal `finish` chunk with a reason, and a reasoning model can
// spend its whole output budget thinking. streamHost now turns both into a
// readable error, so this covers each finish path.
const { streamText } = await import('../lib/llm.js')

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

const CONFIG = { llm: { mode: 'host' }, http: {} }

/** A ctx whose llm.stream yields the given chunks. */
const ctxOf = (chunks) => ({
  llm: {
    stream: () => (async function* () {
      for (const chunk of chunks) yield chunk
    })(),
  },
})

const run = async (chunks) => {
  let text = ''
  try {
    for await (const delta of streamText(ctxOf(chunks), CONFIG, {
      system: 'sys', messages: [{ role: 'user', content: 'q' }],
    }, { provider: 'deepseek-account', model: 'deepseek-flash', via: 'host' })) {
      text += delta
    }
    return { text, error: null }
  } catch (err) {
    return { text, error: err }
  }
}

// 1. Ordinary text still streams.
{
  const r = await run([
    { type: 'text-delta', index: 0, text: '你好' },
    { type: 'text-delta', index: 0, text: '，世界' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  if (r.text === '你好，世界' && !r.error) ok('text deltas stream through')
  else bad('text deltas stream through', JSON.stringify({ text: r.text, error: String(r.error) }))
}

// 2. Quota failure arrives as `finish` with an error reason, not as a throw.
{
  const r = await run([
    { type: 'finish', reason: { kind: 'error', failure: { code: 'ACCOUNT_QUOTA', message: 'quota exceeded' } } },
  ])
  if (r.error && /额度/.test(r.error.message)) ok('a quota failure explains itself', r.error.message)
  else bad('a quota failure explains itself', JSON.stringify({ error: String(r.error) }))
}

// 3. Another coded failure is translated too.
{
  const r = await run([
    { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'empty' } } },
  ])
  if (r.error && /空内容/.test(r.error.message)) ok('an empty response is reported', r.error.message)
  else bad('an empty response is reported', JSON.stringify({ error: String(r.error) }))
}

// 4. An unrecognised failure keeps the host's own message.
{
  const r = await run([
    { type: 'finish', reason: { kind: 'error', failure: { code: 'SOMETHING_ELSE', message: '上游拒绝了请求' } } },
  ])
  if (r.error && r.error.message.includes('上游拒绝了请求')) ok('an unknown failure keeps its message')
  else bad('an unknown failure keeps its message', JSON.stringify({ error: String(r.error) }))
}

// 5. Thinking alone, no answer: the old code ended with an empty bubble.
{
  const r = await run([
    { type: 'reasoning-delta', index: 0, text: '先想想……' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  if (r.error && /思考过程/.test(r.error.message)) ok('thinking without an answer is reported', r.error.message)
  else bad('thinking without an answer is reported', JSON.stringify({ error: String(r.error), text: r.text }))
}

// 6. A max-tokens finish with no text is the exact shape that broke the chat.
{
  const r = await run([
    { type: 'reasoning-delta', index: 0, text: '很长的思考……' },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ])
  if (r.error && /输出额度/.test(r.error.message)) ok('a budget spent on thinking is reported', r.error.message)
  else bad('a budget spent on thinking is reported', JSON.stringify({ error: String(r.error), text: r.text }))
}

// 7. A truncated but real answer keeps the text and says it was cut.
{
  const r = await run([
    { type: 'text-delta', index: 0, text: '前半段回答' },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ])
  if (!r.error && r.text.includes('前半段回答') && /截断/.test(r.text)) ok('a truncated answer is kept and labelled')
  else bad('a truncated answer is kept and labelled', JSON.stringify({ text: r.text, error: String(r.error) }))
}

// 8. An aborted stream is an abort, not a generic failure.
{
  const r = await run([{ type: 'finish', reason: { kind: 'aborted' } }])
  if (r.error && r.error.name === 'AbortError') ok('an aborted stream keeps AbortError', r.error.message)
  else bad('an aborted stream keeps AbortError', JSON.stringify({ name: r.error?.name, error: String(r.error) }))
}

// 9. Assistant history must carry a `source`: the host's LlmRuntime.forAdapter
//    reads message.source.replayState unguarded, so a bare assistant turn
//    crashed the stream from the second question on. The stub mimics that
//    read: any assistant message without a source fails the call.
{
  let seen = null
  const ctx = {
    llm: {
      stream: (options) => (async function* () {
        seen = options
        const bad = (options.messages || []).find((m) => m.role === 'assistant' && !m.source)
        if (bad) throw new TypeError("Cannot read properties of undefined (reading 'replayState')")
        yield { type: 'text-delta', index: 0, text: '好' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })(),
    },
  }
  let text = ''
  let error = null
  try {
    for await (const delta of streamText(ctx, CONFIG, {
      system: 'sys',
      messages: [
        { role: 'user', content: 'q1' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'q2' },
      ],
    }, { provider: 'deepseek-account', model: 'deepseek-flash', via: 'host' })) text += delta
  } catch (err) { error = err }
  const source = seen?.messages?.find((m) => m.role === 'assistant')?.source
  if (!error && text === '好' && source?.kind === 'model'
    && source.provider === 'deepseek-account' && source.model === 'deepseek-flash') {
    ok('assistant history carries a source', JSON.stringify(source))
  } else {
    bad('assistant history carries a source', JSON.stringify({ text, source, error: String(error) }))
  }
}

// 10. A raw host TypeError still lands as a readable sentence.
{
  const r = await run([
    { type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN', message: "TypeError: Cannot read properties of undefined (reading 'replayState')" } } },
  ])
  if (r.error && /不兼容/.test(r.error.message) && !/TypeError/.test(r.error.message)) ok('a raw host TypeError is translated', r.error.message)
  else bad('a raw host TypeError is translated', JSON.stringify({ error: String(r.error) }))
}

console.log(failures ? `\n${failures} failed` : '\nall chat stream checks passed')
process.exit(failures ? 1 : 0)
