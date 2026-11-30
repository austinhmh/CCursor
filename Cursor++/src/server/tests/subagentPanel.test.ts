import { describe, expect, it } from 'vitest'
import { webToolsSearchModelId } from '../../shared/subagentConfig'
import { createSubagentEditor } from '../../ui/webview/subagents'

function createEditor() {
  const sent: Array<any> = []
  const editor = createSubagentEditor(message => sent.push(message))
  editor.load()
  editor.receive({ requestId: sent.at(-1).requestId, ok: true, config: { schemaVersion: 1 } })
  return { editor, sent }
}

describe('subagent panel', () => {
  it('shows effective inherited parameters without copying defaults', () => {
    const { editor } = createEditor()
    editor.providers = ['first', 'second'].map(identifier => ({
      id: identifier,
      name: identifier,
      type: 'openai-responses',
      baseUrl: '',
      auth: { kind: 'apiKey', value: '' },
      models: [{ id: `${identifier}-internal`, apiModel: 'same-api', displayName: 'Model', thinking: false }],
    }))
    expect(editor.models().map(option => option.label)).toEqual(['first / Model', 'second / Model'])
    editor.setModel('default', 'first-internal')
    editor.setParameter('default', 'reasoningEffort', 'high')
    editor.setParameter('default', 'fast', 'false')
    editor.setParameter('default', 'contextTokenLimit', '256000')
    expect(editor.own('deepResearch')).toBeUndefined()
    expect(editor.modelInheritanceLabel('deepResearch')).toBe('Use unified default (first / Model)')
    expect(editor.summary('deepResearch')).toBe('first / Model / Reasoning: high / Fast: Off / Context: 256000')
    editor.setModel('deepResearch', 'second-internal')
    expect(editor.own('deepResearch')).toEqual({ modelId: 'second-internal' })
    editor.setModel('deepResearch', '')
    expect(editor.summary('deepResearch')).toContain('Fast: Off')
    editor.setModel('default', 'deleted')
    expect(editor.summary('deepResearch')).toContain('Missing model: deleted')
    expect(editor.own('default')).toEqual({ modelId: 'deleted' })
  })

  it('labels model defaults without turning inherited values into overrides', () => {
    const { editor } = createEditor()
    expect(editor.rows).toEqual(['default', 'explore', 'generalPurpose', 'deepResearch', 'webSearch'])
    expect(editor.modelInheritanceLabel('default')).toContain('main agent model at runtime')
    editor.providers = [{
      id: 'provider',
      name: 'austin-oai',
      type: 'openai-responses',
      baseUrl: '',
      auth: { kind: 'apiKey', value: '' },
      models: [{ id: 'selected', apiModel: 'gpt-6-luna', displayName: 'gpt-6-luna', thinking: true, thinkingLevel: 'max', fastMode: true, contextTokenLimit: 600000 }],
    }]
    editor.setModel('default', 'selected')
    expect(editor.modelInheritanceLabel('deepResearch')).toBe('Use unified default (austin-oai / gpt-6-luna)')
    expect(editor.parameterDefaultLabel('default', 'reasoningEffort')).toBe('Model default (max)')
    expect(editor.parameterDefaultLabel('default', 'fast')).toBe('Model default (On)')
    expect(editor.parameterDefaultLabel('default', 'contextTokenLimit')).toBe('Model default (600000)')
    expect(editor.own('deepResearch')).toBeUndefined()
  })

  it('offers webSearch any model but Chat Completions, Web Tools, or the unified default', () => {
    const { editor } = createEditor()
    editor.providers = (['anthropic', 'openai-chat'] as const).map(type => ({
      id: type,
      name: type,
      type,
      baseUrl: '',
      auth: { kind: 'apiKey', value: '' },
      models: [{ id: `${type}-model`, apiModel: `api-${type}`, displayName: 'Model', thinking: false }],
    }))
    expect(editor.models('webSearch').map(option => option.id)).toEqual(['anthropic-model'])
    editor.setModel('default', 'anthropic-model')
    expect(editor.own('webSearch')).toBeUndefined()
    expect(editor.modelInheritanceLabel('webSearch')).toBe('Use unified default (anthropic / Model)')
    editor.setModel('webSearch', 'anthropic-model')
    editor.setParameter('webSearch', 'reasoningEffort', 'high')
    expect(editor.draft.webSearch).toEqual({ modelId: 'anthropic-model', reasoningEffort: 'high' })
    expect(editor.summary('webSearch')).toBe('anthropic / Model / Reasoning: high')
    editor.setModel('webSearch', webToolsSearchModelId)
    expect(editor.usesWebTools('webSearch')).toBe(true)
    expect(editor.summary('webSearch')).toBe('Web Tools search APIs')
    editor.setModel('webSearch', '')
    expect(editor.draft.webSearch).toBeUndefined()
    expect(editor.draft.overrides).toBeUndefined()
  })

  it('requires a matching save ACK and preserves the failed draft', () => {
    const { editor, sent } = createEditor()
    editor.setModel('default', 'model')
    for (const value of ['true', 'false', '']) {
      editor.setParameter('default', 'fast', value)
      expect(editor.own('default')?.fast).toBe(value ? value === 'true' : undefined)
    }
    editor.save()
    editor.setModel('default', 'blocked')
    expect(editor.own('default')?.modelId).toBe('model')
    editor.receive({ requestId: 'wrong', ok: true, config: { schemaVersion: 1 } })
    expect(editor.busy).toBe(true)
    editor.receive({ requestId: sent.at(-1).requestId, ok: false, error: 'Write failed' })
    expect(editor.committed).toEqual({ schemaVersion: 1 })
    expect(editor.dirty()).toBe(true)
    editor.save()
    editor.receive({ requestId: sent.at(-1).requestId, ok: true, config: sent.at(-1).config })
    expect(editor.saved).toBe(true)
    expect(editor.dirty()).toBe(false)
    editor.setModel('default', 'other')
    editor.cancel()
    expect(editor.own('default')?.modelId).toBe('model')
  })

  it('does not manufacture saved settings from a corrupt load', () => {
    const editor = createSubagentEditor(() => {})
    editor.load()
    editor.receive({ requestId: editor.pendingRequestId, ok: false, error: 'Invalid JSON' })
    expect(editor.committed).toBeNull()
    expect(editor.busy).toBe(false)
    editor.setModel('default', 'blocked')
    expect(editor.own('default')).toBeUndefined()
  })
})
