import { isAbsolute, resolve, sep } from 'node:path'
import { child, completeText, digest, dir, file, indexPrefix, naturalGroup, parseIndex, requestedResume, taskFile } from './projects.js'

export const resumeText = '阅读 HANDOFF.md 继续执行'
export const isRecord = path => typeof path === 'string' && /(?:^|[\\/])HANDOFF(?:-[a-f0-9-]{36})?\.md[ .]*(?::.*)?$/i.test(path)
export function legacyPath(path) {
  return path === file || taskFile.safeParse(path).success || (typeof path === 'string' && path.endsWith('/' + file) && dir.safeParse(path.slice(0, -file.length - 1)).success)
}
function ensure(value, handoffCode = 'FILE_PATH') {
  if (!value) throw Object.assign(new Error('无法核实指定的旧交接记录。'), { handoffCode })
}

// A replay has no cwd. It can check the spelling, not grant access: the live
// guard and pre-execute hook both require the exact path under the current cwd.
const portable = path => sep === '\\' ? path.replaceAll('\\', '/') : path
export function legacyReadArgs(args, path, cwd) {
  if (typeof args?.file_path !== 'string' || !legacyPath(path)) return false
  const { offset = 1, limit = 2000 } = args
  if (offset !== 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 2000 ||
      Object.keys(args).some(key => !['file_path', 'offset', 'limit'].includes(key))) return false
  const input = portable(args.file_path)
  if (input === path || input === './' + path) return true
  if (!isAbsolute(input) || !input.endsWith('/' + path) || /(?:^|\/)\.{1,2}\//.test(input)) return false
  return cwd === undefined || !!cwd && input === portable(resolve(cwd, path))
}

export function legacyRequest(first) {
  if (first === resumeText) return [{ path: file }]
  const match = /^阅读 (.*HANDOFF.*\.md) 继续执行$/i.exec(first)
  if (!match) return
  if (taskFile.safeParse(match[1]).success) return [{ path: match[1] }]
  const names = requestedResume(first)
  ensure(names)
  return names.map(dir => ({ path: child({ dir }) }))
}

// Only real direct children are in scope. lstat also catches dangling links and junctions.
export async function verifyProjects(fs, cwd, projects, signal) {
  if (!projects) return
  ensure(naturalGroup(projects))
  const base = await fs.resolve('.', { cwd, signal })
  ensure(resolve(fs.processPath(base)) === resolve(cwd))
  const keys = new Set()
  for (const name of projects) {
    ensure((await fs.lstat(name, { cwd }, signal))?.type === 'directory')
    const target = await fs.resolve(name, { cwd, signal })
    ensure(fs.contains(base, target) && fs.processPath(target) === resolve(cwd, name) && !keys.has(target.targetKey))
    keys.add(target.targetKey)
  }
}

export async function projectTarget(fs, cwd, path, signal) {
  ensure(legacyPath(path))
  const base = await fs.resolve('.', { cwd, signal })
  ensure(resolve(fs.processPath(base)) === resolve(cwd))
  if (path.includes('/')) await verifyProjects(fs, cwd, [path.split('/')[0]], signal)
  const info = await fs.lstat(path, { cwd }, signal)
  ensure(info, 'FILE_MISSING')
  ensure(info.type === 'file')
  ensure(info.size <= 16000, 'FILE_SIZE')
  const target = await fs.resolve(path, { cwd, signal })
  ensure(fs.contains(base, target) && fs.processPath(target) === resolve(cwd, path))
  return target
}

// Trust neither an ENOENT-like string nor a partial renderer result.
function readText(message) {
  const blocks = message.content
  ensure(blocks?.length === 1 && blocks[0].type === 'text', 'FILE_RESULT')
  const output = blocks[0].text.replaceAll('\r\n', '\n')
  ensure(!/\n\((?:Output capped\. )?Showing lines [^\n]+\)\n<\/content>$/.test(output), 'FILE_PARTIAL')
  ensure(!output.endsWith('\n(End of file - total 0 lines)\n</content>'), 'FILE_EMPTY')
  const match = /^<path>[^\n]+<\/path>\n<type>file<\/type>\n<content>\n([\s\S]+)\n\n\(End of file - total (\d+) lines\)\n<\/content>$/.exec(output)
  ensure(match, 'FILE_RESULT')
  const lines = match[1].split('\n')
  ensure(lines.length === Number(match[2]) && lines.every((line, i) => line.startsWith(`${i + 1}: `)), 'FILE_RESULT')
  return lines.map(line => line.slice(line.indexOf(': ') + 2)).join('\n')
}

export const unread = state => state.legacy?.find(entry => !entry.seen)
export function observeLegacy(state, message) {
  const item = unread(state)
  const text = readText(message)
  const actual = digest(text)
  ensure(item)
  ensure(text.trim(), 'FILE_EMPTY')
  ensure(!item.digest || item.digest === actual, 'FILE_CHANGED')
  const done = text.trim() === completeText
  const legacy = state.legacy.map(i => i === item ? { ...i, digest: actual, seen: true, done } : i)
  if (text.trimStart().startsWith(indexPrefix)) {
    const items = item.path === file && parseIndex(text)
    ensure(items, 'FILE_INDEX')
    for (const i of items) if (!i.done) legacy.push({ path: child(i), digest: i.digest })
  } else if (item.digest) ensure(!done, 'FILE_INDEX')
  const pending = legacy.filter(i => i.path.includes('/') && !i.done)
  const projects = pending.length ? pending.map(i => i.path.split('/')[0]) : undefined
  const completed = !projects && (legacy.length === 1 ? done : legacy.every(i => i.done))
  return { ...state, legacy, projects, completed }
}

export async function inspectLegacy(fs, cwd, path, signal) {
  const target = await projectTarget(fs, cwd, path, signal)
  const info = await fs.stat(target, signal)
  ensure(info?.version && info.type === 'file' && info.size <= 16000)
  const text = await fs.readText(target, signal)
  return { target, version: info.version, text }
}

export async function verifyLegacy(fs, cwd, legacy, signal) {
  for (const item of legacy ?? []) {
    ensure(item.seen && item.digest)
    const row = await inspectLegacy(fs, cwd, item.path, signal)
    ensure(digest(row.text) === item.digest, 'FILE_CHANGED')
  }
  // Direct child recovery must not silently bypass a parent index.
  if (legacy?.[0].path.includes('/') && await fs.lstat(file, { cwd }, signal)) {
    const parent = await inspectLegacy(fs, cwd, file, signal)
    ensure(!parent.text.trimStart().startsWith(indexPrefix), 'FILE_PARENT')
  }
}
