const http = require("http");
const next = require("next");
const { Server } = require("socket.io");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const dev = process.env.NODE_ENV !== "production";
const app = next({ dev });
const handle = app.getRequestHandler();

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}


function loadGames() {
  const gamesDir = path.join(__dirname, "data", "games");
  if (!fs.existsSync(gamesDir)) {
    return [];
  }
  const files = fs.readdirSync(gamesDir).filter((file) => file.endsWith(".json"));
  return files.map((file) => {
    const raw = fs.readFileSync(path.join(gamesDir, file), "utf8");
    return JSON.parse(raw);
  });
}

function formatPayload(args) {
  try {
    const serialized = JSON.stringify(args);
    if (serialized.length > 2000) {
      return `${serialized.slice(0, 2000)}...`;
    }
    return serialized;
  } catch (error) {
    return `"<unserializable payload: ${error.message}>"`;
  }
}

const games = loadGames();
const gameMap = new Map(games.map((game) => [game.id, game]));
const rooms = new Map();
const socketIndex = new Map();
const sessionIndex = new Map();
// Phones sleep for the whole game, so seats must outlive a long session.
const disconnectGraceMs = 6 * 60 * 60 * 1000;

function generateRoomCode() {
  let code = "";
  do {
    code = String(Math.floor(1000 + Math.random() * 9000));
  } while (rooms.has(code));
  return code;
}

function createPlayer(name, socketId, sessionId) {
  return {
    id: crypto.randomUUID(),
    name,
    socketId,
    sessionId,
    roleId: null,
    hasSubmittedRole: false,
    connected: true,
    disconnectTimer: null
  };
}

function bindSession(io, sessionId, code, player, socket) {
  // A waking phone often reconnects before its old socket times out. Forget the
  // old socket so its late disconnect can't mark this player as gone.
  if (player.socketId && player.socketId !== socket.id) {
    socketIndex.delete(player.socketId);
    io.sockets.sockets.get(player.socketId)?.disconnect(true);
  }
  if (player.sessionId !== sessionId) {
    sessionIndex.delete(player.sessionId);
  }
  player.socketId = socket.id;
  player.sessionId = sessionId;
  player.connected = true;
  if (player.disconnectTimer) {
    clearTimeout(player.disconnectTimer);
    player.disconnectTimer = null;
  }
  socketIndex.set(socket.id, { code, playerId: player.id, sessionId });
  sessionIndex.set(sessionId, { code, playerId: player.id });
}

function resetRoles(room) {
  room.players.forEach((player) => {
    player.roleId = null;
    player.hasSubmittedRole = false;
  });
}

function serializeRoom(room) {
  return {
    code: room.code,
    ownerId: room.ownerId,
    gameId: room.gameId,
    phase: room.phase,
    players: Array.from(room.players.values()).map((player) => ({
      id: player.id,
      name: player.name,
      hasSubmittedRole: player.hasSubmittedRole
    }))
  };
}

function emitRoomState(io, room) {
  io.to(room.code).emit("room:state", serializeRoom(room));
}

function getRevealForPlayer(room, player) {
  const game = gameMap.get(room.gameId);
  if (!game) {
    return { gameId: room.gameId, visiblePlayers: [] };
  }

  const players = Array.from(room.players.values());
  const roleById = new Map(game.roles.map((role) => [role.id, role]));
  const partyById = new Map(game.parties.map((party) => [party.id, party.name]));

  const viewerRole = roleById.get(player.roleId);
  const visibility = Array.isArray(viewerRole?.visibility) ? viewerRole.visibility : [];
  const visibleMap = new Map();

  visibility.forEach((entry) => {
    const targetRole = roleById.get(entry.roleId);
    if (!targetRole) {
      return;
    }
    let label = targetRole.name;
    if (entry.scope === "party") {
      label = targetRole.partyId ? partyById.get(targetRole.partyId) || label : label;
    } else if (entry.scope === "mask") {
      label = entry.mask || label;
    }

    players
      .filter((item) => item.roleId === entry.roleId)
      .forEach((item) => {
        visibleMap.set(item.id, {
          playerId: item.id,
          name: item.name,
          roleId: item.roleId,
          roleLabel: label
        });
      });
  });

  return {
    gameId: room.gameId,
    visiblePlayers: Array.from(visibleMap.values())
  };
}

function emitError(socket, message) {
  socket.emit("room:error", { message });
}

function normalizeName(name) {
  return String(name || "").trim().toLowerCase();
}

function removePlayerFromRoom(io, room, playerId, sessionId, socketId) {
  const player = room.players.get(playerId);
  if (!player) {
    return;
  }
  if (player.disconnectTimer) {
    clearTimeout(player.disconnectTimer);
    player.disconnectTimer = null;
  }
  room.players.delete(playerId);
  if (sessionId) {
    sessionIndex.delete(sessionId);
  }
  if (socketId) {
    socketIndex.delete(socketId);
  }

  if (room.players.size === 0) {
    log(`[room] ${room.code} cleaned up (no players remaining)`);
    rooms.delete(room.code);
    return;
  }

  if (room.ownerId === playerId) {
    const nextOwner = room.players.values().next().value;
    room.ownerId = nextOwner.id;
  }

  // The removed player may have been the only one still to confirm a role.
  if (
    room.phase === "roles" &&
    Array.from(room.players.values()).every((item) => item.hasSubmittedRole)
  ) {
    room.phase = "ready";
  }

  emitRoomState(io, room);
}

function restoreSession(io, socket, sessionId) {
  if (!sessionId) {
    return;
  }
  const session = sessionIndex.get(sessionId);
  const room = session && rooms.get(session.code);
  const player = room && room.players.get(session.playerId);
  if (!player) {
    sessionIndex.delete(sessionId);
    socket.emit("session:expired");
    return;
  }
  bindSession(io, sessionId, room.code, player, socket);
  socket.join(room.code);
  socket.emit("room:joined", {
    playerId: player.id,
    isOwner: player.id === room.ownerId,
    code: room.code,
    sessionId
  });
  emitRoomState(io, room);
  // Sent after room:state, which clears the client's role when the game changes.
  socket.emit("role:current", { roleId: player.roleId });
  if (room.phase === "reveal" && player.roleId) {
    socket.emit("room:reveal", getRevealForPlayer(room, player));
  }
}

app.prepare().then(() => {
  const server = http.createServer((req, res) => handle(req, res));
  const io = new Server(server, {
    path: "/socket.io"
  });

  io.on("connection", (socket) => {
    log(`[socket] connected ${socket.id}`);
    socket.onAny((eventName, ...args) => {
      log(`[socket] ${socket.id} event ${eventName} payload ${formatPayload(args)}`);
    });

    // Restore during the handshake so events the client buffered while offline
    // are handled after the socket is bound to its player.
    restoreSession(io, socket, socket.handshake.auth?.sessionId);

    socket.on("session:ping", (reply) => {
      if (typeof reply === "function") {
        reply();
      }
    });

    socket.on("room:create", (payload) => {
      const { name, sessionId: rawSessionId } = payload || {};
      const sessionId = rawSessionId || crypto.randomUUID();
      if (!name) {
        emitError(socket, "Name is required");
        return;
      }
      const code = generateRoomCode();
      const player = createPlayer(name, socket.id, sessionId);
      const room = {
        code,
        ownerId: player.id,
        gameId: null,
        phase: "lobby",
        players: new Map([[player.id, player]])
      };

      rooms.set(code, room);
      bindSession(io, sessionId, code, player, socket);
      socket.join(code);
      socket.emit("room:joined", { playerId: player.id, isOwner: true, code, sessionId });
      emitRoomState(io, room);
    });

    socket.on("room:join", (payload) => {
      const { code, name, sessionId: rawSessionId } = payload || {};
      const sessionId = rawSessionId || crypto.randomUUID();
      if (!code || !name) {
        emitError(socket, "Code and name are required");
        return;
      }
      const room = rooms.get(code);
      if (!room) {
        emitError(socket, "Room not found");
        return;
      }
      const normalizedName = normalizeName(name);
      const existing = Array.from(room.players.values()).find(
        (player) => normalizeName(player.name) === normalizedName
      );
      // In the lobby no roles are set, so a player who lost their session (for
      // example by closing the tab) can safely take their seat back by name.
      const canReclaim = existing && !existing.connected && room.phase === "lobby";
      if (existing && !canReclaim) {
        emitError(socket, "That name is already taken in this room");
        return;
      }
      if (room.phase !== "lobby") {
        emitError(socket, "Game already started");
        return;
      }
      const player = existing || createPlayer(name, socket.id, sessionId);
      room.players.set(player.id, player);
      bindSession(io, sessionId, code, player, socket);
      socket.join(code);
      socket.emit("room:joined", {
        playerId: player.id,
        isOwner: player.id === room.ownerId,
        code,
        sessionId
      });
      emitRoomState(io, room);
    });

    socket.on("room:start", ({ code, gameId }) => {
      const room = rooms.get(code);
      if (!room) {
        emitError(socket, "Room not found");
        return;
      }
      const index = socketIndex.get(socket.id);
      if (!index || index.playerId !== room.ownerId) {
        emitError(socket, "Only the host can start the game");
        return;
      }
      const nextGameId = gameId || room.gameId;
      if (!nextGameId) {
        emitError(socket, "Select a game first");
        return;
      }
      if (!gameMap.has(nextGameId)) {
        emitError(socket, "Unknown game");
        return;
      }
      room.gameId = nextGameId;
      room.phase = "roles";
      resetRoles(room);
      emitRoomState(io, room);
    });

    socket.on("room:reset", ({ code }) => {
      const room = rooms.get(code);
      if (!room) {
        emitError(socket, "Room not found");
        return;
      }
      const index = socketIndex.get(socket.id);
      if (!index || index.playerId !== room.ownerId) {
        emitError(socket, "Only the host can reset the game");
        return;
      }
      room.gameId = null;
      room.phase = "lobby";
      resetRoles(room);
      emitRoomState(io, room);
      io.to(room.code).emit("room:reset");
    });

    socket.on("room:kick", ({ code, playerId }) => {
      const room = rooms.get(code);
      if (!room) {
        emitError(socket, "Room not found");
        return;
      }
      const index = socketIndex.get(socket.id);
      if (!index || index.playerId !== room.ownerId) {
        emitError(socket, "Only the host can remove players");
        return;
      }
      if (playerId === room.ownerId) {
        emitError(socket, "The host can't be removed");
        return;
      }
      const target = room.players.get(playerId);
      if (!target) {
        return;
      }
      const targetSocket = io.sockets.sockets.get(target.socketId);
      targetSocket?.leave(room.code);
      removePlayerFromRoom(io, room, target.id, target.sessionId, target.socketId);
      targetSocket?.emit("room:kicked");
    });

    socket.on("room:leave", () => {
      const index = socketIndex.get(socket.id);
      if (!index) {
        return;
      }
      const room = rooms.get(index.code);
      if (!room) {
        socketIndex.delete(socket.id);
        if (index.sessionId) {
          sessionIndex.delete(index.sessionId);
        }
        return;
      }
      socket.leave(room.code);
      removePlayerFromRoom(io, room, index.playerId, index.sessionId, socket.id);
      socket.emit("room:left");
    });

    socket.on("role:submit", ({ code, roleId }) => {
      const room = rooms.get(code);
      const index = socketIndex.get(socket.id);
      if (!room || !index) {
        emitError(socket, "Room not found");
        return;
      }
      if (room.phase !== "roles") {
        emitError(socket, "Roles are not open yet");
        return;
      }
      const player = room.players.get(index.playerId);
      if (!player) {
        emitError(socket, "Player not found");
        return;
      }
      const game = gameMap.get(room.gameId);
      if (!game || !game.roles.find((role) => role.id === roleId)) {
        emitError(socket, "Unknown role");
        return;
      }

      player.roleId = roleId;
      player.hasSubmittedRole = true;
      emitRoomState(io, room);

      const allSubmitted = Array.from(room.players.values()).every(
        (item) => item.hasSubmittedRole
      );
      if (allSubmitted) {
        room.phase = "ready";
        emitRoomState(io, room);
      }
    });

    socket.on("room:revealConfirm", ({ code }) => {
      const room = rooms.get(code);
      if (!room) {
        emitError(socket, "Room not found");
        return;
      }
      const index = socketIndex.get(socket.id);
      if (!index || index.playerId !== room.ownerId) {
        emitError(socket, "Only the host can reveal roles");
        return;
      }
      if (room.phase !== "ready") {
        emitError(socket, "Roles are not ready to reveal");
        return;
      }
      const allSubmitted = Array.from(room.players.values()).every(
        (item) => item.hasSubmittedRole
      );
      if (!allSubmitted) {
        emitError(socket, "Not everyone has confirmed a role");
        return;
      }
      room.phase = "reveal";
      emitRoomState(io, room);
      room.players.forEach((member) => {
        const reveal = getRevealForPlayer(room, member);
        io.to(member.socketId).emit("room:reveal", reveal);
      });
    });

    socket.on("disconnect", (reason) => {
      log(`[socket] ${socket.id} disconnected: ${reason}`);
      const index = socketIndex.get(socket.id);
      if (!index) {
        return;
      }
      const room = rooms.get(index.code);
      if (!room) {
        socketIndex.delete(socket.id);
        return;
      }
      socketIndex.delete(socket.id);

      const player = room.players.get(index.playerId);
      if (!player) {
        return;
      }
      player.connected = false;
      if (player.disconnectTimer) {
        clearTimeout(player.disconnectTimer);
      }
      player.disconnectTimer = setTimeout(() => {
        if (player.connected) {
          return;
        }
        log(`[room] ${room.code} removing a player (disconnect timeout)`);
        removePlayerFromRoom(io, room, player.id, player.sessionId, null);
      }, disconnectGraceMs);

      emitRoomState(io, room);
    });
  });

  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  server.listen(port, () => {
    log(`Server running on http://localhost:${port}`);
  });
});
