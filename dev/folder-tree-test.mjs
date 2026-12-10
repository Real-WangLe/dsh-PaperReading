// Nested folders: create, read back, and delete without losing content.
//
//   node dev/folder-tree-test.mjs
//
// Deleting a folder used to be a question with no good answer: dropping the
// subtree would delete papers the user never asked to delete, and keeping them
// under a deleted parent would orphan them. Both cases are covered here.
const BASE = process.env.BASE || 'http://127.0.0.1:7788'
const API = `${BASE}/paper-studio/api`

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

const post = (path, body) => fetch(API + path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }))
const del = (path) => fetch(API + path, { method: 'DELETE' }).then((r) => r.json())
const state = () => fetch(`${API}/state`).then((r) => r.json())

// 1. Create a parent and a child under it.
const parentName = `测试专题-${Date.now()}`
const parent = (await post('/folders', { name: parentName })).json?.folder
if (parent?.id) ok('create a top-level folder', parent.name)
else bad('create a top-level folder', JSON.stringify(parent))

let child = null
if (parent?.id) {
  const childName = `${parentName}-子级`
  const res = await post('/folders', { name: childName, parentId: parent.id })
  child = res.json?.folder
  if (child?.parentId === parent.id) ok('create a child folder', child.name)
  else bad('create a child folder', JSON.stringify(child))
}

// 2. The hierarchy survives a read.
{
  const st = await state()
  const storedParent = (st.folders || []).find((f) => f.id === parent?.id)
  const storedChild = (st.folders || []).find((f) => f.id === child?.id)
  if (storedParent && storedParent.parentId == null && storedChild?.parentId === parent.id) {
    ok('the tree round-trips through /state')
  } else {
    bad('the tree round-trips through /state', JSON.stringify({ storedParent, storedChild }).slice(0, 160))
  }
}

// 3. A nonexistent parent is refused rather than silently orphaning the folder.
//    The folder created here is deleted again: leaving one behind on every run
//    filled the dev library with rows named 孤儿.
{
  const res = await post('/folders', { name: '孤儿', parentId: 'does-not-exist' })
  if (res.json?.folder?.parentId == null) ok('a missing parent falls back to top level')
  else bad('a missing parent falls back to top level', JSON.stringify(res.json))
  if (res.json?.folder?.id) await del(`/folders/${res.json.folder.id}`)
}

// 4. Deleting the parent lifts the child instead of deleting it.
if (child?.id) {
  await del(`/folders/${parent.id}`)
  const st = await state()
  const survivor = (st.folders || []).find((f) => f.id === child.id)
  if (survivor && survivor.parentId == null) ok('deleting a parent keeps its children', survivor.name)
  else bad('deleting a parent keeps its children', JSON.stringify(survivor))
  // Clean up the survivor so repeated runs do not pile up folders.
  await del(`/folders/${child.id}`)
}

// 5. Moving a folder into its own descendant is refused.
{
  const a = (await post('/folders', { name: `循环A-${Date.now()}` })).json?.folder
  const b = a ? (await post('/folders', { name: `循环B-${Date.now()}`, parentId: a.id })).json?.folder : null
  if (a && b) {
    const res = await post(`/folders/${a.id}`, { parentId: b.id })
    if (res.status === 400) ok('moving a folder under its own child is rejected')
    else bad('moving a folder under its own child is rejected', `${res.status} ${JSON.stringify(res.json).slice(0, 100)}`)
    await del(`/folders/${a.id}`)
    await del(`/folders/${b.id}`)
  }
}

console.log(failures ? `\n${failures} failed` : '\nall folder-tree checks passed')
process.exit(failures ? 1 : 0)
