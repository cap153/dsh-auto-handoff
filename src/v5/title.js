const fallback = '交接任务'

function shortLabel(subject) {
  // Check the whole clause before truncation. Fold compatibility characters for
  // detection only: full-width identifiers and grouped digits are still IDs.
  if (!/^[\p{L}\p{M}\p{N} +、-]+$/u.test(subject) || !/\p{L}/u.test(subject) ||
    /[a-z0-9-]{18}|(?:\p{Nd}[ +-]*){5}\p{Nd}/iu.test(subject.normalize('NFKC'))) return fallback
  if ([...subject].length <= 16) return subject
  let short = ''
  for (const { segment } of new Intl.Segmenter('zh', { granularity: 'word' }).segment(subject)) {
    if ([...short + segment].length > 15) break
    short += segment
  }
  return short ? short.trimEnd() + '…' : fallback
}

// Use only the opening clause of the first remaining task. Neither the next
// steps, context, project paths nor the internal task id belong in the sidebar.
export function handoffTitle(text, { depth, projects }) {
  const first = text.match(/^## 待办与验收\r?\n([^\r\n\u0085\u2028\u2029]+)/)?.[1] ?? ''
  const prefix = projects ? `【${projects[0]}】` : ''
  const subject = (first.startsWith(prefix) ? first.slice(prefix.length) : '')
    .replace(/^\s*(?:[-*•]\s+|\d+[.、)]\s*)?(?:\[ \]\s*)?/, '')
    .replace(/^(?:待办|任务|目标)[：:]\s*/, '').replace(/^(?:请)?继续(?=修复|实现|优化|排查|检查|完成|验证)/, '')
    .split(/[，。；！？,;!?]|\.(?=\s|$)/, 1)[0].replace(/\s+/g, ' ').trim()
  return `${shortLabel(subject)}${projects?.length > 1 ? `等${projects.length}项` : ''} · 续${depth}`
}
