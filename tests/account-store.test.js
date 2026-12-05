import test from 'node:test'
import assert from 'node:assert/strict'
import { createAccountStore } from '../server/accountStore.js'

test('completed matches update Elo, win totals, stack points, and in-game credits atomically', () => {
  const store = createAccountStore(':memory:')

  try {
    store.createUser({ id: 'alice', email: 'alice@example.com', username: 'Alice' })
    store.createUser({ id: 'bob', email: 'bob@example.com', username: 'Bob' })

    assert.equal(store.recordMatch({
      id: 'match-1',
      roomId: 'ROOM-1',
      winnerUserId: 'alice',
      endedAt: '2026-01-01T00:00:00.000Z',
      players: [
        { userId: 'alice', points: 40 },
        { userId: 'bob', points: 20 },
      ],
    }), true)

    const winner = store.getProfile('alice')
    const runnerUp = store.getProfile('bob')
    assert.equal(winner.wins, 1)
    assert.equal(winner.gamesPlayed, 1)
    assert.equal(winner.totalPoints, 40)
    assert.equal(winner.balance, 100)
    assert.equal(winner.rating, 1016)
    assert.equal(winner.rank, 1)
    assert.equal(runnerUp.wins, 0)
    assert.equal(runnerUp.gamesPlayed, 1)
    assert.equal(runnerUp.totalPoints, 20)
    assert.equal(runnerUp.balance, 0)
    assert.equal(runnerUp.rating, 984)
    assert.equal(runnerUp.rank, 2)

    assert.deepEqual(store.getLeaderboard('wins').map((player) => player.username), ['Alice', 'Bob'])
    assert.deepEqual(store.getLeaderboard('points').map((player) => player.username), ['Alice', 'Bob'])
    assert.deepEqual(store.getLeaderboard('winRate').map((player) => player.username), ['Alice', 'Bob'])
  } finally {
    store.close()
  }
})
