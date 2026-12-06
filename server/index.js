import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import express from 'express'
import { WebSocketServer } from 'ws'
import { addCardsToStack, canExtendStackOnSide, canInsertCardsAtIndex, canSeeJoker, getJokerLabel, hasPlayerPlayedStack, insertCardsAtIndex, isValidStack, markJokers, orderStackCards, ranks, reshuffleDiscardIntoDeck, suits } from '../src/gameRules.js'
import { createAccountStore } from './accountStore.js'
import { createAuthRouter, hashSessionToken, readSessionCookie } from './authApi.js'

const rooms = new Map()
const reconnectGraceMs = Math.max(1_000, Number(process.env.FISS_RECONNECT_MS || 300_000))
const port = Number(process.env.PORT || 3001)
const accountStore = createAccountStore()
const app = express()
app.disable('x-powered-by')
app.use(express.json({ limit: '16kb' }))
app.get(['/', '/health'], (_request, response) => {
  response.json({ service: 'fiss-realtime', rooms: rooms.size, status: 'ok' })
})
app.use('/api', createAuthRouter(accountStore))
app.use((error, _request, response, _next) => {
  console.error('HTTP request failed.', error)
  response.status(error.status && error.status < 500 ? error.status : 500)
    .json({ error: error.status && error.status < 500 ? 'Request payload is invalid.' : 'The server could not complete the request.' })
})
const server = createServer(app)
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 })

function newRoom(id) {
  const room = {
    id,
    clients: new Map(),
    scores: {},
    turn: 0,
    activePlayerId: null,
    phase: 'draw',
    deck: [],
    discard: [],
    stacks: [],
    players: [],
    started: false,
    winner: null,
    hasDrawnThisTurn: false,
    hasPlayedStackThisTurn: false,
    maxPlayers: 4,
    jokerMode: 'seen',
    jokerLabel: null,
    jokerReference: null,
    jokerSeenBy: new Set(),
    reshuffleVersion: 0,
    disconnectTimers: new Map(),
    chatMessages: [],
    voicePlayers: new Set(),
    music: {
      videoId: null,
      isPlaying: false,
      startedAt: null,
      positionSeconds: 0,
      updatedBy: null,
    },
    tableMusic: null,
    winnerMusic: null,
    winnerPlayerId: null,
    resultRecorded: false,
    matchId: null,
  }
  rooms.set(id, room)
  return room
}

function getRoom(id) {
  const roomId = String(id || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 24)
  return rooms.get(roomId) || newRoom(roomId || 'NOVA-4821')
}

function reject(socket, code, message) {
  socket.send(JSON.stringify({ type: 'error', code, message }))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function rejectInvalidPayload(socket) {
  reject(socket, 'INVALID_PAYLOAD', 'The action payload is invalid')
}

function validatePlayerId(playerId) {
  return typeof playerId === 'string' && /^[a-z0-9-]{1,64}$/i.test(playerId)
}

function normalizePlayerName(name) {
  if (typeof name !== 'string') return null
  const normalized = name.trim()
  return normalized.length > 0 && normalized.length <= 24 ? normalized : null
}

function getPlayerInitials(name) {
  const words = name.trim().split(/\s+/)
  return (words.length > 1 ? words.slice(0, 2).map((word) => word[0]).join('') : name.slice(0, 2)).toUpperCase()
}

function isValidYouTubeVideoId(videoId) {
  return typeof videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(videoId)
}

function playWinnerSong(room, player) {
  if (!player?.winningSong) {
    room.winnerMusic = null
    room.music = null
    return
  }
  room.winnerMusic = {
    videoId: player.winningSong.videoId,
    isPlaying: true,
    startedAt: Date.now(),
    positionSeconds: 0,
    updatedBy: player.id,
  }
  room.music = room.winnerMusic
}

function validateRoomId(roomId) {
  return typeof roomId === 'string'
    && roomId.trim().length > 0
    && roomId.trim().length <= 24
    && /^[A-Za-z0-9-]+$/.test(roomId.trim())
}

function buildDeck() {
  const deck = []
  for (const suit of suits) {
    for (const rank of ranks) {
      deck.push({
        id: `${rank}-${suit}-${randomUUID()}`,
        rank,
        suit,
        color: suit === '♥' || suit === '♦' ? 'red' : 'black',
        isJoker: false,
      })
    }
  }
  for (let index = deck.length - 1; index > 0; index -= 1) {
    const randomIndex = Math.floor(Math.random() * (index + 1))
    ;[deck[index], deck[randomIndex]] = [deck[randomIndex], deck[index]]
  }
  return markJokers(deck)
}

function startRoom(room) {
  if (room.started && !room.winner) return
  room.matchId = randomUUID()
  room.resultRecorded = false
  room.winnerPlayerId = null
  room.winnerMusic = null
  room.music = room.tableMusic
  room.deck = buildDeck()
  room.discard = []
  room.stacks = []
  room.scores = {}
  room.turn = 0
  room.activePlayerId = room.players[0]?.id ?? null
  room.phase = 'draw'
  room.hasDrawnThisTurn = false
  room.hasPlayedStackThisTurn = false
  room.winner = null
  room.jokerSeenBy = new Set()
  room.reshuffleVersion = 0

  for (const player of room.players) {
    player.hand = []
  }
  for (let cardIndex = 0; cardIndex < 8; cardIndex += 1) {
    for (const player of room.players) {
      const card = room.deck.pop()
      if (card) player.hand.push(card)
    }
  }

  room.jokerReference = room.deck[0] ?? null
  room.jokerLabel = getJokerLabel(room.jokerReference)
  room.started = true
}

function recordRoomResult(room) {
  if (!room.winner || !room.winnerPlayerId || room.resultRecorded) return
  accountStore.recordMatch({
    id: room.matchId,
    roomId: room.id,
    winnerUserId: room.players.find((player) => player.id === room.winnerPlayerId)?.accountId ?? null,
    endedAt: new Date().toISOString(),
    players: room.players
      .filter((player) => player.accountId)
      .map((player) => ({
        userId: player.accountId,
        points: room.scores[player.id] ?? 0,
      })),
  })
  room.resultRecorded = true
}

function roomSnapshot(room, recipientId) {
  const jokerVisible = canSeeJoker(room.jokerMode, recipientId, [...room.jokerSeenBy])
  const snapshotCard = (card) => {
    if (jokerVisible) return card
    const hiddenCard = { ...card }
    delete hiddenCard.isJoker
    return hiddenCard
  }
  return {
    type: 'room_state',
    roomId: room.id,
    playerCount: room.clients.size,
    maxPlayers: room.maxPlayers,
    turn: room.turn,
    phase: room.phase,
    hasDrawnThisTurn: room.hasDrawnThisTurn,
    hasPlayedStackThisTurn: room.hasPlayedStackThisTurn,
    activePlayerId: room.activePlayerId,
    scores: room.scores,
    winner: room.winner,
    jokerMode: room.jokerMode,
    jokerLabel: jokerVisible ? room.jokerLabel : null,
    jokerReference: jokerVisible ? room.jokerReference : null,
    jokerVisible,
    chatMessages: room.chatMessages,
    tableMusic: room.tableMusic,
    winnerMusic: room.winnerMusic,
    music: room.winner ? room.winnerMusic : room.tableMusic,
    started: room.started,
    deckCount: room.deck.length,
    discard: room.discard.map(snapshotCard),
    reshuffleVersion: room.reshuffleVersion,
    stacks: room.stacks.map((stack) => ({
      ...stack,
      cards: stack.cards.map(snapshotCard),
    })),
    players: room.players.map((player) => {
      const publicPlayer = { ...player }
      delete publicPlayer.accountId
      return {
        ...publicPlayer,
        connected: room.clients.has(player.id),
        handCount: player.hand?.length ?? 0,
        hand: player.id === recipientId ? (player.hand ?? []).map(snapshotCard) : [],
        voiceEnabled: room.voicePlayers.has(player.id),
        winningSong: player.winningSong ?? null,
      }
    }),
  }
}

function publishRoom(room) {
  room.clients.forEach((client, clientId) => {
    if (client.readyState === 1) client.send(JSON.stringify(roomSnapshot(room, clientId)))
  })
}

function getActivePlayer(room) {
  return room.players.find((player) => player.id === room.activePlayerId)
}

function getNextPlayerId(room) {
  const currentIndex = room.players.findIndex((player) => player.id === room.activePlayerId)
  const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % room.players.length : 0
  return room.players[nextIndex]?.id ?? null
}

function finishTurn(room) {
  room.activePlayerId = getNextPlayerId(room)
  room.turn = room.players.findIndex((player) => player.id === room.activePlayerId)
  room.phase = 'draw'
  room.hasDrawnThisTurn = false
  room.hasPlayedStackThisTurn = false
}

wss.on('connection', (socket, request) => {
  socket.isAlive = true
  let messageCount = 0
  const rateWindow = setInterval(() => { messageCount = 0 }, 1000)
  socket.on('pong', () => { socket.isAlive = true })
  let room
  let playerId
  const sessionToken = readSessionCookie(request.headers.cookie)
  socket.accountUser = sessionToken
    ? accountStore.getUserForSession(hashSessionToken(sessionToken))
    : null
  socket.send(JSON.stringify({ type: 'connected', serverTime: new Date().toISOString() }))
  socket.on('message', (raw) => {
    messageCount += 1
    if (messageCount > 30) { reject(socket, 'RATE_LIMITED', 'Too many messages; slow down'); return }
    if (raw.length > 64 * 1024) { reject(socket, 'INVALID_MESSAGE', 'Message payload is too large'); return }
    let message
    try { message = JSON.parse(raw.toString()) } catch { reject(socket, 'INVALID_MESSAGE', 'Invalid message format'); return }
    if (!isPlainObject(message) || typeof message.type !== 'string') {
      reject(socket, 'INVALID_MESSAGE', 'Invalid message format')
      return
    }
    if (message.type === 'join') {
      if (room) { reject(socket, 'ALREADY_JOINED', 'This connection has already joined a room'); return }
      if (!validateRoomId(message.roomId)) {
        reject(socket, 'INVALID_ROOM_ID', 'Room ID must contain 1-24 letters, numbers, or hyphens')
        return
      }
      if (message.playerId !== undefined && !validatePlayerId(message.playerId)) {
        reject(socket, 'INVALID_PLAYER_ID', 'Player ID must contain only letters, numbers, and hyphens')
        return
      }
      const requestedName = message.name === undefined
        ? socket.accountUser?.username ?? null
        : normalizePlayerName(message.name)
      if (message.name !== undefined && !requestedName) {
        reject(socket, 'INVALID_PLAYER_NAME', 'Player name must be between 1 and 24 characters')
        return
      }
      room = getRoom(message.roomId)
      playerId = socket.accountUser?.id || message.playerId || randomUUID()
      if (!validatePlayerId(playerId)) {
        reject(socket, 'INVALID_PLAYER_ID', 'Player ID must contain only letters, numbers, and hyphens')
        return
      }
      const existingPlayer = playerId
        ? room.players.find((candidate) => candidate.id === playerId)
        : null
      if (existingPlayer?.accountId && existingPlayer.accountId !== socket.accountUser?.id) {
        reject(socket, 'ACCOUNT_LOGIN_REQUIRED', 'Sign in to rejoin this account player')
        return
      }
      if (existingPlayer && room.clients.has(existingPlayer.id)) {
        reject(socket, 'PLAYER_ALREADY_CONNECTED', 'That player is already connected')
        return
      }
      if (!existingPlayer && room.players.length >= room.maxPlayers) {
        socket.send(JSON.stringify({ type: 'error', code: 'ROOM_FULL', message: 'This table already has four players' }))
        socket.close()
        return
      }
      if (room.disconnectTimers.has(playerId)) {
        clearTimeout(room.disconnectTimers.get(playerId))
        room.disconnectTimers.delete(playerId)
      }
      room.clients.set(playerId, socket)
      if (!existingPlayer) {
        const index = room.players.length
        const name = requestedName || (index === 0 ? 'You' : `Player ${index + 1}`)
        room.players.push({
          id: playerId,
          name,
          initials: getPlayerInitials(name),
          color: ['mint', 'violet', 'amber', 'rose'][index % 4],
          hand: [],
          accountId: socket.accountUser?.id ?? null,
        })
      } else if (requestedName) {
        existingPlayer.name = requestedName
        existingPlayer.initials = getPlayerInitials(requestedName)
      }
      if (!room.activePlayerId) room.activePlayerId = playerId
      publishRoom(room)
      return
    }
    if (!room) { reject(socket, 'JOIN_REQUIRED', 'Join a room first'); return }
    if (message.type === 'chat_send') {
      if (!isPlainObject(message.payload) || typeof message.payload.text !== 'string') {
        rejectInvalidPayload(socket)
        return
      }
      const text = message.payload.text.trim()
      if (!text || text.length > 500) {
        reject(socket, 'INVALID_CHAT_MESSAGE', 'Chat messages must be between 1 and 500 characters')
        return
      }
      const player = room.players.find((candidate) => candidate.id === playerId)
      if (!player) { reject(socket, 'PLAYER_NOT_FOUND', 'You are not part of this table'); return }
      const chatMessage = {
        id: randomUUID(),
        playerId,
        name: player.name,
        text,
        createdAt: new Date().toISOString(),
      }
      room.chatMessages.push(chatMessage)
      if (room.chatMessages.length > 50) room.chatMessages.shift()
      room.clients.forEach((client) => {
        if (client.readyState === 1) client.send(JSON.stringify({ type: 'chat_message', message: chatMessage }))
      })
      return
    }
    if (message.type === 'set_winning_song') {
      if (!isPlainObject(message.payload)) { rejectInvalidPayload(socket); return }
      const { videoId } = message.payload
      if (videoId !== null && !isValidYouTubeVideoId(videoId)) {
        reject(socket, 'INVALID_MUSIC_TRACK', 'Paste a valid YouTube video link or clear your winning song')
        return
      }
      const player = room.players.find((candidate) => candidate.id === playerId)
      if (!player) { reject(socket, 'PLAYER_NOT_FOUND', 'You are not part of this table'); return }
      player.winningSong = videoId ? { videoId } : null
      publishRoom(room)
      return
    }
    if (message.type === 'start_music') {
      if (!isPlainObject(message.payload) || !isValidYouTubeVideoId(message.payload.videoId)) {
        reject(socket, 'INVALID_MUSIC_TRACK', 'Paste a valid YouTube video link to play for the table')
        return
      }
      room.tableMusic = {
        videoId: message.payload.videoId,
        isPlaying: true,
        startedAt: Date.now(),
        positionSeconds: 0,
        updatedBy: playerId,
      }
      room.music = room.winner ? room.winnerMusic : room.tableMusic
      publishRoom(room)
      return
    }
    if (message.type === 'control_music') {
      if (
        !isPlainObject(message.payload)
        || !['play', 'pause'].includes(message.payload.action)
        || (message.payload.positionSeconds !== undefined
          && (!Number.isFinite(message.payload.positionSeconds)
            || message.payload.positionSeconds < 0
            || message.payload.positionSeconds > 86_400))
      ) {
        rejectInvalidPayload(socket)
        return
      }
      if (!room.tableMusic?.videoId) {
        reject(socket, 'NO_MUSIC_TRACK', 'Add a YouTube song before controlling room music')
        return
      }
      const positionSeconds = Math.floor(message.payload.positionSeconds ?? room.tableMusic.positionSeconds)
      room.tableMusic = {
        ...room.tableMusic,
        isPlaying: message.payload.action === 'play',
        startedAt: message.payload.action === 'play' ? Date.now() : null,
        positionSeconds,
        updatedBy: playerId,
      }
      room.music = room.winner ? room.winnerMusic : room.tableMusic
      publishRoom(room)
      return
    }
    if (message.type === 'voice_status') {
      if (!isPlainObject(message.payload) || typeof message.payload.enabled !== 'boolean') {
        rejectInvalidPayload(socket)
        return
      }
      if (message.payload.enabled) room.voicePlayers.add(playerId)
      else room.voicePlayers.delete(playerId)
      publishRoom(room)
      return
    }
    if (message.type === 'rtc_signal') {
      const payload = message.payload
      const signal = payload?.signal
      const target = room.clients.get(payload?.targetId)
      if (
        !isPlainObject(payload)
        || typeof payload.targetId !== 'string'
        || payload.targetId === playerId
        || !target
        || !room.voicePlayers.has(playerId)
        || !room.voicePlayers.has(payload.targetId)
        || !isPlainObject(signal)
      ) {
        reject(socket, 'INVALID_SIGNAL', 'The voice connection target is invalid')
        return
      }
      const validDescription = ['offer', 'answer'].includes(signal.type)
        && typeof signal.sdp === 'string'
        && signal.sdp.length <= 16_000
      const validCandidate = signal.type === 'ice'
        && isPlainObject(signal.candidate)
        && typeof signal.candidate.candidate === 'string'
        && signal.candidate.candidate.length <= 2_048
        && (signal.candidate.sdpMid === null || (typeof signal.candidate.sdpMid === 'string' && signal.candidate.sdpMid.length <= 256))
        && (signal.candidate.sdpMLineIndex === null || Number.isInteger(signal.candidate.sdpMLineIndex))
        && (signal.candidate.usernameFragment === undefined || signal.candidate.usernameFragment === null || (typeof signal.candidate.usernameFragment === 'string' && signal.candidate.usernameFragment.length <= 256))
      if (!validDescription && !validCandidate) {
        reject(socket, 'INVALID_SIGNAL', 'The voice connection signal is invalid')
        return
      }
      if (target.readyState === 1) {
        target.send(JSON.stringify({ type: 'rtc_signal', from: playerId, signal }))
      }
      return
    }
    if (message.type === 'set_player_name') {
      if (!isPlainObject(message.payload)) { rejectInvalidPayload(socket); return }
      const name = normalizePlayerName(message.payload.name)
      if (!name) {
        reject(socket, 'INVALID_PLAYER_NAME', 'Player name must be between 1 and 24 characters')
        return
      }
      const player = room.players.find((candidate) => candidate.id === playerId)
      if (!player) { reject(socket, 'PLAYER_NOT_FOUND', 'Player is not part of this table'); return }
      player.name = name
      player.initials = getPlayerInitials(name)
      publishRoom(room)
      return
    }
    if (message.type === 'configure_room') {
      if (room.started) { reject(socket, 'GAME_ALREADY_STARTED', 'The game has already started'); return }
      if (playerId !== room.players[0]?.id) { reject(socket, 'NOT_ROOM_HOST', 'Only the host can configure the table before start'); return }
      if (!isPlainObject(message.payload)) { rejectInvalidPayload(socket); return }
      const maxPlayers = message.payload.playerCount
      const jokerMode = message.payload.jokerMode
      if (maxPlayers !== undefined && (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 4)) {
        reject(socket, 'INVALID_PLAYER_COUNT', 'Player count must be between 2 and 4')
        return
      }
      if (jokerMode !== undefined && jokerMode !== 'blind' && jokerMode !== 'seen') {
        reject(socket, 'INVALID_JOKER_MODE', 'Joker mode must be seen or blind')
        return
      }
      if (Number.isInteger(maxPlayers) && room.clients.size > maxPlayers) {
        reject(socket, 'ROOM_TOO_SMALL', 'The selected player count is below the current player count')
        return
      }
      if (Number.isInteger(maxPlayers)) room.maxPlayers = maxPlayers
      if (jokerMode !== undefined) room.jokerMode = jokerMode
      publishRoom(room)
      return
    }
    if (message.type === 'start_game') {
      if (message.payload !== undefined && !isPlainObject(message.payload)) { rejectInvalidPayload(socket); return }
      if (room.started && !room.winner) { publishRoom(room); return }
      if (playerId !== room.players[0]?.id) { reject(socket, 'NOT_ROOM_HOST', 'Only the host can start the game'); return }
      if (room.clients.size < 2) { reject(socket, 'NOT_ENOUGH_PLAYERS', 'A multiplayer table needs at least two players'); return }
      if (room.clients.size > room.maxPlayers) { reject(socket, 'ROOM_FULL', 'This table exceeds its configured player limit'); return }
      startRoom(room)
      publishRoom(room)
      return
    }
    if (message.type === 'reorder_hand') {
      if (!isPlainObject(message.payload) || !Array.isArray(message.payload.cardIds)) { rejectInvalidPayload(socket); return }
      if (!room.started) { reject(socket, 'GAME_NOT_STARTED', 'Start the game before rearranging your hand'); return }
      if (room.winner) { reject(socket, 'ROUND_COMPLETE', 'The round is complete'); return }
      const player = room.players.find((candidate) => candidate.id === playerId)
      const cardIds = message.payload.cardIds
      if (
        !player
        || cardIds.length !== player.hand.length
        || cardIds.length > 52
        || cardIds.some((cardId) => typeof cardId !== 'string' || cardId.length > 128)
        || new Set(cardIds).size !== cardIds.length
        || cardIds.some((cardId) => !player.hand.some((card) => card.id === cardId))
      ) {
        reject(socket, 'INVALID_HAND_ORDER', 'Choose every card in your hand exactly once')
        return
      }
      const cardsById = new Map(player.hand.map((card) => [card.id, card]))
      player.hand = cardIds.map((cardId) => cardsById.get(cardId))
      publishRoom(room)
      return
    }
    if (message.type === 'draw' || message.type === 'discard' || message.type === 'play_stack' || message.type === 'end_turn') {
      if (!isPlainObject(message.payload)) { rejectInvalidPayload(socket); return }
      if (!room.started) { reject(socket, 'GAME_NOT_STARTED', 'Start the game before making moves'); return }
      if (room.winner) { reject(socket, 'ROUND_COMPLETE', 'The round is complete'); return }
      if (room.activePlayerId !== playerId) {
        reject(socket, 'NOT_YOUR_TURN', 'Wait for the active player to finish')
        return
      }
      if (room.phase === 'draw' && !['draw', 'play_stack', 'end_turn'].includes(message.type)) {
        reject(socket, 'DRAW_REQUIRED', 'Draw a card or play a stack to complete your turn')
        return
      }
      if (room.phase === 'play' && message.type === 'draw') {
        reject(socket, 'ALREADY_DREW', 'You already drew a card this turn')
        return
      }
      if (message.type === 'play_stack' && room.hasDrawnThisTurn) {
        reject(socket, 'STACK_AFTER_DRAW', 'You must play a stack before drawing')
        return
      }
      if (message.type === 'draw' && room.hasPlayedStackThisTurn) {
        reject(socket, 'ALREADY_PLAYED_STACK', 'End your turn after playing a stack')
        return
      }
      if (message.type === 'end_turn') {
        if (room.phase !== 'draw' || !room.hasPlayedStackThisTurn) {
          reject(socket, 'INVALID_TURN_ACTION', 'Play a stack before ending your turn')
          return
        }
        finishTurn(room)
        publishRoom(room)
        return
      }
      if (message.type === 'discard' && !room.hasDrawnThisTurn) {
        reject(socket, 'DRAW_REQUIRED', 'Draw a card before discarding')
        return
      }
      if (message.type === 'play_stack') {
        const cardIds = message.payload?.cardIds
        if (!Array.isArray(cardIds) || cardIds.length === 0 || new Set(cardIds).size !== cardIds.length) {
          reject(socket, 'INVALID_STACK', 'Choose one or more unique cards')
          return
        }
        if (cardIds.some((cardId) => typeof cardId !== 'string' || cardId.length > 128)) {
          reject(socket, 'INVALID_STACK', 'Card IDs are invalid')
          return
        }
        const active = getActivePlayer(room)
        if (!active) { reject(socket, 'INVALID_PLAYER', 'There is no active player'); return }
        const stackCards = cardIds.map((cardId) => active.hand.find((card) => card.id === cardId)).filter(Boolean)
        if (stackCards.length !== cardIds.length) {
          reject(socket, 'INVALID_STACK', 'Those cards are not in your hand.')
          return
        }
        const ownedStackCount = room.stacks.filter((stack) => stack.ownerId === playerId).length
        let existingStack = null
        if (message.payload.stackIndex !== undefined) {
          if (!Number.isInteger(message.payload.stackIndex) || message.payload.stackIndex < 0 || message.payload.stackIndex >= room.stacks.length) {
            reject(socket, 'INVALID_STACK', 'Choose a valid stack to extend.')
            return
          }
          if (!hasPlayerPlayedStack(room.stacks, playerId)) {
            reject(socket, 'STACK_REQUIRED', 'Play your own stack before adding cards to another player\'s stack.')
            return
          }
          existingStack = room.stacks[message.payload.stackIndex]
          if (message.payload.insertIndex !== undefined) {
            if (
              message.payload.side !== undefined
              || !Number.isInteger(message.payload.insertIndex)
              || !canInsertCardsAtIndex(existingStack.cards, stackCards, message.payload.insertIndex)
            ) {
              reject(socket, 'INVALID_STACK', 'Those cards cannot be inserted at that position in the selected stack.')
              return
            }
          } else if (!['left', 'right'].includes(message.payload.side)
            || !canExtendStackOnSide(existingStack.cards, stackCards, message.payload.side)) {
            reject(socket, 'INVALID_STACK', 'Those cards cannot extend the selected stack.')
            return
          }
        } else {
          if (message.payload.side !== undefined || message.payload.insertIndex !== undefined) {
            reject(socket, 'INVALID_STACK', 'Choose a stack before selecting an insertion position.')
            return
          }
          if (stackCards.length < 3 || !isValidStack(stackCards)) {
            reject(socket, 'INVALID_STACK', 'A new stack needs at least 3 cards and must follow the FISS rules.')
            return
          }
          if (ownedStackCount >= 2) {
            reject(socket, 'MAX_STACKS', 'You can only open up to 2 stacks.')
            return
          }
        }
        if (existingStack) {
          existingStack.cards = Number.isInteger(message.payload.insertIndex)
            ? insertCardsAtIndex(existingStack.cards, stackCards, message.payload.insertIndex)
            : addCardsToStack(existingStack.cards, stackCards, message.payload.side)
        } else {
          room.stacks.push({ ownerId: playerId, cards: orderStackCards(stackCards) })
        }
        if (room.jokerMode === 'blind') room.jokerSeenBy.add(playerId)
        active.hand = active.hand.filter((card) => !cardIds.includes(card.id))
        room.scores[playerId] = (room.scores[playerId] || 0) + cardIds.length * 10
        if (active.hand.length === 0) {
          room.winner = active.name
          room.winnerPlayerId = active.id
          playWinnerSong(room, active)
        }
        if (room.winner) {
          room.phase = 'draw'
          room.hasDrawnThisTurn = false
          room.hasPlayedStackThisTurn = false
        } else {
          room.hasPlayedStackThisTurn = true
        }
        recordRoomResult(room)
        publishRoom(room)
        return
      }
      if (message.type === 'discard') {
        if (typeof message.payload.cardId !== 'string' || message.payload.cardId.length > 128) {
          reject(socket, 'INVALID_DISCARD', 'Choose one valid card to discard')
          return
        }
        const active = getActivePlayer(room)
        const discarded = active?.hand.find((card) => card.id === message.payload.cardId)
        if (!active || !discarded) {
          reject(socket, 'INVALID_DISCARD', 'That card is not in your hand')
          return
        }
        active.hand = active.hand.filter((card) => card.id !== discarded.id)
        room.discard.unshift(discarded)
        if (active.hand.length === 0) {
          room.winner = active.name
          room.winnerPlayerId = active.id
          playWinnerSong(room, active)
        }
        if (room.winner) {
          room.phase = 'draw'
          room.hasDrawnThisTurn = false
          room.hasPlayedStackThisTurn = false
        } else {
          finishTurn(room)
        }
        recordRoomResult(room)
        publishRoom(room)
        return
      }
      if (message.type === 'draw') {
        if (typeof message.payload.source !== 'string' || !['deck', 'discard'].includes(message.payload.source)) {
          reject(socket, 'INVALID_DRAW', 'Draw source must be deck or discard')
          return
        }
        const source = message.payload.source
        let picked
        if (source === 'discard') {
          picked = room.discard.shift()
          if (!picked) { reject(socket, 'EMPTY_DISCARD', 'The discard pile is empty'); return }
        } else {
          if (room.deck.length === 0 && room.discard.length > 0) {
            const recycled = reshuffleDiscardIntoDeck(room.deck, room.discard)
            room.deck = recycled.deck
            room.discard = recycled.discard
            room.reshuffleVersion += 1
          }
          picked = room.deck.pop()
          if (!picked) { reject(socket, 'EMPTY_DECK', 'The deck is empty'); return }
        }
        const active = getActivePlayer(room)
        if (!active) { reject(socket, 'INVALID_PLAYER', 'There is no active player'); return }
        active.hand.push(picked)
        room.phase = 'play'
        room.hasDrawnThisTurn = true
        room.hasPlayedStackThisTurn = false
        publishRoom(room)
        return
      }
      reject(socket, 'UNKNOWN_ACTION', 'Unsupported game action')
    }
    reject(socket, 'UNKNOWN_ACTION', 'Unsupported game action')
  })
  socket.on('close', () => {
    clearInterval(rateWindow)
    if (!room || !playerId || room.clients.get(playerId) !== socket) return
    room.clients.delete(playerId)
    room.voicePlayers.delete(playerId)
    publishRoom(room)

    if (room.disconnectTimers.has(playerId)) {
      clearTimeout(room.disconnectTimers.get(playerId))
    }
    const timer = setTimeout(() => {
      room.disconnectTimers.delete(playerId)
      room.players = room.players.filter((player) => player.id !== playerId)
      room.voicePlayers.delete(playerId)
      room.scores = Object.fromEntries(
        Object.entries(room.scores).filter(([id]) => id !== playerId),
      )
      room.stacks = room.stacks.filter((stack) => stack.ownerId !== playerId)

      if (room.activePlayerId === playerId) {
        room.activePlayerId = room.players[0]?.id ?? null
        room.turn = room.players.length > 0 ? 0 : 0
        room.phase = 'draw'
        room.hasDrawnThisTurn = false
      }

      if (room.clients.size === 0 && room.players.length === 0) {
        rooms.delete(room.id)
      } else {
        publishRoom(room)
      }
    }, reconnectGraceMs)
    room.disconnectTimers.set(playerId, timer)
  })
})

server.listen(port, () => console.log(`FISS realtime server listening on http://localhost:${port}`))

const heartbeat = setInterval(() => {
  wss.clients.forEach((socket) => {
    if (!socket.isAlive) { socket.terminate(); return }
    socket.isAlive = false
    socket.ping()
  })
}, 30_000)

function shutdown() {
  clearInterval(heartbeat)
  wss.close(() => server.close(() => process.exit(0)))
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
