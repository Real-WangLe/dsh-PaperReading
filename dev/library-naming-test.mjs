// Library naming and selection-length behaviour, exercised over HTTP.
//
//   node dev/library-naming-test.mjs
//
// Two regressions this pins down:
//   1. A locally uploaded file used to be relabelled with whatever the first
//      page's largest font said, because the post-parse fallback fired whenever
//      the stored title differed from the file name by an extension — which is
//      all of them. Underscores in the name were rewritten to spaces too.
//   2. The selection translation refused anything over 1200 characters, which
//      is about one long paragraph in a datasheet.
const BASE = process.env.BASE || 'http://127.0.0.1:7788'
const API = `${BASE}/paper-studio/api`

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

// Minimal valid one-page PDF, enough for the upload route's %PDF- check.
const PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n' +
  'trailer<</Root 1 0 R>>\n%%EOF\n', 'latin1')

// The uploaded paper is removed at the end: leaving a blank one-page PDF in a
// shared dev library made every browser test pick it up as "the first paper".
const uploaded = []

// 1. The title comes from the file name, verbatim.
const FILE_NAME = 'Motorcomm_YT8521_DS_v1.06.pdf'
{
  const res = await fetch(`${API}/import/upload`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-ps-name': encodeURIComponent(FILE_NAME) },
    body: PDF,
  })
  const data = await res.json().catch(() => null)
  const paper = data?.paper
  if (!paper) {
    bad('upload returns a paper', JSON.stringify(data).slice(0, 120))
  } else {
    const expected = FILE_NAME.replace(/\.pdf$/i, '')
    if (paper.title === expected) ok('uploaded paper keeps the file name', paper.title)
    else bad('uploaded paper keeps the file name', `title=${JSON.stringify(paper.title)} expected=${JSON.stringify(expected)}`)

    if (paper.fileName === FILE_NAME) ok('file name stored verbatim', paper.fileName)
    else bad('file name stored verbatim', JSON.stringify(paper.fileName))
    uploaded.push(paper.id)
  }
}

// 2. A later parse must not rename it. The parse route takes the browser's
//    extracted text; sending one with an obvious "title" line proves whether the
//    fallback still overwrites.
{
  const state = await (await fetch(`${API}/state`)).json()
  const paper = (state.papers || []).find((p) => p.title.startsWith('Motorcomm_YT8521'))
  if (!paper) {
    bad('the uploaded paper is in the library', 'not found')
  } else {
    await fetch(`${API}/paper/${paper.id}/text`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pages: [1],
        paragraphs: [
          { i: 0, page: 1, heading: 'h', text: 'A Completely Different Heading From The Page' },
          { i: 1, page: 1, text: 'Body text that follows the heading and is long enough to look like a paragraph in a datasheet.' },
        ],
      }),
    })
    const after = await (await fetch(`${API}/state`)).json()
    const renamed = (after.papers || []).find((p) => p.id === paper.id)
    const expected = FILE_NAME.replace(/\.pdf$/i, '')
    if (renamed?.title === expected) ok('parsing does not rename the paper', renamed.title)
    else bad('parsing does not rename the paper', `title=${JSON.stringify(renamed?.title)}`)
  }
}

// 3. A selection of one long paragraph is accepted and gets a token budget that
//    fits it. The route is a stream, so read the first event to see whether it
//    started instead of failing with 400.
{
  const state = await (await fetch(`${API}/state`)).json()
  const paper = (state.papers || [])[0]
  const long = 'Datasheet '.repeat(260).trim() // ~2600 chars
  const res = await fetch(`${API}/paper/${paper.id}/translate-selection`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: long, target: 'zh' }),
  })
  const first = (await res.text()).split('\n')[0] || ''
  if (res.status === 200 && !first.includes('太长') && !first.includes('error')) {
    ok('a 2600-character selection is accepted', `${long.length} chars`)
  } else {
    bad('a 2600-character selection is accepted', `${res.status} ${first.slice(0, 120)}`)
  }
}

// Clean up so repeated runs do not accumulate blank papers in the dev library.
for (const id of uploaded) {
  await fetch(`${API}/paper/${id}`, { method: 'DELETE' }).catch(() => {})
}

console.log(failures ? `\n${failures} failed` : '\nall library-naming checks passed')
process.exit(failures ? 1 : 0)
