const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const STARTING_CHIPS = 100000; // 스타팅 칩 10만
const REBUY_AMOUNT = 100000;   // 칩 추가 단위 10만
const ALLOWED_BBING = [3000, 5000];
const SUITS = ['S', 'D', 'H', 'C'];
const RANKS = { 1: 'A', 11: 'J', 12: 'Q', 13: 'K' };
const PHASES = ['bet_0', 'draw_1', 'bet_1', 'draw_2', 'bet_2', 'draw_3', 'bet_3', 'showdown'];

const rooms = new Map();

function createDeck() {
  const d = [];
  for (const suit of SUITS) for (let rank = 1; rank <= 13; rank++) d.push({ suit, rank });
  for (let i = d.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

function rankLabel(r) { return RANKS[r] || String(r); }

function compareBadugi(a, b) {
  if (a.count !== b.count) return a.count > b.count ? 1 : -1;
  for (let i = 0; i < Math.max(a.ranks.length, b.ranks.length); i++) {
    const ra = a.ranks[i] ?? 99, rb = b.ranks[i] ?? 99;
    if (ra !== rb) return ra < rb ? 1 : -1;
  }
  return 0;
}

function evaluateBadugi(cards = []) {
  if (!cards.length) return { count: 0, ranks: [99, 99, 99, 99], cards: [], name: '패 없음' };
  let best = { count: 0, ranks: [99, 99, 99, 99], cards: [] };
  const n = cards.length;
  for (let mask = 1; mask < (1 << n); mask++) {
    const subset = [], usedS = new Set(), usedR = new Set();
    let ok = true;
    for (let i = 0; i < n; i++) {
      if (mask & (1 << i)) {
        const c = cards[i];
        if (usedS.has(c.suit) || usedR.has(c.rank)) { ok = false; break; }
        usedS.add(c.suit); usedR.add(c.rank); subset.push(c);
      }
    }
    if (!ok) continue;
    const ranks = subset.map(c => c.rank).sort((a, b) => b - a);
    const cand = { count: subset.length, ranks, cards: subset };
    if (compareBadugi(cand, best) > 0) best = cand;
  }
  const asc = [...best.ranks].reverse().map(rankLabel).join('-');
  let name = `${rankLabel(best.ranks[0])} 원베이스 (${asc})`;
  if (best.count === 4) {
    if (asc === 'A-2-3-4') name = '골프 (A-2-3-4)';
    else if (asc === 'A-2-3-5') name = '세컨드 (A-2-3-5)';
    else if (asc === 'A-2-4-5') name = '써드 (A-2-4-5)';
    else name = `${rankLabel(best.ranks[0])} 메이드 (${asc})`;
  } else if (best.count === 3) name = `${rankLabel(best.ranks[0])} 베이스 (${asc})`;
  else if (best.count === 2) name = `${rankLabel(best.ranks[0])} 투베이스 (${asc})`;
  return { ...best, name };
}

function getOrCreateRoom(code) {
  if (!rooms.has(code)) {
    rooms.set(code, {
      code,
      phase: 'lobby',
      baseBbing: 3000, // 기본 학교 3,000
      pot: 0,
      currentBet: 0,
      turnIndex: 0,
      dealerIndex: -1,
      deck: [],
      players: [],
      acted: new Set(),
      logs: [`방 ${code} 생성됨 (스타팅 칩 ${STARTING_CHIPS.toLocaleString()})`]
    });
  }
  return rooms.get(code);
}

function pushLog(room, msg) {
  room.logs = [...room.logs.slice(-49), msg];
}

function emitRoomState(room) {
  const publicPlayers = room.players.map(p => ({
    id: p.id,
    name: p.name,
    chips: p.chips,
    folded: p.folded,
    bet: p.bet,
    handCount: p.hand.length,
    hand: room.phase === 'showdown' && !p.folded ? p.hand : null,
    evalName: room.phase === 'showdown' && !p.folded ? evaluateBadugi(p.hand).name : null
  }));

  for (const p of room.players) {
    io.to(p.id).emit('room:state', {
      code: room.code,
      phase: room.phase,
      pot: room.pot,
      currentBet: room.currentBet,
      baseBbing: room.baseBbing,
      rebuyAmount: REBUY_AMOUNT,
      turnId: room.players[room.turnIndex]?.id || null,
      players: publicPlayers,
      myHand: p.hand,
      logs: room.logs
    });
  }
}

function resolveShowdown(room, reasonText = '') {
  const alive = room.players.filter(p => !p.folded);
  let winners = [];
  let bestEval = null;

  if (alive.length === 1) {
    winners = alive;
  } else {
    for (const p of alive) {
      const ev = evaluateBadugi(p.hand);
      if (!bestEval || compareBadugi(ev, bestEval) > 0) {
        bestEval = ev;
        winners = [p];
      } else if (compareBadugi(ev, bestEval) === 0) {
        winners.push(p);
      }
    }
  }

  const share = Math.floor(room.pot / winners.length);
  for (const w of winners) w.chips += share;
  const suffix = bestEval ? ` (${bestEval.name})` : '';
  pushLog(room, `${reasonText}승자: ${winners.map(w => w.name).join(', ')}${suffix} · ${share.toLocaleString()} 획득`);
  room.pot = 0;
  room.phase = 'showdown';
}

function advance(room) {
  const alive = room.players.filter(p => !p.folded);
  if (alive.length <= 1) {
    resolveShowdown(room, '상대 다이! ');
    return;
  }

  const allActed = alive.every(p => room.acted.has(p.id));
  const allMatched = alive.every(p => p.bet === room.currentBet);

  if (allActed && allMatched) {
    const nextIdx = PHASES.indexOf(room.phase) + 1;
    const nextPhase = PHASES[nextIdx] || 'showdown';
    room.phase = nextPhase;
    room.currentBet = 0;
    room.acted.clear();
    for (const p of room.players) p.bet = 0;
    room.turnIndex = room.players.findIndex(p => !p.folded);
    if (nextPhase === 'showdown') {
      resolveShowdown(room, '쇼다운! ');
      return;
    }
    pushLog(room, `--- ${nextPhase.startsWith('draw_') ? '교환' : '베팅'} 라운드 ---`);
  } else {
    let next = (room.turnIndex + 1) % room.players.length;
    while (room.players[next].folded) next = (next + 1) % room.players.length;
    room.turnIndex = next;
  }
}

io.on('connection', (socket) => {
  let currentRoom = null;

  socket.on('room:join', ({ code, name }) => {
    const cleanCode = String(code || 'BADUGI1').trim().toUpperCase().slice(0, 12);
    const cleanName = String(name || '친구').trim().slice(0, 16) || '친구';
    const room = getOrCreateRoom(cleanCode);
    currentRoom = cleanCode;
    socket.join(cleanCode);

    if (!room.players.some(p => p.id === socket.id)) {
      room.players.push({
        id: socket.id,
        name: cleanName,
        chips: STARTING_CHIPS,
        folded: false,
        bet: 0,
        hand: []
      });
      pushLog(room, `${cleanName}님 입장 (${STARTING_CHIPS.toLocaleString()}칩)`);
    }
    emitRoomState(room);
  });

  // 학교 금액 선택 (3000 또는 5000)
  socket.on('room:setBbing', (amount) => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    const val = Number(amount);
    if (!ALLOWED_BBING.includes(val)) return;
    room.baseBbing = val;
    pushLog(room, `학교 금액이 ${val.toLocaleString()}칩으로 변경되었습니다.`);
    emitRoomState(room);
  });

  // 중간 칩 추가 (리바이)
  socket.on('player:rebuy', () => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    const player = room.players.find(p => p.id === socket.id);
    if (!player) return;
    player.chips += REBUY_AMOUNT;
    pushLog(room, `${player.name}님이 ${REBUY_AMOUNT.toLocaleString()}칩을 추가했습니다. (보유: ${player.chips.toLocaleString()}칩)`);
    emitRoomState(room);
  });

  socket.on('game:start', (selectedBbing) => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room || room.players.length < 2) return;

    const val = Number(selectedBbing);
    if (ALLOWED_BBING.includes(val)) {
      room.baseBbing = val;
    }

    const deck = createDeck();
    room.pot = 0;
    room.currentBet = 0;
    room.acted.clear();
    room.phase = 'bet_0';
    room.dealerIndex = (room.dealerIndex + 1) % room.players.length;
    room.turnIndex = room.dealerIndex;
    room.deck = deck;

    for (const p of room.players) {
      if (p.chips <= 0) p.chips = STARTING_CHIPS;
      p.folded = false;
      p.bet = 0;
      const ante = Math.min(p.chips, room.baseBbing);
      p.chips -= ante;
      room.pot += ante;
      p.hand = deck.splice(0, 4);
    }
    pushLog(room, `새 판 시작 (학교 ${room.baseBbing.toLocaleString()}칩)`);
    emitRoomState(room);
  });

  socket.on('game:bet', (type) => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room || !room.phase.startsWith('bet_')) return;
    const actor = room.players[room.turnIndex];
    if (!actor || actor.id !== socket.id || actor.folded) return;

    const toCall = Math.max(0, room.currentBet - actor.bet);

    if (type === 'fold') {
      actor.folded = true;
      pushLog(room, `${actor.name} 다이`);
    } else if (type === 'bbing') {
      if (room.currentBet > 0) return;
      const amt = Math.min(actor.chips, room.baseBbing);
      actor.chips -= amt;
      actor.bet += amt;
      room.pot += amt;
      room.currentBet = Math.max(room.currentBet, actor.bet);
      pushLog(room, `${actor.name} 학교베팅(삥) ${amt.toLocaleString()}`);
    } else if (type === 'half') {
      const halfAmt = Math.max(room.baseBbing, Math.floor(room.pot / 2));
      const pay = Math.min(actor.chips, toCall + halfAmt);
      actor.chips -= pay;
      actor.bet += pay;
      room.pot += pay;
      room.currentBet = actor.bet;
      room.acted.clear();
      pushLog(room, `${actor.name} 하프(+${halfAmt.toLocaleString()})`);
    } else if (type === 'call') {
      const pay = Math.min(actor.chips, toCall);
      actor.chips -= pay;
      actor.bet += pay;
      room.pot += pay;
      pushLog(room, `${actor.name} ${pay === 0 ? '체크' : `콜(${pay.toLocaleString()})`}`);
    } else {
      return;
    }

    room.acted.add(actor.id);
    advance(room);
    emitRoomState(room);
  });

  socket.on('game:draw', (indices = []) => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room || !room.phase.startsWith('draw_')) return;
    const actor = room.players[room.turnIndex];
    if (!actor || actor.id !== socket.id || actor.folded) return;

    const uniqueIdx = [...new Set(indices.filter(i => Number.isInteger(i) && i >= 0 && i < actor.hand.length))];
    const dropSet = new Set(uniqueIdx);
    const kept = actor.hand.filter((_, i) => !dropSet.has(i));
    const drawn = room.deck.splice(0, uniqueIdx.length);
    actor.hand = [...kept, ...drawn];

    room.acted.add(actor.id);
    pushLog(room, `${actor.name} ${uniqueIdx.length}장 교환`);
    advance(room);
    emitRoomState(room);
  });

  socket.on('disconnect', () => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    const idx = room.players.findIndex(p => p.id === socket.id);
    if (idx !== -1) {
      const [left] = room.players.splice(idx, 1);
      pushLog(room, `${left.name} 퇴장`);
      if (room.players.length === 0) rooms.delete(currentRoom);
      else {
        room.turnIndex = room.turnIndex % room.players.length;
        emitRoomState(room);
      }
    }
  });
});

server.listen(PORT, () => console.log(`Server listening on ${PORT}`));
