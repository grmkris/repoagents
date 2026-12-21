import { lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { apply, plan } from '../src/plan.ts'
import { fixture, TestLayer } from './helpers.ts'

const opts = { force: false, version: '0.0.0', isolate: false }
const server = (url: string) => ({ type: 'http', url })

describe('plan / apply', () => {
  it.effect('creates CLAUDE.md and skill links and generated MCP files; then nothing is left', () =>
    Effect.gen(function* () {
      const root = fixture({
        'AGENTS.md': '# Repo\n',
        'apps/web/AGENTS.md': '# Web\n',
        'apps/web/CLAUDE.md': '@AGENTS.md\n',
        '.agents/skills/foo/SKILL.md': '---\nname: foo\ndescription: d\n---\n',
        '.mcp.json': JSON.stringify({ mcpServers: { myplan: { type: 'http', url: 'https://myplan.lol/mcp' } } }),
      })
      const first = yield* plan(root, opts)
      expect(first.issues).toEqual([])
      yield* apply(root, first.actions)
      expect(readlinkSync(join(root, 'CLAUDE.md'))).toBe('AGENTS.md')
      expect(readlinkSync(join(root, 'apps/web/CLAUDE.md'))).toBe('AGENTS.md')
      expect(readlinkSync(join(root, '.claude/skills/foo'))).toBe('../../.agents/skills/foo')
      expect(readFileSync(join(root, '.codex/config.toml'), 'utf8')).toContain('[mcp_servers.myplan]')
      expect((yield* plan(root, opts)).actions).toEqual([])
    }).pipe(Effect.provide(TestLayer)),
  )

  it.effect('refuses to replace a CLAUDE.md with its own content unless forced', () =>
    Effect.gen(function* () {
      const root = fixture({ 'AGENTS.md': '# A\n', 'CLAUDE.md': '# Different rules\n' })
      const p = yield* plan(root, opts)
      expect(p.issues[0]?.file).toBe('CLAUDE.md')
      expect(lstatSync(join(root, 'CLAUDE.md')).isSymbolicLink()).toBe(false)
      expect((yield* plan(root, { ...opts, force: true })).issues).toEqual([])
    }).pipe(Effect.provide(TestLayer)),
  )

  it.effect('accepts a single link to the skills directory and never manages children through it', () =>
    Effect.gen(function* () {
      const root = fixture({ '.agents/skills/one/SKILL.md': 'one', '.agents/skills/sources.json': '{}' })
      mkdirSync(join(root, '.claude'))
      symlinkSync('../.agents/skills', join(root, '.claude/skills'))
      const p = yield* plan(root, opts)
      expect(p.issues).toEqual([])
      expect(p.actions).toEqual([])
    }).pipe(Effect.provide(TestLayer)),
  )

  it.effect('refuses to create skill links through a symlink to another directory even with --force', () =>
    Effect.gen(function* () {
      const root = fixture({ '.agents/skills/one/SKILL.md': 'one', 'other/keep': 'keep' })
      mkdirSync(join(root, '.claude'))
      symlinkSync('../other', join(root, '.claude/skills'))
      const p = yield* plan(root, { ...opts, force: true })
      expect(p.issues.map((i) => i.file)).toEqual(['.claude/skills'])
      expect(p.actions).toEqual([])
    }).pipe(Effect.provide(TestLayer)),
  )

  it.effect('prunes orphan skill links and flags real dirs in .claude/skills', () =>
    Effect.gen(function* () {
      const root = fixture({ 'AGENTS.md': '# A\n', '.claude/skills/real/SKILL.md': 'x' })
      mkdirSync(join(root, '.claude/skills'), { recursive: true })
      symlinkSync('../../.agents/skills/gone', join(root, '.claude/skills/gone'))
      const p = yield* plan(root, opts)
      expect(p.actions).toContainEqual({ kind: 'unlink', file: '.claude/skills/gone' })
      expect(p.issues.some((i) => i.file === '.claude/skills/real')).toBe(true)
    }).pipe(Effect.provide(TestLayer)),
  )

  it.effect('keeps hand-written codex config and generated files that are symlinks', () =>
    Effect.gen(function* () {
      const root = fixture({
        'AGENTS.md': '# A\n',
        '.codex/config.toml': '[mcp_servers.x]\nurl = "https://x"\n',
        '.mcp.json': JSON.stringify({ mcpServers: { y: { url: 'https://y/mcp' } } }),
        'elsewhere.json': '{}',
      })
      mkdirSync(join(root, '.cursor'))
      symlinkSync('../elsewhere.json', join(root, '.cursor/mcp.json'))
      const p = yield* plan(root, opts)
      expect(p.issues.map((i) => i.file).toSorted()).toEqual(['.codex/config.toml', '.cursor/mcp.json'])
    }).pipe(Effect.provide(TestLayer)),
  )

  it.effect('reports an unparsable .mcp.json and inline secrets as issues', () =>
    Effect.gen(function* () {
      const root = fixture({ 'AGENTS.md': '# A\n', '.mcp.json': '{nope' })
      expect((yield* plan(root, opts)).issues[0]?.file).toBe('.mcp.json')
      writeFileSync(
        join(root, '.mcp.json'),
        JSON.stringify({ mcpServers: { a: { url: 'https://a', headers: { Authorization: 'Bearer x' } } } }),
      )
      expect((yield* plan(root, opts)).issues.some((i) => i.problem.includes('inline secret'))).toBe(true)
    }).pipe(Effect.provide(TestLayer)),
  )
  it.effect('a newer repoagents version is not drift', () =>
    Effect.gen(function* () {
      const root = fixture({
        '.mcp.json': JSON.stringify({ mcpServers: { myplan: { type: 'http', url: 'https://myplan.lol/mcp' } } }),
      })
      yield* apply(root, (yield* plan(root, opts)).actions)
      expect((yield* plan(root, { ...opts, version: '9.9.9' })).actions).toEqual([])
    }).pipe(Effect.provide(TestLayer)),
  )

  it.effect(
    '--isolate writes Claude allowedMcpServers and .grok/config.toml, keeps other keys, then maintains them',
    () =>
      Effect.gen(function* () {
        const root = fixture({
          '.mcp.json': JSON.stringify({ mcpServers: { myplan: server('https://myplan.lol/mcp') } }),
          '.claude/settings.json': JSON.stringify({ permissions: { deny: ['Bash(rm:*)'] } }),
        })
        yield* apply(root, (yield* plan(root, { ...opts, isolate: true })).actions)
        const settings: unknown = JSON.parse(readFileSync(join(root, '.claude/settings.json'), 'utf8'))
        expect(settings).toEqual({
          permissions: { deny: ['Bash(rm:*)'] },
          allowedMcpServers: [{ serverUrl: 'https://myplan.lol/mcp' }],
          disableClaudeAiConnectors: true,
        })
        expect(readFileSync(join(root, '.grok/config.toml'), 'utf8')).toContain('url = "https://myplan.lol/mcp"')
        expect((yield* plan(root, opts)).actions).toEqual([])
        // A new server in .mcp.json: plain sync keeps both isolation files in step.
        writeFileSync(
          join(root, '.mcp.json'),
          JSON.stringify({
            mcpServers: { myplan: server('https://myplan.lol/mcp'), mytab: server('https://mytab.lol/mcp') },
          }),
        )
        const files = (yield* plan(root, opts)).actions.map((a) => a.file).toSorted()
        expect(files).toEqual([
          '.agents/mcp_config.json',
          '.claude/settings.json',
          '.codex/config.toml',
          '.cursor/mcp.json',
          '.grok/config.toml',
        ])
      }).pipe(Effect.provide(TestLayer)),
  )

  it.effect('writes .agents/mcp_config.json for Antigravity and notes servers agy cannot express', () =>
    Effect.gen(function* () {
      const root = fixture({
        'AGENTS.md': '# A\n',
        '.mcp.json': JSON.stringify({
          mcpServers: {
            myplan: server('https://myplan.lol/mcp'),
            api: { type: 'http', url: 'https://x.dev/mcp', headers: { Authorization: 'Bearer ${API_TOKEN}' } },
          },
        }),
      })
      const first = yield* plan(root, opts)
      expect(first.issues).toEqual([])
      expect(first.notes).toEqual([
        { file: '.agents/mcp_config.json', problem: 'api left out: agy cannot expand a ${VAR} header' },
      ])
      yield* apply(root, first.actions)
      const agy: unknown = JSON.parse(readFileSync(join(root, '.agents/mcp_config.json'), 'utf8'))
      expect(agy).toEqual({ mcpServers: { myplan: { serverUrl: 'https://myplan.lol/mcp' } } })
      expect((yield* plan(root, opts)).actions).toEqual([])
    }).pipe(Effect.provide(TestLayer)),
  )

  it.effect('leaves a hand-kept .agents/mcp_config.json alone when it says the same in another order', () =>
    Effect.gen(function* () {
      const root = fixture({
        'AGENTS.md': '# A\n',
        '.mcp.json': JSON.stringify({ mcpServers: { myplan: server('https://myplan.lol/mcp') } }),
        '.agents/mcp_config.json': '{\n    "mcpServers": { "myplan": { "serverUrl": "https://myplan.lol/mcp" } }\n}\n',
      })
      const p = yield* plan(root, opts)
      expect(p.issues).toEqual([])
      expect(p.actions.map((a) => a.file)).not.toContain('.agents/mcp_config.json')
      writeFileSync(join(root, '.agents/mcp_config.json'), '{"mcpServers":{}}\n')
      expect((yield* plan(root, opts)).actions.map((a) => a.file)).toContain('.agents/mcp_config.json')
    }).pipe(Effect.provide(TestLayer)),
  )
})
