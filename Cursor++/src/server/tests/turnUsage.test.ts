import { unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { resetAgentDatabaseForTests } from '../database/sqlite'
import { addRequestToTurnUsage, emptyTurnUsage, loadTurnUsages, onTurnUsageUpdate, recordTurnUsage } from '../database/turnUsage'

let databasePath = ''

beforeEach(async () => {
  databasePath = join(tmpdir(), `.tmp-turn-usage-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
  process.env.BYOK_AGENT_DB_PATH = databasePath
  await resetAgentDatabaseForTests()
})

afterEach(async () => {
  await resetAgentDatabaseForTests()
  delete process.env.BYOK_AGENT_DB_PATH
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      unlinkSync(`${databasePath}${suffix}`)
    }
    catch {}
  }
})

it('accumulates requests and skips the ones that cannot be timed', () => {
  const turnUsage = emptyTurnUsage('turn-a')
  addRequestToTurnUsage(turnUsage, { inputTokens: 10, outputTokens: 200, cacheReadTokens: 100, cacheWriteTokens: 10 }, 1_000, 3_000, 5_000)
  addRequestToTurnUsage(turnUsage, { inputTokens: 10, outputTokens: 100, cacheReadTokens: 150 }, 10_000, 11_000, 12_000)
  addRequestToTurnUsage(turnUsage, { inputTokens: 10, outputTokens: 0 }, 20_000, 21_000, 22_000)
  addRequestToTurnUsage(turnUsage, { inputTokens: 10, outputTokens: 50 }, 30_000, undefined, 31_000)

  expect(turnUsage).toEqual({
    turnId: 'turn-a',
    cacheReadTokens: 250,
    cacheWriteTokens: 10,
    timedRequestCount: 2,
    ttftTotalMs: 3_000,
    timedOutputTokens: 300,
    generationTotalMs: 3_000,
  })
})

it('keeps the latest usage of a turn and notifies listeners', async () => {
  const notifiedReads: number[] = []
  const stopListening = onTurnUsageUpdate(usage => notifiedReads.push(usage.cacheReadTokens))
  await recordTurnUsage({ ...emptyTurnUsage('turn-a'), cacheReadTokens: 100 })
  const latestUsage = {
    turnId: 'turn-a',
    cacheReadTokens: 250,
    cacheWriteTokens: 15,
    timedRequestCount: 2,
    ttftTotalMs: 3_000,
    timedOutputTokens: 300,
    generationTotalMs: 4_000,
  }
  await recordTurnUsage(latestUsage)
  stopListening()

  expect(notifiedReads).toEqual([100, 250])
  expect(await loadTurnUsages(['turn-a', 'missing'])).toEqual([latestUsage])
  expect(await loadTurnUsages([])).toEqual([])
})
