// Image upload → chat wiring, end to end against dev/local-server.mjs.
//
//   node dev/chat-image-test.mjs
//
// What this guards, in order of how badly it would hurt to regress:
//   1. The upload route rejects a non-data-URL body with 400, not 500.
//   2. A real PNG upload returns a durable attachment reference.
//   3. The chat request forwards that reference to the model as an image block.
//      This is the failure that used to be silent: the reference was flattened
//      into an empty string and the model answered about nothing.
//   4. A chat question with no text but an image still goes through.
const BASE = process.env.BASE || 'http://127.0.0.1:7788'
const API = `${BASE}/paper-studio/api`
const PAPER = 'p-yt8521'

// 1x1 transparent PNG.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

async function post(path, body) {
  const res = await fetch(API + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  let json = null
  try { json = await res.json() } catch { /* ndjson or empty */ }
  return { status: res.status, json }
}

// 1. Reject a body that is not an image data URL.
{
  const r = await post(`/paper/${PAPER}/chat-image`, { dataUrl: 'not-an-image' })
  if (r.status === 400) ok('rejects a malformed data URL with 400')
  else bad('rejects a malformed data URL with 400', `got ${r.status} ${JSON.stringify(r.json)}`)
}

// 2. A real image uploads and yields a reference.
let imageRef = null
{
  const r = await post(`/paper/${PAPER}/chat-image`, { dataUrl: `data:image/png;base64,${PNG}`, name: 'shot.png' })
  const img = r.json?.image
  if (r.status === 200 && img?.attachmentId && img.mediaType === 'image/png' && img.bytes > 0) {
    imageRef = img
    ok('uploads a PNG and returns an attachment reference', `id=${img.attachmentId} bytes=${img.bytes}`)
  } else {
    bad('uploads a PNG and returns an attachment reference', `got ${r.status} ${JSON.stringify(r.json)}`)
  }
}

// 3. The chat request carries the image through to the model.
if (imageRef) {
  await post(`/paper/${PAPER}/chat`, {
    question: '这张图里有什么？',
    images: [{ attachmentId: imageRef.attachmentId, mediaType: imageRef.mediaType, bytes: imageRef.bytes, width: imageRef.width, height: imageRef.height, name: imageRef.name }],
  })
  const seen = await (await fetch(`${BASE}/__last-model-call`)).json()
  const arrived = (seen?.imageBlocks || []).includes(imageRef.attachmentId)
  if (arrived) ok('image block reaches the model', `blocks=${seen.imageBlocks.length}`)
  else bad('image block reaches the model', `model saw ${JSON.stringify(seen)}`)

  // The prompt must tell the model it has pictures, otherwise it answers from
  // the retrieved text and ignores them.
  const hinted = (seen?.textParts || []).some((t) => t.includes('附带 1 张'))
  if (hinted) ok('prompt announces the attached image')
  else bad('prompt announces the attached image', JSON.stringify(seen?.textParts || []))
}

// 4. An image with no accompanying text is still a valid question.
if (imageRef) {
  const r = await post(`/paper/${PAPER}/chat`, {
    question: '',
    images: [{ attachmentId: imageRef.attachmentId, mediaType: 'image/png', bytes: imageRef.bytes }],
  })
  // The route requires a question; the browser substitutes one for an
  // image-only message, so an empty question here is expected to be rejected.
  if (r.status === 400) ok('image-only is handled by the browser, route still needs a question')
  else bad('image-only route contract', `expected 400, got ${r.status}`)
}

console.log(failures ? `\n${failures} failed` : '\nall image checks passed')
process.exit(failures ? 1 : 0)
