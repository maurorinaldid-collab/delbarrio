const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = Number(process.env.PORT || 3001);
const MAX_PLAYERS = 4;
const MAX_TEAM_PLAYERS = 2;
const RECONNECT_GRACE_MS = Number(process.env.DOMINO_RECONNECT_GRACE_MS || 60 * 1000);
const EMPTY_ROOM_CLOSE_MS = Number(process.env.DOMINO_EMPTY_ROOM_CLOSE_MS || 15 * 1000);
const BOT_NAMES = ['Alfred', 'Rupert', 'Geoffrey', 'Largo'];
const TURN_IDLE_MS = Number(process.env.DOMINO_TURN_IDLE_MS || 60 * 1000);
const ADMIN_RESET_PASSWORD = String(process.env.DOMINO_ADMIN_PASSWORD || '22468');

let players = [];
let phase = 'waiting';
let currentTurn = null;
let board = [];
let nextTileId = 1;
let playHistory = [];
let consecutivePasses = 0;
let botTurnTimer = null;
let turnIdleTimer = null;
let emptyRoomTimer = null;
let scheduledTurnId = null;
let roundTransitionTimer = null;
let roundNumber = 0;
let lastRoundStarterId = null;
let roundTransition = false;
let roundMessage = '';
let gameMode = 'regular';
let botHostId = null;
let continueVotes = new Set();
let lastGameResult = null;
const boardLayoutReports = new Map();

const httpServer = http.createServer((req, res) => {
  const requestPath = req.url.split('?')[0];
  const page = ['/', '/join', '/join.html'].includes(requestPath)
    ? 'join.html'
    : ['/game', '/index.html'].includes(requestPath) ? 'index.html' : null;

  if (page) {
    fs.readFile(path.join(__dirname, '../client', page), (err, data) => {
      if (err) {
        console.error('[Server] No se pudo leer el cliente:', err.message);
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Client not found');
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

const wss = new WebSocket.Server({ server: httpServer });

function generateDominoSet() {
  const set = [];
  for (let left = 0; left <= 6; left++) {
    for (let right = left; right <= 6; right++) {
      set.push({ left, right });
    }
  }
  return set;
}

function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function getPlayer(playerId) {
  return players.find((player) => player.id === playerId);
}

function getNextPlayerId() {
  if (!players.length) return null;
  const currentIndex = players.findIndex((player) => player.id === currentTurn);
  const startIndex = currentIndex >= 0 ? currentIndex : 0;
  return players[(startIndex + 1) % players.length].id;
}

function assignTeams() {
  players.forEach((player, index) => {
    player.team = index % 2 === 0 ? 'rojo' : 'azul';
  });
}

function getTeamScores() {
  return {
    rojo: players.filter((player) => player.team === 'rojo').reduce((total, player) => total + player.score, 0),
    azul: players.filter((player) => player.team === 'azul').reduce((total, player) => total + player.score, 0)
  };
}

function getHandPoints(player) {
  return player.hand.reduce((total, domino) => total + domino.left + domino.right, 0);
}

function getTeamName(team) {
  return team === 'rojo' ? 'Equipo 1' : 'Equipo 2';
}

function isDouble(tile) {
  return tile.left === tile.right;
}

function getTileOrientation(tile) {
  if (tile?.orientation === 'horizontal' || tile?.orientation === 'vertical') return tile.orientation;
  return isDouble(tile) ? 'vertical' : 'horizontal';
}

function getCurrentChainOrientation(side, tiles = board) {
  let previousTile = null;
  if (side === 'left' || side === 'right') {
    previousTile = side === 'left' ? tiles[0] : tiles[tiles.length - 1];
    if (!previousTile || previousTile.opening) return 'horizontal';
  } else if (side?.startsWith('branch:')) {
    const [, parentId, direction] = side.split(':');
    const parent = findBoardTile(Number(parentId), tiles);
    const path = parent?.branches?.[direction] || [];
    if (path.length) previousTile = path[path.length - 1];
    else return 'vertical';
  }
  return previousTile ? getTileOrientation(previousTile) : 'horizontal';
}

function getNextDoubleOrientation(side, tiles = board) {
  return getCurrentChainOrientation(side, tiles) === 'vertical' ? 'horizontal' : 'vertical';
}

function getOpenEnds() {
  const ends = [];
  if (!board.length) return ends;
  const leftTile = board[0];
  const rightTile = board[board.length - 1];
  if (!isDouble(leftTile) || leftTile.opening) ends.push({ side: 'left', value: leftTile.left });
  if (!isDouble(rightTile) || rightTile.opening) ends.push({ side: 'right', value: rightTile.right });

  const visit = (tiles) => tiles.forEach((tile) => {
    if (!isDouble(tile) || tile.opening) return;
    tile.branches ||= { top: [], bottom: [] };
    const topPath = tile.branches.top || [];
    const bottomPath = tile.branches.bottom || [];
    const activeDirection = topPath.length ? 'top' : bottomPath.length ? 'bottom' : null;
    const directions = activeDirection ? [activeDirection] : ['top', 'bottom'];
    for (const direction of directions) {
      const path = tile.branches[direction] || [];
      const side = `branch:${tile.id}:${direction}`;
      const last = path[path.length - 1];
      if (!last || !isDouble(last)) ends.push({ side, value: last ? last.right : tile.left });
      visit(path);
    }
  });
  visit(board);
  return ends;
}

function getPlayableEnds(domino) {
  return getOpenEnds().filter((end) => domino.left === end.value || domino.right === end.value);
}

function getBoardSignature() {
  return JSON.stringify(board);
}

function getPlacementOrientation(domino, side) {
  if (isDouble(domino)) return getNextDoubleOrientation(side);
  return getCurrentChainOrientation(side);
}

function getPlacementOrientations(domino, side) {
  if (isDouble(domino)) return [getPlacementOrientation(domino, side)];
  const current = getPlacementOrientation(domino, side);
  return side.startsWith('branch:')
    ? [current, current === 'vertical' ? 'horizontal' : 'vertical']
    : [current];
}

function isPlacementSafeForPlayer(playerId, side, orientation) {
  const report = boardLayoutReports.get(playerId);
  return Boolean(report && report.boardSignature === getBoardSignature() && report.safePlacements.has(`${side}|${orientation}`));
}

function isPlacementSafeForConnectedViewers(side, orientation) {
  const viewers = players.filter((player) => player.connected && !player.isBot);
  if (!viewers.length) return side === 'left' || side === 'right';
  return viewers.every((player) => isPlacementSafeForPlayer(player.id, side, orientation));
}

function hasClearMoveForConnectedViewers(player) {
  return player.hand.some((domino) => getPlayableEnds(domino).some((end) =>
    getPlacementOrientations(domino, end.side).some((orientation) => isPlacementSafeForConnectedViewers(end.side, orientation))));
}
function canPlayerPlay(player) {
  if (!player || !player.hand) return false;
  if (!board.length) return true;
  return player.hand.some((domino) => getPlayableEnds(domino).length > 0);
}

function broadcastState() {
  wss.clients.forEach((client) => {
    if (client.readyState !== WebSocket.OPEN) return;

    const player = getPlayer(client.playerId);
    const payload = {
      type: 'GAME_STATE',
      phase,
      currentTurn,
      gameMode,
      roundNumber,
      roundTransition,
      roundMessage,
      teamScores: getTeamScores(),
      board,
      history: playHistory,
      openEnds: getOpenEnds(),
      players: players.map((p) => ({
        id: p.id,
        name: p.name || 'Jugador',
        team: p.team,
        score: p.score,
        handCount: p.hand.length,
        canPlay: canPlayerPlay(p),
        connected: p.connected,
        isBot: p.isBot,
        replacedByBot: Boolean(p.replacedByBot),
        autoPlay: Boolean(p.autoPlay)
      })),
      myPlayerId: client.playerId,
      myHand: player ? player.hand : [],
      continueCount: continueVotes.size,
      continueNeeded: players.filter((p) => p.connected && !p.isBot).length,
      continueVoted: continueVotes.has(client.playerId)
    };

    client.send(JSON.stringify(payload));
  });
  scheduleTurnAutomation();
}

function sendError(ws, message) {
  ws.send(JSON.stringify({ type: 'ERROR', message }));
}

function broadcastSystemNotice(text, level = 'info') {
  if (!text) return;
  const payload = JSON.stringify({ type: 'SYSTEM_NOTICE', level, text });
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  });
}

function forceResetRoom(ws, password) {
  if (String(password || '').trim() !== ADMIN_RESET_PASSWORD) {
    sendError(ws, 'Contraseña incorrecta.');
    return;
  }

  players.forEach((player) => {
    if (player.disconnectTimer) clearTimeout(player.disconnectTimer);
    player.disconnectTimer = null;
  });

  resetGame();
  players = [];
  gameMode = 'regular';
  botHostId = null;

  const resetPayload = JSON.stringify({
    type: 'ROOM_RESET',
    message: 'La partida fue finalizada por el administrador. Vuelve a entrar a la sala.'
  });
  wss.clients.forEach((client) => {
    client.playerId = null;
    if (client.readyState === WebSocket.OPEN) {
      client.send(resetPayload);
    }
  });

  console.log('[Server] Sala finalizada y reiniciada por administrador');
  broadcastState();
}

function cancelEmptyRoomTimer() {
  if (emptyRoomTimer) {
    clearTimeout(emptyRoomTimer);
    emptyRoomTimer = null;
  }
}

function closeMatchIfEmpty(reason = 'Partida cerrada automáticamente: no quedan jugadores conectados.') {
  cancelEmptyRoomTimer();
  const connectedHumans = players.filter((entry) => entry.connected && !entry.isBot).length;
  if (connectedHumans > 0 || phase === 'waiting') return false;

  players.forEach((entry) => {
    if (entry.disconnectTimer) clearTimeout(entry.disconnectTimer);
    entry.disconnectTimer = null;
  });
  resetGame();
  players = [];
  gameMode = 'regular';
  botHostId = null;
  wss.clients.forEach((client) => {
    client.playerId = null;
  });
  console.log(`[Server] ${reason}`);
  broadcastState();
  return true;
}

function checkEmptyRoomClose(immediateIfNoHumans = false) {
  if (phase !== 'playing' && phase !== 'ended') {
    cancelEmptyRoomTimer();
    return;
  }
  const connectedHumans = players.filter((entry) => entry.connected && !entry.isBot).length;
  if (connectedHumans > 0) {
    cancelEmptyRoomTimer();
    return;
  }
  const remainingHumans = players.filter((entry) => !entry.isBot).length;
  if (immediateIfNoHumans && remainingHumans === 0) {
    closeMatchIfEmpty('Partida cerrada automáticamente: no quedan jugadores humanos en la partida.');
    return;
  }
  if (emptyRoomTimer) return;
  emptyRoomTimer = setTimeout(() => {
    emptyRoomTimer = null;
    closeMatchIfEmpty();
  }, EMPTY_ROOM_CLOSE_MS);
  emptyRoomTimer.unref?.();
}

function resetGame() {
  cancelEmptyRoomTimer();
  if (botTurnTimer) clearTimeout(botTurnTimer);
  if (turnIdleTimer) clearTimeout(turnIdleTimer);
  if (roundTransitionTimer) clearTimeout(roundTransitionTimer);
  botTurnTimer = null;
  turnIdleTimer = null;
  scheduledTurnId = null;
  roundTransitionTimer = null;
  players.forEach((player) => {
    player.hand = [];
    player.score = 0;
    player.autoPlay = false;
    player.replacedByBot = false;
  });
  phase = 'waiting';
  currentTurn = null;
  board = [];
  playHistory = [];
  consecutivePasses = 0;
  roundNumber = 0;
  lastRoundStarterId = null;
  roundTransition = false;
  roundMessage = '';
  continueVotes = new Set();
  lastGameResult = null;
  boardLayoutReports.clear();
}

function startRound() {
  if (players.length !== MAX_PLAYERS) return;

  const isFirstRoundOfMatch = roundNumber === 0;
  const deck = shuffle(generateDominoSet());
  players.forEach((player) => {
    player.hand = deck.splice(0, 7);
  });

  board = [];
  nextTileId = 1;
  consecutivePasses = 0;
  roundNumber += 1;
  roundTransition = false;
  roundMessage = '';
  phase = 'playing';
  if (isFirstRoundOfMatch) {
    const starter = players.find((player) => player.hand.some((domino) => domino.left === 6 && domino.right === 6));
    if (!starter) throw new Error('No se pudo repartir el 6-6 para abrir la primera ronda.');
    const doubleSixIndex = starter.hand.findIndex((domino) => domino.left === 6 && domino.right === 6);
    starter.hand.splice(doubleSixIndex, 1);
    board.push({ id: nextTileId++, left: 6, right: 6, orientation: 'vertical', opening: true, branches: { top: [], bottom: [] } });
    lastRoundStarterId = starter.id;
    currentTurn = players[(players.indexOf(starter) + 1) % players.length].id;
    playHistory.push({ type: 'play', round: roundNumber, player: starter.name, domino: '6-6', side: 'inicio', orientation: 'vertical' });
  } else {
    const previousStarterIndex = players.findIndex((player) => player.id === lastRoundStarterId);
    const starter = players[(previousStarterIndex + 1 + players.length) % players.length];
    lastRoundStarterId = starter.id;
    currentTurn = starter.id;
    playHistory.push({ type: 'opening', round: roundNumber, player: starter.name });
  }

  console.log(`[Server] Ronda ${roundNumber} iniciada con ${players.length} jugadores`);
  broadcastState();
}

function startGame() {
  if (players.length !== MAX_PLAYERS || players.some((player) => !player.connected && !player.isBot)) return;

  players.forEach((player) => {
    player.score = 0;
  });

  playHistory = [];
  roundNumber = 0;
  lastRoundStarterId = null;
  startRound();
}

function endGame(reason = 'Partida terminada', winnerTeam = null, winnerId = null) {
  phase = 'ended';
  currentTurn = null;
  roundTransition = false;
  if (roundTransitionTimer) clearTimeout(roundTransitionTimer);
  roundTransitionTimer = null;
  if (botTurnTimer) clearTimeout(botTurnTimer);
  botTurnTimer = null;
  if (turnIdleTimer) clearTimeout(turnIdleTimer);
  turnIdleTimer = null;
  scheduledTurnId = null;
  continueVotes = new Set();

  lastGameResult = {
    type: 'GAME_END',
    phase,
    reason,
    winnerId,
    winnerTeam,
    gameMode,
    teamScores: getTeamScores(),
    history: playHistory,
    players: players.map((p) => ({
      id: p.id,
      name: p.name || 'Jugador',
      team: p.team,
      score: p.score
    }))
  };
  wss.clients.forEach((client) => {
    if (client.readyState !== WebSocket.OPEN) return;
    client.send(JSON.stringify(lastGameResult));
  });

  if (gameMode === 'bots') {
    players = players.filter((player) => player.id === botHostId || !player.isBot);
    gameMode = 'regular';
    botHostId = null;
  }
  broadcastState();
}

function finishRound(winnerTeam, reason, winnerId = null) {
  if (phase !== 'playing') return;

  const losingTeam = winnerTeam === 'rojo' ? 'azul' : winnerTeam === 'azul' ? 'rojo' : null;
  let pointsAwarded = 0;
  if (losingTeam) {
    players.filter((player) => player.team === losingTeam).forEach((player) => {
      const points = getHandPoints(player);
      player.score += points;
      pointsAwarded += points;
    });
  }

  playHistory.push({ type: 'round', round: roundNumber, winnerTeam, reason, pointsAwarded });
  const teamScores = getTeamScores();
  if (losingTeam && teamScores[losingTeam] >= 100) {
    endGame(`${getTeamName(losingTeam)} superó 100 puntos`, winnerTeam, winnerId);
    return;
  }

  roundTransition = true;
  currentTurn = null;
  roundMessage = winnerTeam
    ? `${getTeamName(winnerTeam)} gana la ronda; ${getTeamName(losingTeam)} suma ${pointsAwarded} puntos`
    : 'Ronda empatada; no se suman puntos';
  broadcastState();
  roundTransitionTimer = setTimeout(() => {
    roundTransitionTimer = null;
    if (phase === 'playing' && roundTransition) startRound();
  }, 2500);
  roundTransitionTimer.unref?.();
}

function placeDomino(playerId, dominoIndex, requestedSide = null, automated = false, requestedOrientation = 'horizontal') {
  const player = getPlayer(playerId);
  if (!player || phase !== 'playing' || currentTurn !== playerId || (!player.connected && !player.isBot)) return false;

  const domino = player.hand[dominoIndex];
  if (!domino) return false;
  const useRequestedOrientation = ['horizontal', 'vertical'].includes(requestedOrientation);
  let orientation = isDouble(domino) || !useRequestedOrientation
    ? getPlacementOrientation(domino, requestedSide || 'right')
    : requestedOrientation;
  let placed = null;
  let side = requestedSide;
  let matchedValue = null;

  if (!board.length) {
    placed = { id: nextTileId++, left: domino.left, right: domino.right, orientation, opening: true, branches: { top: [], bottom: [] } };
    board.push(placed);
    side = 'inicio';
  } else {
    const ends = getPlayableEnds(domino);
    const end = side ? ends.find((entry) => entry.side === side) : ends[0];
    if (!end) return false;
    side = end.side;
    orientation = isDouble(domino) || !useRequestedOrientation
      ? getPlacementOrientation(domino, side)
      : requestedOrientation;
    const placementIsSafe = automated
      ? isPlacementSafeForConnectedViewers(side, orientation)
      : isPlacementSafeForPlayer(playerId, side, orientation);
    if (!placementIsSafe) return false;
    const matchingValue = end.value;
    matchedValue = matchingValue;
    const otherValue = domino.left === matchingValue ? domino.right : domino.left;
    const left = side === 'left' ? otherValue : matchingValue;
    const right = side === 'left' ? matchingValue : otherValue;
    placed = { id: nextTileId++, left, right, orientation, branches: { top: [], bottom: [] } };

    if (side === 'left') board.unshift(placed);
    else if (side === 'right') board.push(placed);
    else {
      const [, rawParentId, direction] = side.split(':');
      const parentId = Number(rawParentId);
      const parent = findBoardTile(parentId);
      if (!parent || !['top', 'bottom'].includes(direction)) return false;
      parent.branches ||= { top: [], bottom: [] };
      parent.branches[direction].push(placed);
    }
  }

  if (!automated) player.autoPlay = false;
  player.hand.splice(dominoIndex, 1);
  consecutivePasses = 0;
  playHistory.push({ type: 'play', round: roundNumber, player: player.name, domino: `${domino.left}-${domino.right}`, side, matched: matchedValue, orientation });
  if (automated && (player.replacedByBot || player.autoPlay)) {
    const reasonTag = player.replacedByBot ? 'desconectado' : 'inactivo';
    broadcastSystemNotice(`🤖 El bot jugó ${domino.left}-${domino.right} por ${player.name || 'Jugador'} (${reasonTag}).`, 'bot');
  }

  if (player.hand.length === 0) {
    finishRound(player.team, `${player.name || 'Un jugador'} ganó la ronda`, player.id);
    return true;
  }

  currentTurn = getNextPlayerId();
  broadcastState();
  return true;
}

function findBoardTile(id, tiles = board) {
  for (const tile of tiles) {
    if (tile.id === id) return tile;
    for (const path of Object.values(tile.branches || {})) {
      const match = findBoardTile(id, path);
      if (match) return match;
    }
  }
  return null;
}

function passTurn(playerId, automated = false) {
  const player = getPlayer(playerId);
  if (phase !== 'playing' || currentTurn !== playerId || !player) return false;
  if (canPlayerPlay(player)) {
    // Un jugador no puede pasar mientras tenga una ficha que coincida con un
    // extremo. La excepción de tablero bloqueado solo se conserva para la
    // automatización de bots, que no muestra el botón de pasar al usuario.
    if (!automated || hasClearMoveForConnectedViewers(player)) return false;
  }
  if (!automated) player.autoPlay = false;
  consecutivePasses += 1;
  playHistory.push({ type: 'pass', round: roundNumber, player: player.name });
  if (automated && (player.replacedByBot || player.autoPlay)) {
    const reasonTag = player.replacedByBot ? 'desconectado' : 'inactivo';
    broadcastSystemNotice(`🤖 El bot pasó el turno por ${player.name || 'Jugador'} (${reasonTag}).`, 'bot');
  }
  if (consecutivePasses >= players.length) {
    const handTotals = players.reduce((totals, player) => {
      totals[player.team] += getHandPoints(player);
      return totals;
    }, { rojo: 0, azul: 0 });
    const winnerTeam = handTotals.rojo === handTotals.azul
      ? null
      : handTotals.rojo < handTotals.azul ? 'rojo' : 'azul';
    finishRound(winnerTeam, 'La ronda se bloqueó');
    return true;
  }
  currentTurn = getNextPlayerId();
  broadcastState();
  return true;
}
function scheduleBotTurn() {
  if (botTurnTimer || phase !== 'playing') return;
  const player = getPlayer(currentTurn);
  if (!player || (!player.isBot && !player.autoPlay)) return;

  botTurnTimer = setTimeout(() => {
    botTurnTimer = null;
    if (phase !== 'playing' || currentTurn !== player.id || (!player.isBot && !player.autoPlay)) return;
    if (!board.length) {
      placeDomino(player.id, 0, null, true);
      return;
    }
    const safeMove = player.hand.flatMap((domino, index) => getPlayableEnds(domino).flatMap((end) =>
      getPlacementOrientations(domino, end.side).map((orientation) => ({ index, side: end.side, orientation }))
    )).find((move) => isPlacementSafeForConnectedViewers(move.side, move.orientation));
    if (!safeMove) passTurn(player.id, true);
    else placeDomino(player.id, safeMove.index, safeMove.side, true, safeMove.orientation);
  }, 2000);
  botTurnTimer.unref?.();
}
function scheduleTurnAutomation() {
  if (phase !== 'playing' || roundTransition) {
    if (botTurnTimer) clearTimeout(botTurnTimer);
    if (turnIdleTimer) clearTimeout(turnIdleTimer);
    botTurnTimer = null;
    turnIdleTimer = null;
    scheduledTurnId = null;
    return;
  }

  const player = getPlayer(currentTurn);
  if (!player) return;
  const automated = player.isBot || player.autoPlay;
  if (scheduledTurnId === player.id) {
    if (automated && botTurnTimer) return;
    if (!automated && player.connected && turnIdleTimer) return;
    if (!automated && !player.connected && !turnIdleTimer && !botTurnTimer) return;
  }

  if (botTurnTimer) clearTimeout(botTurnTimer);
  if (turnIdleTimer) clearTimeout(turnIdleTimer);
  botTurnTimer = null;
  turnIdleTimer = null;
  scheduledTurnId = player.id;

  if (automated) {
    scheduleBotTurn();
    return;
  }
  if (!player.connected) return;

  turnIdleTimer = setTimeout(() => {
    turnIdleTimer = null;
    if (phase !== 'playing' || currentTurn !== player.id || !player.connected) return;
    player.autoPlay = true;
    broadcastSystemNotice(`🤖 ${player.name || 'Jugador'} tardó en jugar. Un bot temporal jugará su turno.`, 'bot');
    broadcastState();
  }, TURN_IDLE_MS);
  turnIdleTimer.unref?.();
}

function registerPlayerActivity(playerId) {
  const player = getPlayer(playerId);
  if (!player || !player.connected || player.isBot || phase !== 'playing') return;

  const wasAutomated = Boolean(player.autoPlay);
  player.autoPlay = false;
  if (player.id === currentTurn) {
    if (botTurnTimer) clearTimeout(botTurnTimer);
    botTurnTimer = null;
    if (turnIdleTimer) clearTimeout(turnIdleTimer);
    turnIdleTimer = null;
  }

  if (wasAutomated) broadcastState();
  else if (player.id === currentTurn) scheduleTurnAutomation();
}

function startBotMatch(ws, message) {
  const playerId = String(message.playerId || ws.playerId || `player-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`).slice(0, 80);
  const requester = getPlayer(playerId);
  const canFillWithBots = phase === 'waiting' && requester && !requester.isBot && players.length >= 1 && players.length < MAX_PLAYERS;
  if (!canFillWithBots) {
    sendError(ws, 'Primero debes ocupar un puesto humano para iniciar la partida con bots.');
    return;
  }

  ws.playerId = playerId;
  botHostId = playerId;
  gameMode = 'bots';

  const humans = players.filter((entry) => !entry.isBot);
  humans.forEach((entry) => {
    if (entry.disconnectTimer) clearTimeout(entry.disconnectTimer);
    entry.disconnectTimer = null;
    entry.score = 0;
    entry.hand = [];
    entry.autoPlay = false;
    if (entry.id === playerId) {
      if (entry.socket && entry.socket !== ws && entry.socket.readyState === WebSocket.OPEN) {
        entry.socket.close(4001, 'Cambio a partida con bots');
      }
      entry.name = (message.name || entry.name || 'Jugador').trim() || 'Jugador';
      entry.connected = true;
      entry.socket = ws;
    }
  });

  const redTeam = humans.filter((entry) => entry.team === 'rojo');
  const blueTeam = humans.filter((entry) => entry.team === 'azul');
  const botNames = shuffle(BOT_NAMES);
  let botIndex = 0;
  const makeBot = (team) => ({
    id: `bot-${Date.now()}-${botIndex}`,
    name: botNames[botIndex++] || `Bot ${botIndex}`,
    team,
    score: 0,
    hand: [],
    connected: false,
    isBot: true,
    socket: null,
    disconnectTimer: null
  });

  while (redTeam.length < MAX_TEAM_PLAYERS) redTeam.push(makeBot('rojo'));
  while (blueTeam.length < MAX_TEAM_PLAYERS) blueTeam.push(makeBot('azul'));

  players = [redTeam[0], blueTeam[0], redTeam[1], blueTeam[1]];
  startGame();
}

function continueGame(ws) {
  const player = getPlayer(ws.playerId);
  if (phase !== 'ended' || !player || !player.connected || player.isBot) {
    sendError(ws, 'Solo un jugador de la partida puede continuar.');
    return;
  }

  continueVotes.add(player.id);
  const humans = players.filter((entry) => entry.connected && !entry.isBot);
  if (!humans.length || !humans.every((entry) => continueVotes.has(entry.id))) {
    broadcastState();
    return;
  }

  const endedAsBotMatch = lastGameResult?.gameMode === 'bots';
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN && humans.some((entry) => entry.id === client.playerId)) {
      client.send(JSON.stringify({ type: 'CONTINUE_ACK', gameMode: lastGameResult?.gameMode || 'regular' }));
    }
  });

  resetGame();
  if (endedAsBotMatch) {
    players = [];
    gameMode = 'regular';
    botHostId = null;
    broadcastState();
  } else if (players.length === MAX_PLAYERS && players.every((entry) => entry.connected || entry.isBot)) {
    startGame();
  } else {
    broadcastState();
  }
}

wss.on('connection', (ws) => {
  ws.playerId = null;

  ws.send(JSON.stringify({
    type: 'CONNECTION_OK',
    phase,
    gameMode,
    maxPlayers: MAX_PLAYERS,
    teamScores: getTeamScores(),
    players: players.map((p) => ({
      id: p.id,
      name: p.name || 'Jugador',
      team: p.team,
      score: p.score,
      connected: p.connected,
      isBot: p.isBot,
      autoPlay: Boolean(p.autoPlay)
    }))
  }));

  ws.on('message', (raw) => {
    let message;

    try {
      message = JSON.parse(raw.toString());
    } catch (error) {
      sendError(ws, 'Mensaje inválido');
      return;
    }

    switch (message.type) {
      case 'START_BOT_MATCH': {
        startBotMatch(ws, message);
        break;
      }

      case 'JOIN_GAME': {
        const { playerId, name } = message;
        const finalId = String(playerId || `player-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`).slice(0, 80);
        ws.playerId = finalId;

        const existing = getPlayer(finalId);
        if (gameMode === 'bots' && !existing) {
          sendError(ws, 'La partida con bots ya está en curso.');
          return;
        }
        if (!existing && players.length >= MAX_PLAYERS) {
          sendError(ws, 'La sala está completa. Espera a que termine la partida.');
          return;
        }

        if (!existing) {
          const requestedTeam = message.team === 'rojo' || message.team === 'azul' ? message.team : null;
          const teamCounts = {
            rojo: players.filter((player) => player.team === 'rojo').length,
            azul: players.filter((player) => player.team === 'azul').length
          };
          const team = requestedTeam || (teamCounts.rojo <= teamCounts.azul ? 'rojo' : 'azul');
          if (teamCounts[team] >= MAX_TEAM_PLAYERS) {
            sendError(ws, `${getTeamName(team)} ya tiene ${MAX_TEAM_PLAYERS} jugadores.`);
            return;
          }

          const player = {
            id: finalId,
            name: (name || 'Jugador').trim() || 'Jugador',
            team,
            score: 0,
            hand: [],
            connected: true,
            isBot: false,
            socket: ws,
            disconnectTimer: null
          };
          players.push(player);
        } else if (name) {
          existing.name = (name || 'Jugador').trim() || 'Jugador';
        }

        const player = getPlayer(finalId);
        const wasDisconnectedOrBot = Boolean(existing && phase === 'playing' && (!existing.connected || existing.replacedByBot || existing.autoPlay));
        if (player.disconnectTimer) clearTimeout(player.disconnectTimer);
        player.disconnectTimer = null;
        player.connected = true;
        player.isBot = false;
        player.replacedByBot = false;
        player.autoPlay = false;
        if (player.socket && player.socket !== ws && player.socket.readyState === WebSocket.OPEN) {
          player.socket.close(4001, 'Reconexion de jugador');
        }
        player.socket = ws;
        cancelEmptyRoomTimer();

        if (wasDisconnectedOrBot) {
          broadcastSystemNotice(`✅ ${player.name || 'Jugador'} volvió a conectarse y retomó su puesto.`, 'info');
        }

        if (players.length === MAX_PLAYERS && phase === 'waiting') {
          startGame();
        } else {
          broadcastState();
        }
        if (phase === 'ended' && lastGameResult) ws.send(JSON.stringify(lastGameResult));
        break;
      }

      case 'SET_PLAYER_NAME': {
        const player = getPlayer(message.playerId || ws.playerId);
        if (!player) {
          sendError(ws, 'Jugador no encontrado');
          return;
        }

        const trimmedName = (message.name || '').trim();
        if (!trimmedName) {
          sendError(ws, 'El nombre no puede estar vacío');
          return;
        }

        const duplicate = players.some((p) => p.id !== player.id && p.name === trimmedName);
        if (duplicate) {
          sendError(ws, 'Ese nombre ya está en uso');
          return;
        }

        player.name = trimmedName;
        broadcastState();
        break;
      }

      case 'BOARD_LAYOUT_REPORT': {
        const player = getPlayer(ws.playerId);
        if (!player || player.isBot || !Array.isArray(message.safePlacements)) break;
        if (message.boardSignature !== getBoardSignature()) break;
        const safePlacements = message.safePlacements
          .filter((placement) => typeof placement === 'string' && placement.length <= 180)
          .slice(0, 400);
        boardLayoutReports.set(player.id, { boardSignature: message.boardSignature, safePlacements: new Set(safePlacements) });
        break;
      }
      case 'PLAY_DOMINO': {
        const player = getPlayer(ws.playerId);
        if (!player) {
          sendError(ws, 'No se encontró tu jugador en la sala.');
          break;
        }
        if (phase !== 'playing') {
          sendError(ws, 'La ronda no está aceptando jugadas en este momento.');
          break;
        }
        if (currentTurn !== player.id) {
          const turnPlayer = getPlayer(currentTurn);
          sendError(ws, 'Aún no es tu turno' + (turnPlayer ? '; juega ' + turnPlayer.name + '.' : '.'));
          break;
        }
        const domino = player.hand[message.index];
        if (!domino) {
          sendError(ws, 'No se encontró esa ficha en tu mano; puede que el estado haya cambiado.');
          break;
        }
        // Al inicio de las rondas posteriores, el jugador designado abre
        // sobre una mesa vacía. Todavía no hay extremos con los que comparar.
        if (!board.length) {
          if (!placeDomino(ws.playerId, message.index, null, false, message.orientation)) {
            sendError(ws, 'No se pudo abrir la ronda con esa ficha; revisa el estado actual del tablero.');
          }
          break;
        }
        const availableEnds = getPlayableEnds(domino);
        const describeEnd = (end) => {
          if (end.side === 'left') return 'izquierda (' + end.value + ')';
          if (end.side === 'right') return 'derecha (' + end.value + ')';
          const [, parentId, direction] = end.side.split(':');
          return 'rama ' + (direction === 'top' ? 'superior' : 'inferior') + ' del doble #' + parentId + ' (' + end.value + ')';
        };
        const openEndList = getOpenEnds().map(describeEnd).join(', ') || 'ninguno';
        if (!availableEnds.length) {
          sendError(ws, 'La ficha ' + domino.left + '-' + domino.right + ' no coincide con los extremos abiertos: ' + openEndList + '.');
          break;
        }
        if (message.side && !availableEnds.some((end) => end.side === message.side)) {
          sendError(ws, 'Ese extremo ya no está disponible. Extremos abiertos: ' + openEndList + '.');
          break;
        }
        const selectedEnd = message.side ? availableEnds.find((end) => end.side === message.side) : availableEnds[0];
        const requestedOrientation = ['horizontal', 'vertical'].includes(message.orientation)
          ? message.orientation
          : getPlacementOrientation(domino, selectedEnd.side);
        const placementOrientation = isDouble(domino)
          ? getPlacementOrientation(domino, selectedEnd.side)
          : requestedOrientation;
        if (board.length && !isPlacementSafeForPlayer(player.id, selectedEnd.side, placementOrientation)) {
          sendError(ws, 'Esa posición se superpondría con otra ficha. Elige una opción libre.');
          break;
        }
        if (!placeDomino(ws.playerId, message.index, message.side, false, message.orientation)) {
          sendError(ws, 'No se pudo registrar la jugada; revisa el estado actual del tablero.');
        }
        break;
      }

      case 'LEAVE_LOBBY': {
        const targetId = String(ws.playerId || message.playerId || '');
        const player = getPlayer(targetId);
        if (!player || player.isBot || phase !== 'waiting') return;
        if (player.disconnectTimer) clearTimeout(player.disconnectTimer);
        player.disconnectTimer = null;
        players = players.filter((entry) => entry.id !== player.id);
        if (ws.playerId === player.id) ws.playerId = null;
        ws.send(JSON.stringify({ type: 'LEAVE_LOBBY_ACK' }));
        broadcastState();
        break;
      }

      case 'LEAVE_GAME': {
        const player = getPlayer(ws.playerId);
        if (!player || player.isBot) return;
        if (phase === 'waiting') {
          if (player.disconnectTimer) clearTimeout(player.disconnectTimer);
          player.disconnectTimer = null;
          players = players.filter((entry) => entry.id !== player.id);
          ws.playerId = null;
          ws.send(JSON.stringify({ type: 'LEAVE_LOBBY_ACK' }));
          broadcastState();
          return;
        }
        if (phase !== 'playing') return;
        if (player.disconnectTimer) clearTimeout(player.disconnectTimer);
        player.disconnectTimer = null;
        player.connected = false;
        player.isBot = true;
        player.replacedByBot = true;
        player.autoPlay = false;
        player.socket = null;
        if (player.id === currentTurn) {
          if (turnIdleTimer) clearTimeout(turnIdleTimer);
          turnIdleTimer = null;
          if (botTurnTimer) clearTimeout(botTurnTimer);
          botTurnTimer = null;
          scheduledTurnId = null;
        }
        ws.send(JSON.stringify({ type: 'LEAVE_ACK' }));
        ws.playerId = null;
        if (players.filter((entry) => !entry.isBot).length === 0) {
          closeMatchIfEmpty('Partida cerrada automáticamente: el último jugador salió de la partida.');
        } else {
          broadcastSystemNotice(`🤖 ${player.name || 'Jugador'} salió de la partida. Un bot jugará en su lugar.`, 'bot');
          broadcastState();
          checkEmptyRoomClose(true);
        }
        break;
      }

      case 'FORCE_RESET_ROOM': {
        forceResetRoom(ws, message.password);
        break;
      }

      case 'PASS_TURN': {
        if (!passTurn(ws.playerId, false)) sendError(ws, 'No puedes pasar mientras tengas una ficha que coincida con un extremo abierto.');
        break;
      }

      case 'PLAYER_ACTIVITY': {
        registerPlayerActivity(ws.playerId);
        break;
      }

      case 'CONTINUE_GAME': {
        continueGame(ws);
        break;
      }

      case 'CHAT_MESSAGE': {
        const sender = getPlayer(ws.playerId);
        const text = String(message.text || '').trim().slice(0, 120);
        if (!sender || !text) return;

        wss.clients.forEach((client) => {
          if (client.readyState === WebSocket.OPEN && client.playerId !== sender.id) {
            client.send(JSON.stringify({
              type: 'CHAT',
              sender: sender.name || 'Jugador',
              text
            }));
          }
        });
        break;
      }

      case 'RESET_GAME':
        continueGame(ws);
        break;

      default:
        console.log('[Server] Tipo de mensaje desconocido:', message.type);
    }
  });

  ws.on('close', () => {
    const player = getPlayer(ws.playerId);
    if (!player || player.socket !== ws) return;

    player.socket = null;
    player.connected = false;
    if (phase === 'playing') {
      const waitSeconds = Math.max(1, Math.round(RECONNECT_GRACE_MS / 1000));
      broadcastSystemNotice(`⚠️ ${player.name || 'Jugador'} se desconectó. Si no vuelve en ${waitSeconds}s, jugará un bot en su lugar.`, 'warning');
    }
    player.disconnectTimer = setTimeout(() => {
      player.disconnectTimer = null;
      if (player.connected) return;
      if (phase === 'playing') {
        player.isBot = true;
        player.replacedByBot = true;
        if (!closeMatchIfEmpty('Partida cerrada automáticamente: no quedan jugadores conectados.')) {
          broadcastSystemNotice(`🤖 ${player.name || 'Jugador'} no volvió a conectarse. Un bot jugará en su lugar.`, 'bot');
          broadcastState();
          checkEmptyRoomClose(true);
        }
      } else {
        players = players.filter((entry) => entry !== player);
        broadcastState();
      }
    }, phase === 'waiting' ? 10 * 1000 : RECONNECT_GRACE_MS);
    player.disconnectTimer.unref?.();
    broadcastState();
    checkEmptyRoomClose(false);
  });
});

httpServer.listen(PORT, () => {
  console.log(`[Server] Dominó listo en http://localhost:${PORT}`);
});
