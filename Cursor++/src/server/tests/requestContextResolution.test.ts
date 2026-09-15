import { beforeEach, describe, expect, it } from 'vitest'
import { encodeBlob } from '../handlers/agent/blob'
import { cacheBlob, resetBlobCacheForTests } from '../handlers/agent/blobStore'
import { parseRunRequest } from '../handlers/agent/protocol'
import {
  capturePromptSnapshot,
  mergePromptContext,
  readPromptSnapshot,
} from '../handlers/agent/requestContextSnapshot'

beforeEach(() => {
  resetBlobCacheForTests()
})

describe('prompt context coverage resolution', () => {
  it('accepts a first-turn partial context and preserves its coverage metadata', () => {
    const currentContext = {
      env: { workspacePaths: [] },
      rules: [{ content: 'Available rule' }],
      rulesInfoComplete: true,
      envInfoComplete: true,
      mcpInfoComplete: false,
      agentSkillsInfoComplete: false,
      customSubagentsInfoComplete: true,
      mcpFileSystemInfoComplete: false,
      gitRepoInfoComplete: false,
      gitStatusInfoComplete: false,
    }

    const resolution = mergePromptContext(currentContext)

    expect(resolution.context).toEqual(currentContext)
    expect(resolution.incompleteDomains).toEqual(['mcp', 'mcpFileSystem', 'skills', 'gitRepositories'])
    expect(resolution.inheritedDomains).toEqual([])
  })

  it('inherits only incomplete domains while independent current settings stay authoritative', () => {
    const previousContext = {
      rules: [{ content: 'Stable previous rule' }],
      cloudRule: 'Previous AGENTS.md',
      rulesInfoComplete: true,
      env: { workspacePaths: ['/previous'] },
      envInfoComplete: true,
      webSearchEnabled: true,
    }
    const currentContext = {
      rules: [],
      rulesInfoComplete: false,
      env: { workspacePaths: ['/current'] },
      envInfoComplete: true,
      webSearchEnabled: false,
    }

    const resolution = mergePromptContext(currentContext, previousContext)

    expect(resolution.context).toEqual({
      rules: [{ content: 'Stable previous rule' }],
      cloudRule: 'Previous AGENTS.md',
      rulesInfoComplete: false,
      env: { workspacePaths: ['/current'] },
      envInfoComplete: true,
    })
    expect(resolution.inheritedDomains).toEqual(['rules'])
  })

  it('keeps new current data when both current and previous domains are incomplete', () => {
    const resolution = mergePromptContext({
      rules: [{ fullPath: '/workspace/current.mdc', content: 'Current partial rule' }],
      rulesInfoComplete: false,
    }, {
      rules: [{ fullPath: '/workspace/previous.mdc', content: 'Previous partial rule' }],
      rulesInfoComplete: false,
    })

    expect(resolution.context.rules).toEqual([
      { fullPath: '/workspace/current.mdc', content: 'Current partial rule' },
    ])
    expect(resolution.context.rulesInfoComplete).toBe(false)
    expect(resolution.inheritedDomains).toEqual([])
  })

  it('keeps a successfully fetched current ref-part authoritative', () => {
    const resolution = mergePromptContext({
      tools: [{ name: 'current-tool' }],
      mcpInfoComplete: false,
    }, {
      tools: [{ name: 'previous-tool' }],
      mcpInfoComplete: true,
    }, {
      authoritativeDomains: ['mcp'],
    })

    expect(resolution.context.tools).toEqual([{ name: 'current-tool' }])
    expect(resolution.inheritedDomains).toEqual([])
  })

  it('treats a complete current domain as authoritative, including explicit removal', () => {
    const resolution = mergePromptContext({
      rules: [],
      rulesInfoComplete: true,
    }, {
      rules: [{ content: 'Removed rule' }],
      cloudRule: 'Removed AGENTS.md',
      rulesInfoComplete: true,
    })

    expect(resolution.context).toEqual({ rules: [], rulesInfoComplete: true })
    expect(resolution.inheritedDomains).toEqual([])
  })

  it('keeps legacy contexts without completeness fields authoritative', () => {
    const resolution = mergePromptContext({ rules: [] }, {
      rules: [{ content: 'Old rule' }],
      rulesInfoComplete: true,
    })

    expect(resolution.context).toEqual({ rules: [] })
    expect(resolution.inheritedDomains).toEqual([])
  })

  it('does not inherit git status after repository identity changes', () => {
    const resolution = mergePromptContext({
      gitRepos: [{ path: '/workspace', remoteUrl: 'new-origin' }],
      gitRepoInfoComplete: true,
      gitStatusInfoComplete: false,
    }, {
      gitRepos: [{ path: '/workspace', remoteUrl: 'old-origin', status: 'clean', branchName: 'main' }],
      gitRepoInfoComplete: true,
      gitStatusInfoComplete: true,
    })

    expect(resolution.context.gitRepos).toEqual([{
      path: '/workspace',
      remoteUrl: 'new-origin',
    }])
    expect(resolution.context.gitStatusInfoComplete).toBe(false)
    expect(resolution.inheritedDomains).toEqual([])
  })

  it('inherits git status only for the same repository identity', () => {
    const resolution = mergePromptContext({
      gitRepos: [{ path: '/workspace', remoteUrl: 'same-origin' }],
      gitRepoInfoComplete: true,
      gitStatusInfoComplete: false,
    }, {
      gitRepos: [{ path: '/workspace', remoteUrl: 'same-origin', status: 'clean', branchName: 'main' }],
      gitRepoInfoComplete: true,
      gitStatusInfoComplete: true,
    })

    expect(resolution.context.gitRepos).toEqual([{
      path: '/workspace',
      remoteUrl: 'same-origin',
      status: 'clean',
      branchName: 'main',
    }])
    expect(resolution.inheritedDomains).toEqual(['gitRepositories'])
  })

  it('stores a snapshot in a raw root and reloads only version and context', () => {
    const snapshot = capturePromptSnapshot({
      env: { workspacePaths: [] },
      envInfoComplete: true,
      gitRepos: [],
      gitRepoInfoComplete: false,
      gitStatusInfoComplete: false,
    })!
    const rootBlob = encodeBlob({
      role: 'user',
      content: 'request',
      providerOptions: {
        cursor: {
          promptSnapshot: {
            ...snapshot,
            modelId: 'ignored-old-field',
            overrides: { contextTokenLimit: 1_000_000 },
          },
        },
      },
    })
    cacheBlob(rootBlob.blobId, rootBlob.blobData)

    expect(readPromptSnapshot([rootBlob.blobId])).toEqual(snapshot)
  })

  it('does not snapshot execution permissions or request-local context', () => {
    const snapshot = capturePromptSnapshot({
      env: {
        workspacePaths: ['/workspace'],
        sandboxEnabled: true,
        computerUseSupported: true,
      },
      rules: [{ content: 'Stable rule' }],
      webSearchEnabled: true,
      webFetchEnabled: true,
      supportsMcpAuth: true,
      fileContents: { '/workspace/secret.ts': 'request local' },
    })

    expect(snapshot?.context).toEqual({
      env: { workspacePaths: ['/workspace'] },
      rules: [{ content: 'Stable rule' }],
    })
  })

  it('rejects malformed coverage metadata without rejecting a valid false value', () => {
    expect(() => mergePromptContext({ gitRepoInfoComplete: 'false' }))
      .toThrow('request_context_invalid: gitRepoInfoComplete')
    expect(() => mergePromptContext({ gitRepoInfoComplete: false })).not.toThrow()
  })

  it('overlays restored stable domains without dropping current transient context', () => {
    const parsed = parseRunRequest({
      runRequest: {
        conversationId: 'transient-context',
        modelDetails: { modelId: 'gpt-5.4-medium' },
        action: {
          userMessageAction: {
            userMessage: { text: 'Use the attached file' },
            requestContext: {
              rules: [{ content: 'Partial current rule' }],
              fileContents: { '/workspace/current.ts': 'export const current = true' },
              projectLayouts: [{ path: '/workspace' }],
            },
          },
        },
      },
    }, {
      rules: [{ content: 'Inherited stable rule' }],
      rulesInfoComplete: true,
    })

    expect(parsed.cursorRules.some(rule => rule.content === 'Inherited stable rule')).toBe(true)
    expect(parsed.fileContents).toEqual({ '/workspace/current.ts': 'export const current = true' })
    expect(parsed.projectLayouts).toEqual([{ path: '/workspace' }])
  })
})
