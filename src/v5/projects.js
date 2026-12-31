import { createHash } from 'node:crypto'
import { z } from 'zod'

export const file = 'HANDOFF.md'
export const taskFile = z.string().regex(/^HANDOFF-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.md$/)
export const completeText = '全部验收通过，无需续接。'
export const normalize = text => text.replaceAll('\r\n', '\n').replace(/\n$/, '')
export const hash = text => createHash('sha256').update(text).digest('hex')
export const digest = text => hash(normalize(text))
export const fingerprint = z.string().regex(/^[a-f0-9]{64}$/)
export const child = item => `${item.dir}/${file}`
export const indexPrefix = '# 多项目交接'
const indexTitle = `${indexPrefix} v1`

// Literal, portable single components only. No device names or case aliases.
export const dir = z.string().min(1).max(80).regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u)
  .refine(s => !/[ .]$/.test(s) && !/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i.test(s) && s.normalize('NFKC') === s)
const distinct = names => new Set(names.map(s => s.toUpperCase())).size === names.length
export const projectList = z.array(dir).min(1).max(8).refine(distinct)
export const naturalGroup = names => projectList.safeParse(names).data

export function registration(text) {
  const match = /^交接项目[：:](.*)$/.exec(text.trim().split(/\r?\n/, 1)[0])
  if (!match) return
  try {
    const names = naturalGroup(JSON.parse(match[1]))
    return names?.length >= 2 ? names : null
  } catch { return null }
}

// Recognize a positive request, not every name mentioned in a conversation.
export function requestedProjects(text) {
  const request = /^(?:(?:现在|接下来|请|你|帮我|帮忙|只|分别|继续|please\b)\s*)*(?:审查|审阅|检查|评审|修复|修改|测试|开发|review\b|audit\b|test\b)\s*(?:一下\s*)?(.+)$/iu
  const clauses = text.trim().split(/[\n，。；！？;!?]/).map(s => s.trim())
  const targets = clauses.filter((s, i) => i === 0 || /^(?:请|只|帮我)/.test(s)).map(s => request.exec(s)?.[1]).filter(Boolean)
  if (targets.length !== 1) return
  const clause = targets[0].split(/(?:\s+|(?<=[a-z0-9`"'])|(?:项目|目录))(?:中|里)?的/iu, 1)[0]
    .replace(/\s*(?:这两个|两个|这几个)?项目$/, '')
  return naturalGroup(clause.split(/(?:、|和|与|以及|,|\band\b)/iu).map(part => {
    const value = part.trim().replace(/^(?:项目|目录|子目录)\s*/, '').replace(/\s*(?:项目|目录)$/, '')
    return /^([`"'])(.+)\1$/.exec(value)?.[2] ?? (/\s/.test(value) ? '' : value)
  }))
}

export function requestedResume(text) {
  const match = /^阅读 (.+\/HANDOFF\.md) 继续执行$/.exec(text.trim())
  if (!match) return
  const names = match[1].split('、').map(path => /^([^/]+)\/HANDOFF\.md$/.exec(path)?.[1])
  if (naturalGroup(names)) return names
  throw new Error('请核实项目记录的相对路径。')
}

// Legacy indexes are read-only. Never interpret an arbitrary Markdown path as a project.
export function renderIndex(items) {
  if (items.every(i => i.done)) return completeText
  return [indexTitle, ...items.map(i => `- [${i.done ? 'x' : ' '}] ${child(i)} ${i.digest ?? '-'}`)].join('\n')
}
export function parseIndex(text) {
  const items = text.split('\n').slice(1).map(row => {
    const m = /^- \[([x ])\] (.+)\/HANDOFF\.md (-|[a-f0-9]{64})$/.exec(row)
    if (m) return { dir: m[2], done: m[1] === 'x', digest: m[3] === '-' ? undefined : m[3] }
  })
  if (!naturalGroup(items.map(i => i?.dir)) || renderIndex(items) !== text ||
      items.some(i => i.done ? i.digest && i.digest !== digest(completeText) : !i.digest)) return
  return items
}
