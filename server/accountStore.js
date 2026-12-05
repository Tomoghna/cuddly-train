import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const WIN_CREDIT_REWARD = 100

const userColumns = `
  users.id,
  users.username,
  users.email,
  users.balance,
  users.rating,
  users.games_played AS gamesPlayed,
  users.wins,
  users.total_points AS totalPoints,
  users.created_at AS createdAt
`

function mapUser(row) {
  if (!row) return null
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    balance: row.balance,
    rating: row.rating,
    gamesPlayed: row.gamesPlayed,
    wins: row.wins,
    totalPoints: row.totalPoints,
    createdAt: row.createdAt,
    winRate: row.gamesPlayed ? row.wins / row.gamesPlayed : 0,
    rank: row.rank ?? null,
  }
}

export function createAccountStore(path = process.env.FISS_DB_PATH || fileURLToPath(new URL('../data/fiss.sqlite', import.meta.url))) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })

  const database = new DatabaseSync(path)
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT,
      google_sub TEXT UNIQUE,
      balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
      rating INTEGER NOT NULL DEFAULT 1000 CHECK (rating >= 0),
      games_played INTEGER NOT NULL DEFAULT 0 CHECK (games_played >= 0),
      wins INTEGER NOT NULL DEFAULT 0 CHECK (wins >= 0),
      total_points INTEGER NOT NULL DEFAULT 0 CHECK (total_points >= 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      winner_user_id TEXT REFERENCES users(id),
      ended_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS match_players (
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id),
      points INTEGER NOT NULL,
      won INTEGER NOT NULL CHECK (won IN (0, 1)),
      PRIMARY KEY (match_id, user_id)
    );
  `)

  const getByIdStatement = database.prepare(`SELECT ${userColumns} FROM users WHERE id = ?`)
  const getByEmailStatement = database.prepare(`SELECT * FROM users WHERE email = ? COLLATE NOCASE`)
  const getByGoogleSubStatement = database.prepare(`SELECT * FROM users WHERE google_sub = ?`)
  const isUsernameAvailableStatement = database.prepare('SELECT 1 FROM users WHERE username = ? COLLATE NOCASE')
  const getSessionStatement = database.prepare(`
    SELECT ${userColumns}
    FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `)
  const createSessionStatement = database.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `)
  const revokeSessionStatement = database.prepare('DELETE FROM sessions WHERE token_hash = ?')
  const cleanupSessionsStatement = database.prepare('DELETE FROM sessions WHERE expires_at <= ?')
  const createUserStatement = database.prepare(`
    INSERT INTO users (id, email, username, password_hash, google_sub, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const linkGoogleStatement = database.prepare(`
    UPDATE users SET google_sub = ?, updated_at = ?
    WHERE id = ? AND (google_sub IS NULL OR google_sub = ?)
  `)
  const getRankedUserStatement = database.prepare(`
    SELECT ${userColumns},
      1 + (
        SELECT COUNT(*) FROM users AS better
        WHERE better.rating > users.rating
          OR (better.rating = users.rating AND better.wins > users.wins)
          OR (better.rating = users.rating AND better.wins = users.wins AND better.total_points > users.total_points)
          OR (better.rating = users.rating AND better.wins = users.wins AND better.total_points = users.total_points
              AND better.username COLLATE NOCASE < users.username COLLATE NOCASE)
          OR (better.rating = users.rating AND better.wins = users.wins AND better.total_points = users.total_points
              AND better.username COLLATE NOCASE = users.username COLLATE NOCASE AND better.id < users.id)
      ) AS rank
    FROM users WHERE users.id = ?
  `)
  const getMatchPlayerStatement = database.prepare(`
    SELECT id, rating FROM users WHERE id = ?
  `)
  const insertMatchStatement = database.prepare(`
    INSERT INTO matches (id, room_id, winner_user_id, ended_at) VALUES (?, ?, ?, ?)
  `)
  const getMatchStatement = database.prepare('SELECT 1 FROM matches WHERE id = ?')
  const insertMatchPlayerStatement = database.prepare(`
    INSERT INTO match_players (match_id, user_id, points, won) VALUES (?, ?, ?, ?)
  `)
  const updateMatchPlayerStatement = database.prepare(`
    UPDATE users
    SET rating = ?, games_played = games_played + 1, wins = wins + ?,
        total_points = total_points + ?, balance = balance + ?, updated_at = ?
    WHERE id = ?
  `)

  const recordMatchTransaction = ({ id, roomId, winnerUserId, players, endedAt }) => {
    database.exec('BEGIN IMMEDIATE')
    try {
      if (getMatchStatement.get(id)) {
        database.exec('COMMIT')
        return false
      }
      const participants = [...new Map(players.map((player) => [player.userId, player])).values()]
        .filter((player) => getMatchPlayerStatement.get(player.userId))
      if (!participants.length) {
        database.exec('COMMIT')
        return false
      }

      insertMatchStatement.run(id, roomId, participants.some((player) => player.userId === winnerUserId) ? winnerUserId : null, endedAt)
      const ratings = new Map(participants.map((player) => {
        const user = getMatchPlayerStatement.get(player.userId)
        return [player.userId, user.rating]
      }))

      for (const player of participants) {
        const rating = ratings.get(player.userId)
        let ratingChange = 0
        for (const opponent of participants) {
          if (opponent.userId === player.userId) continue
          const opponentRating = ratings.get(opponent.userId)
          const expected = 1 / (1 + (10 ** ((opponentRating - rating) / 400)))
          const actual = player.userId === winnerUserId
            ? 1
            : winnerUserId === opponent.userId
              ? 0
              : 0.5
          ratingChange += actual - expected
        }
        const matchPoints = Math.max(0, Math.trunc(player.points || 0))
        const won = Number(player.userId === winnerUserId)
        updateMatchPlayerStatement.run(
          Math.max(0, Math.round(rating + (ratingChange * 32 / Math.max(1, participants.length - 1)))),
          won,
          matchPoints,
          won ? WIN_CREDIT_REWARD : 0,
          endedAt,
          player.userId,
        )
        insertMatchPlayerStatement.run(id, player.userId, matchPoints, won)
      }
      database.exec('COMMIT')
      return true
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
  }

  return {
    createUser({ id, email, username, passwordHash = null, googleSub = null }) {
      const createdAt = new Date().toISOString()
      createUserStatement.run(id, email, username, passwordHash, googleSub, createdAt, createdAt)
      return this.getProfile(id)
    },
    getUserById(id) {
      return mapUser(getByIdStatement.get(id))
    },
    getProfile(id) {
      return mapUser(getRankedUserStatement.get(id))
    },
    getUserByEmail(email) {
      return getByEmailStatement.get(email) ?? null
    },
    getUserByGoogleSub(sub) {
      return getByGoogleSubStatement.get(sub) ?? null
    },
    isUsernameAvailable(username) {
      return !isUsernameAvailableStatement.get(username)
    },
    linkGoogleAccount(userId, googleSub) {
      linkGoogleStatement.run(googleSub, new Date().toISOString(), userId, googleSub)
      return this.getUserById(userId)
    },
    createSession(tokenHash, userId, expiresAt) {
      cleanupSessionsStatement.run(new Date().toISOString())
      createSessionStatement.run(tokenHash, userId, expiresAt, new Date().toISOString())
    },
    getUserForSession(tokenHash) {
      return mapUser(getSessionStatement.get(tokenHash, new Date().toISOString()))
    },
    revokeSession(tokenHash) {
      revokeSessionStatement.run(tokenHash)
    },
    cleanupExpiredSessions() {
      cleanupSessionsStatement.run(new Date().toISOString())
    },
    getLeaderboard(metric = 'rating') {
      const orderings = {
        rating: 'rating DESC, wins DESC, total_points DESC, username COLLATE NOCASE ASC, id ASC',
        wins: 'wins DESC, rating DESC, games_played DESC, username COLLATE NOCASE ASC, id ASC',
        winRate: '(CASE WHEN games_played = 0 THEN 0.0 ELSE CAST(wins AS REAL) / games_played END) DESC, games_played DESC, rating DESC, username COLLATE NOCASE ASC, id ASC',
        points: 'total_points DESC, rating DESC, wins DESC, username COLLATE NOCASE ASC, id ASC',
      }
      const ordering = orderings[metric]
      if (!ordering) throw new Error('Unsupported leaderboard metric')
      return database.prepare(`
        SELECT ${userColumns},
          ROW_NUMBER() OVER (ORDER BY ${ordering}) AS rank
        FROM users
        ORDER BY ${ordering}
        LIMIT 100
      `).all().map((row) => {
        const publicPlayer = mapUser(row)
        delete publicPlayer.id
        delete publicPlayer.email
        return publicPlayer
      })
    },
    recordMatch(result) {
      return recordMatchTransaction(result)
    },
    close() {
      database.close()
    },
  }
}
