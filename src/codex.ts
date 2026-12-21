import { parseTOML, type AST } from 'toml-eslint-parser'
import { isGenerated } from './render.ts'

/** Only the top-level namespace belongs to repoagents. A profile can have its own nested keys. */
const isMcp = (node: AST.TOMLTable | AST.TOMLKeyValue): boolean => {
  const key = node.key.keys[0]
  return (key?.type === 'TOMLBare' ? key.name : key?.value) === 'mcp_servers'
}

// Remove the declaration's physical lines (including any inline comment) and one separator.
// Using parser ranges keeps strings, comments and formatting outside MCP declarations intact.
const removeDeclarations = (source: string, nodes: readonly AST.HasLocs[]): string => {
  let offset = 0
  let kept = ''
  for (const {
    range: [start, end],
  } of nodes) {
    const lineStart = source.lastIndexOf('\n', start - 1) + 1
    kept += source.slice(offset, lineStart)
    const newline = source.indexOf('\n', end)
    offset = newline === -1 ? source.length : newline + 1
    if (source.startsWith('\r\n', offset)) offset += 2
    else if (source.startsWith('\n', offset)) offset++
  }
  return kept + source.slice(offset)
}

export const mergeCodex = (
  source: string,
  generated: string,
  force: boolean,
): { content: string } | { problem: string } => {
  let doc: AST.TOMLProgram
  try {
    doc = parseTOML(source)
  } catch {
    return { problem: 'invalid Codex TOML; fix it before syncing MCP servers' }
  }
  const servers = doc.body[0].body.filter(isMcp)
  const first = servers[0]?.range[0] ?? source.length
  const marker = doc.comments.find(
    (c) => c.range[0] < first && c.loc.start.column === 0 && isGenerated(source.slice(...c.range)),
  )
  if (!marker && servers.length > 0 && !force)
    return { problem: 'hand-written MCP settings; move servers into .mcp.json, then --force' }
  const removed = marker ? [marker, ...servers] : servers
  const kept = removeDeclarations(source, removed)
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const prefix = kept.length === 0 || kept.endsWith('\n') ? kept : kept + eol
  return { content: prefix + generated.replaceAll('\n', eol) }
}
