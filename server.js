const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Hand } = require("pokersolver");
const crypto = require("crypto");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.static(path.join(__dirname, "public")));

// In-memory store for active rooms (ephemeral lifecycle)
const rooms = new Map();

const SUITS = ["h", "d", "c", "s"];
const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "T", "J", "Q", "K", "A"];

function createDeck() {
  const deck = [];
  for (const s of SUITS) {
    for (const r of RANKS) deck.push(r + s);
  }
  // Cryptographically secure Fisher-Yates shuffle
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function generateRoomCode() {
  let code;
  do {
    code = crypto.randomInt(100000, 999999).toString();
  } while (rooms.has(code));
  return code;
}

function sanitizeRoomForPlayer(room, playerId) {
  return {
    code: room.code,
    hostId: room.hostId,
    state: room.state, // WAITING | ACTIVE | CLOSING_PENDING | DELETED
    closeAfterHand: room.closeAfterHand,
    smallBlind: room.smallBlind,
    bigBlind: room.bigBlind,
    pot: room.pot,
    communityCards: room.communityCards,
    stage: room.stage, // PREFLOP | FLOP | TURN | RIVER | SHOWDOWN
    currentTurnId: room.currentTurnId,
    currentBet: room.currentBet,
    dealerIndex: room.dealerIndex,
    lastWinnerMessage: room.lastWinnerMessage,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      chips: p.chips,
      startingChips: p.startingChips,
      bet: p.bet,
      folded: p.folded,
      allIn: p.allIn,
      disconnected: p.disconnected,
      micMuted: p.micMuted,
      // Only send hole cards to the owner, or to everyone during SHOWDOWN
      cards:
        p.id === playerId || (room.stage === "SHOWDOWN" && !p.folded)
          ? p.cards
          : p.cards.length > 0
          ? ["??", "??"]
          : [],
    })),
  };
}

function broadcastRoom(room) {
  if (!room || room.state === "DELETED") return;
  for (const p of room.players) {
    io.to(p.id).emit("room_state", sanitizeRoomForPlayer(room, p.id));
  }
}

function deleteRoom(code, reason = "Host closed the table.") {
  const room = rooms.get(code);
  if (!room) return;
  room.state = "DELETED";

  // Build final profit/loss settlement ledger
  const ledger = room.players.map((p) => ({
    name: p.name,
    startingChips: p.startingChips,
    finalChips: p.chips,
    net: p.chips - p.startingChips,
  }));

  io.to(code).emit("table_deleted", { reason, ledger });

  // Force all sockets out of room
  const socketsInRoom = io.sockets.adapter.rooms.get(code);
  if (socketsInRoom) {
    for (const socketId of socketsInRoom) {
      const s = io.sockets.sockets.get(socketId);
      if (s) s.leave(code);
    }
  }
  rooms.delete(code);
  console.log(`[ROOM ${code}] Deleted: ${reason}`);
}

function getActivePlayers(room) {
  return room.players.filter((p) => !p.folded && p.chips >= 0 && p.inHand);
}

function getActingPlayers(room) {
  return room.players.filter((p) => p.inHand && !p.folded && !p.allIn);
}

function startNewHand(room) {
  if (room.closeAfterHand) {
    return deleteRoom(room.code, "Host ended the table after the hand.");
  }

  const eligible = room.players.filter((p) => p.chips >= room.bigBlind && !p.disconnected);
  if (eligible.length < 2) {
    room.state = "WAITING";
    room.stage = "LOBBY";
    room.communityCards = [];
    room.pot = 0;
    room.currentTurnId = null;
    io.to(room.code).emit("chat_message", {
      system: true,
      text: "Waiting for at least 2 players with enough chips to start.",
    });
    return broadcastRoom(room);
  }

  room.state = "ACTIVE";
  room.stage = "PREFLOP";
  room.deck = createDeck();
  room.communityCards = [];
  room.pot = 0;
  room.currentBet = room.bigBlind;
  room.lastWinnerMessage = "";

  // Reset player hand states
  room.players.forEach((p) => {
    p.cards = [];
    p.bet = 0;
    p.folded = false;
    p.allIn = false;
    p.acted = false;
    p.inHand = p.chips >= room.bigBlind && !p.disconnected;
  });

  // Rotate dealer
  room.dealerIndex = (room.dealerIndex + 1) % room.players.length;
  while (!room.players[room.dealerIndex].inHand) {
    room.dealerIndex = (room.dealerIndex + 1) % room.players.length;
  }

  // Deal 2 hole cards to each active player
  for (const p of room.players) {
    if (p.inHand) {
      p.cards = [room.deck.pop(), room.deck.pop()];
    }
  }

  // Post Small Blind and Big Blind
  const sbIndex = nextInHandIndex(room, room.dealerIndex);
  const bbIndex = nextInHandIndex(room, sbIndex);

  postBlind(room, room.players[sbIndex], room.smallBlind);
  postBlind(room, room.players[bbIndex], room.bigBlind);

  const firstToActIndex = nextInHandIndex(room, bbIndex);
  room.currentTurnId = room.players[firstToActIndex].id;

  broadcastRoom(room);
}

function postBlind(room, player, amount) {
  const actual = Math.min(player.chips, amount);
  player.chips -= actual;
  player.bet += actual;
  room.pot += actual;
  if (player.chips === 0) player.allIn = true;
}

function nextInHandIndex(room, fromIndex) {
  let idx = (fromIndex + 1) % room.players.length;
  for (let i = 0; i < room.players.length; i++) {
    if (room.players[idx].inHand && !room.players[idx].folded) return idx;
    idx = (idx + 1) % room.players.length;
  }
  return fromIndex;
}

function advanceTurnOrStage(room) {
  const remaining = getActivePlayers(room);

  // Everyone folded except 1 winner
  if (remaining.length === 1) {
    const winner = remaining[0];
    winner.chips += room.pot;
    room.lastWinnerMessage = `${winner.name} wins $${room.pot} (everyone else folded)!`;
    room.stage = "SHOWDOWN";
    room.currentTurnId = null;
    broadcastRoom(room);
    setTimeout(() => startNewHand(room), 3500);
    return;
  }

  const acting = getActingPlayers(room);
  const allMatched = acting.every((p) => p.acted && p.bet === room.currentBet);

  // Move to next street (Flop -> Turn -> River -> Showdown)
  if (acting.length === 0 || allMatched) {
    room.players.forEach((p) => {
      p.bet = 0;
      p.acted = false;
    });
    room.currentBet = 0;

    if (room.stage === "PREFLOP") {
      room.stage = "FLOP";
      room.communityCards.push(room.deck.pop(), room.deck.pop(), room.deck.pop());
    } else if (room.stage === "FLOP") {
      room.stage = "TURN";
      room.communityCards.push(room.deck.pop());
    } else if (room.stage === "TURN") {
      room.stage = "RIVER";
      room.communityCards.push(room.deck.pop());
    } else if (room.stage === "RIVER") {
      return resolveShowdown(room);
    }

    // If everyone is all-in, auto-run remaining board
    if (getActingPlayers(room).length <= 1) {
      broadcastRoom(room);
      return setTimeout(() => advanceTurnOrStage(room), 1200);
    }

    const nextIdx = nextInHandIndex(room, room.dealerIndex);
    room.currentTurnId = room.players[nextIdx].id;
    return broadcastRoom(room);
  }

  // Otherwise advance to next player who needs to act
  const currentIdx = room.players.findIndex((p) => p.id === room.currentTurnId);
  let nextIdx = (currentIdx + 1) % room.players.length;
  while (
    !room.players[nextIdx].inHand ||
    room.players[nextIdx].folded ||
    room.players[nextIdx].allIn
  ) {
    nextIdx = (nextIdx + 1) % room.players.length;
  }
  room.currentTurnId = room.players[nextIdx].id;
  broadcastRoom(room);
}

function resolveShowdown(room) {
  room.stage = "SHOWDOWN";
  room.currentTurnId = null;
  const contenders = getActivePlayers(room);

  const solved = contenders.map((p) => {
    const fullCards = [...p.cards, ...room.communityCards];
    const hand = Hand.solve(fullCards);
    return { player: p, hand };
  });

  const winningHands = Hand.winners(solved.map((s) => s.hand));
  const winners = solved.filter((s) => winningHands.includes(s.hand));

  const share = Math.floor(room.pot / winners.length);
  const remainder = room.pot % winners.length;

  winners.forEach((w, idx) => {
    w.player.chips += share + (idx === 0 ? remainder : 0);
  });

  const names = winners.map((w) => w.player.name).join(" & ");
  const desc = winners[0].hand.descr;
  room.lastWinnerMessage = `${names} wins $${room.pot} with ${desc}!`;

  broadcastRoom(room);
  setTimeout(() => startNewHand(room), 5000);
}

io.on("connection", (socket) => {
  // 1. Create Private Table (Host)
  socket.on("create_room", ({ name, startingChips = 1000, bigBlind = 20 }) => {
    const code = generateRoomCode();
    const room = {
      code,
      hostId: socket.id,
      state: "WAITING",
      stage: "LOBBY",
      closeAfterHand: false,
      smallBlind: Math.floor(bigBlind / 2),
      bigBlind,
      pot: 0,
      currentBet: 0,
      communityCards: [],
      deck: [],
      dealerIndex: 0,
      currentTurnId: null,
      lastWinnerMessage: "",
      hostGraceTimer: null,
      players: [
        {
          id: socket.id,
          name: name || "Host",
          chips: Number(startingChips),
          startingChips: Number(startingChips),
          bet: 0,
          cards: [],
          folded: false,
          allIn: false,
          acted: false,
          inHand: false,
          disconnected: false,
          micMuted: false,
        },
      ],
    };

    rooms.set(code, room);
    socket.join(code);
    socket.roomCode = code;
    broadcastRoom(room);
  });

  // 2. Join Friend's Table
  socket.on("join_room", ({ code, name, startingChips = 1000 }) => {
    const room = rooms.get(code?.trim());
    if (!room || room.state === "DELETED") {
      return socket.emit("error_msg", "Table not found or already closed by host.");
    }
    if (room.players.length >= 8) {
      return socket.emit("error_msg", "Table is full (max 8 players).");
    }

    const newPlayer = {
      id: socket.id,
      name: name || "Player",
      chips: Number(startingChips),
      startingChips: Number(startingChips),
      bet: 0,
      cards: [],
      folded: true,
      allIn: false,
      acted: false,
      inHand: false,
      disconnected: false,
      micMuted: false,
    };

    room.players.push(newPlayer);
    socket.join(room.code);
    socket.roomCode = room.code;

    io.to(room.code).emit("chat_message", {
      system: true,
      text: `${newPlayer.name} joined the table.`,
    });

    // Notify existing players to establish WebRTC voice peer connection
    socket.to(room.code).emit("voice_peer_joined", { peerId: socket.id });
    broadcastRoom(room);
  });

  // 3. Host Starts Game
  socket.on("start_game", () => {
    const room = rooms.get(socket.roomCode);
    if (!room || room.hostId !== socket.id) return;
    startNewHand(room);
  });

  // 4. Player Betting Action (Fold, Check/Call, Raise)
  socket.on("player_action", ({ action, amount }) => {
    const room = rooms.get(socket.roomCode);
    if (!room || room.state !== "ACTIVE" || room.currentTurnId !== socket.id) return;

    const player = room.players.find((p) => p.id === socket.id);
    if (!player || player.folded || player.allIn) return;

    const toCall = room.currentBet - player.bet;

    if (action === "fold") {
      player.folded = true;
      player.acted = true;
    } else if (action === "call") {
      const pay = Math.min(player.chips, toCall);
      player.chips -= pay;
      player.bet += pay;
      room.pot += pay;
      if (player.chips === 0) player.allIn = true;
      player.acted = true;
    } else if (action === "raise") {
      const raiseTotal = Math.max(room.currentBet + room.bigBlind, Number(amount));
      const diff = Math.min(player.chips, raiseTotal - player.bet);
      player.chips -= diff;
      player.bet += diff;
      room.pot += diff;
      if (player.bet > room.currentBet) {
        room.currentBet = player.bet;
        // Re-open action for other active players
        room.players.forEach((p) => {
          if (p.id !== player.id && p.inHand && !p.folded && !p.allIn) {
            p.acted = false;
          }
        });
      }
      if (player.chips === 0) player.allIn = true;
      player.acted = true;
    }

    advanceTurnOrStage(room);
  });

  // 5. Host Intentional Exit -> Delete Table
  socket.on("host_end_table", () => {
    const room = rooms.get(socket.roomCode);
    if (!room || room.hostId !== socket.id) return;

    if (room.state === "WAITING" || room.stage === "SHOWDOWN") {
      deleteRoom(room.code, "Host closed the table.");
    } else {
      room.closeAfterHand = true;
      room.state = "CLOSING_PENDING";
      io.to(room.code).emit("chat_message", {
        system: true,
        text: "Host requested to close the table. Room will delete right after this hand!",
      });
      broadcastRoom(room);
    }
  });

  // 6. Live Text Chat
  socket.on("send_chat", (text) => {
    const room = rooms.get(socket.roomCode);
    if (!room || !text?.trim()) return;
    const player = room.players.find((p) => p.id === socket.id);
    io.to(room.code).emit("chat_message", {
      sender: player?.name || "Player",
      text: text.trim().slice(0, 200),
    });
  });

  // 7. BGMI-Style Voice Chat Signaling & Mic Status Sync
  socket.on("voice_signal", ({ to, signal }) => {
    io.to(to).emit("voice_signal", { from: socket.id, signal });
  });

  socket.on("mic_status", (micMuted) => {
    const room = rooms.get(socket.roomCode);
    if (!room) return;
    const player = room.players.find((p) => p.id === socket.id);
    if (player) {
      player.micMuted = micMuted;
      broadcastRoom(room);
    }
  });

  // 8. Handle Disconnects (With Grace Timer if Host Drops)
  socket.on("disconnect", () => {
    const room = rooms.get(socket.roomCode);
    if (!room) return;

    socket.to(room.code).emit("voice_peer_left", { peerId: socket.id });

    if (socket.id === room.hostId) {
      const host = room.players.find((p) => p.id === socket.id);
      if (host) host.disconnected = true;
      io.to(room.code).emit("chat_message", {
        system: true,
        text: "Host disconnected. Table will automatically delete in 30 seconds...",
      });
      broadcastRoom(room);

      room.hostGraceTimer = setTimeout(() => {
        deleteRoom(room.code, "Host left the game — table deleted.");
      }, 30000);
    } else {
      room.players = room.players.filter((p) => p.id !== socket.id);
      io.to(room.code).emit("chat_message", {
        system: true,
        text: "A player left the table.",
      });
      broadcastRoom(room);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Poker server running on http://localhost:${PORT}`));
