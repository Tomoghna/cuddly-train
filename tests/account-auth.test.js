import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import WebSocket from 'ws'

function waitForOpen(socket) {
  return new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
}

function waitForRoomState(socket, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off('message', onMessage)
      reject(new Error('Timed out waiting for account room state'))
    }, 2_000)
    const onMessage = (raw) => {
      const message = JSON.parse(raw.toString())
      if (message.type === 'room_state' && predicate(message)) {
        clearTimeout(timeout)
        socket.off('message', onMessage)
        resolve(message)
      }
    }
    socket.on('message', onMessage)
  })
}

function waitForError(socket) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off('message', onMessage)
      reject(new Error('Timed out waiting for account server error'))
    }, 2_000)
    const onMessage = (raw) => {
      const message = JSON.parse(raw.toString())
      if (message.type === 'error') {
        clearTimeout(timeout)
        socket.off('message', onMessage)
        resolve(message)
      }
    }
    socket.on('message', onMessage)
  })
}

test('email accounts authenticate, persist sessions, and expose ranked public profiles', async () => {
  const port = 3222
  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      FISS_DB_PATH: ':memory:',
      FRONTEND_ORIGIN: 'http://localhost:5173',
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
    },
    stdio: 'ignore',
  })
  const sockets = []

  try {
    let ready = false
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) {
          ready = true
          break
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(ready, true, 'account server should become available')

    const registerResponse = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:5173',
      },
      body: JSON.stringify({
        username: 'Table Tester',
        email: 'TABLE@example.com',
        password: 'strong-enough-password',
      }),
    })
    assert.equal(registerResponse.status, 200)
    assert.equal(registerResponse.headers.get('access-control-allow-origin'), 'http://localhost:5173')
    const sessionCookie = registerResponse.headers.get('set-cookie')
    assert.match(sessionCookie, /Max-Age=2592000/)
    assert.match(sessionCookie, /HttpOnly/)
    const cookie = sessionCookie.split(';', 1)[0]
    const created = await registerResponse.json()
    assert.equal(created.user.username, 'Table Tester')
    assert.equal(created.user.email, 'table@example.com')
    assert.equal(created.user.balance, 0)
    assert.equal(created.user.rating, 1000)
    assert.equal(created.user.rank, 1)

    const meResponse = await fetch(`http://127.0.0.1:${port}/api/auth/me`, {
      headers: { cookie, origin: 'http://localhost:5173' },
    })
    assert.equal((await meResponse.json()).user.id, created.user.id)

    const duplicateResponse = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'Different Name',
        email: 'table@example.com',
        password: 'strong-enough-password',
      }),
    })
    assert.equal(duplicateResponse.status, 409)

    const failedLogin = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'table@example.com', password: 'not-the-password' }),
    })
    assert.equal(failedLogin.status, 401)

    const leaderboardResponse = await fetch(`http://127.0.0.1:${port}/api/leaderboard?by=winRate`)
    const leaderboard = await leaderboardResponse.json()
    assert.equal(leaderboard.leaderboard[0].username, 'Table Tester')
    assert.equal(leaderboard.leaderboard[0].winRate, 0)
    assert.equal('email' in leaderboard.leaderboard[0], false)

    const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { cookie } })
    sockets.push(socket)
    await waitForOpen(socket)
    const roomState = waitForRoomState(socket)
    socket.send(JSON.stringify({
      type: 'join',
      roomId: 'ACCOUNT-ROOM',
      playerId: 'untrusted-client-id',
      name: 'Custom Join',
    }))
    const joined = await roomState
    assert.equal(joined.players[0].id, created.user.id)
    assert.equal(joined.players[0].name, 'Custom Join')
    assert.equal('accountId' in joined.players[0], false)

    const renamedState = waitForRoomState(
      socket,
      (state) => state.players.find((player) => player.id === created.user.id)?.name === 'Table Display',
    )
    socket.send(JSON.stringify({
      type: 'set_player_name',
      payload: { name: 'Table Display' },
    }))
    const renamed = await renamedState
    assert.equal(renamed.players[0].initials, 'TD')
    const unchangedProfile = await fetch(`http://127.0.0.1:${port}/api/auth/me`, {
      headers: { cookie, origin: 'http://localhost:5173' },
    })
    assert.equal((await unchangedProfile.json()).user.username, 'Table Tester')

    socket.close()
    await new Promise((resolve) => socket.once('close', resolve))
    const guestSocket = new WebSocket(`ws://127.0.0.1:${port}`)
    sockets.push(guestSocket)
    await waitForOpen(guestSocket)
    const accountRejoinError = waitForError(guestSocket)
    guestSocket.send(JSON.stringify({
      type: 'join',
      roomId: 'ACCOUNT-ROOM',
      playerId: created.user.id,
      name: 'Account Impersonator',
    }))
    assert.equal((await accountRejoinError).code, 'ACCOUNT_LOGIN_REQUIRED')

    const googleConfig = await fetch(`http://127.0.0.1:${port}/api/auth/config`)
    assert.equal((await googleConfig.json()).googleLoginEnabled, false)
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/auth/google`)).status, 503)

    const logoutResponse = await fetch(`http://127.0.0.1:${port}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie },
    })
    assert.equal(logoutResponse.status, 200)
    const afterLogout = await fetch(`http://127.0.0.1:${port}/api/auth/me`, { headers: { cookie } })
    assert.equal((await afterLogout.json()).user, null)
  } finally {
    sockets.forEach((socket) => socket.close())
    server.kill('SIGTERM')
  }
})

test('configured Google sign-in redirects with a server-generated OAuth state', async () => {
  const port = 3223
  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      FISS_DB_PATH: ':memory:',
      FRONTEND_ORIGIN: 'http://localhost:5173',
      GOOGLE_CLIENT_ID: 'test-client-id',
      GOOGLE_CLIENT_SECRET: 'server-only-test-secret',
      GOOGLE_CALLBACK_URL: `http://localhost:${port}/api/auth/google/callback`,
    },
    stdio: 'ignore',
  })

  try {
    let ready = false
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) {
          ready = true
          break
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(ready, true, 'OAuth server should become available')

    const response = await fetch(`http://127.0.0.1:${port}/api/auth/google`, { redirect: 'manual' })
    assert.equal(response.status, 302)
    const authorizationUrl = new URL(response.headers.get('location'))
    assert.equal(authorizationUrl.origin, 'https://accounts.google.com')
    assert.equal(authorizationUrl.searchParams.get('client_id'), 'test-client-id')
    assert.equal(authorizationUrl.searchParams.get('redirect_uri'), `http://localhost:${port}/api/auth/google/callback`)
    assert.ok(authorizationUrl.searchParams.get('state'))
    assert.match(response.headers.get('set-cookie'), /HttpOnly/)
    assert.equal(response.headers.get('set-cookie').includes('server-only-test-secret'), false)
  } finally {
    server.kill('SIGTERM')
  }
})
