const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { sendWebPushToUserIds, buildCrmUrl } = require('./webPush.service');

const clientsByStaffId = new Map();
// Brief buffer for call offer/ice when callee has no active WS (closed CRM wakeup)
const pendingCallSignals = new Map(); // toUserId -> [{ signal, expiresAt }]

function encodeWsFrame(opcode, dataBuf) {
  const len = dataBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, dataBuf]);
}

function sendWsJson(socket, obj) {
  if (!socket || socket.destroyed || !socket.writable) return;
  try {
    const buf = Buffer.from(JSON.stringify(obj), 'utf8');
    socket.write(encodeWsFrame(0x1, buf));
  } catch (_) {}
}

function hasActiveChatConnection(staffId) {
  const set = clientsByStaffId.get(String(staffId));
  return Boolean(set && set.size > 0);
}

function addClient(staffId, socket) {
  const key = String(staffId);
  if (!clientsByStaffId.has(key)) clientsByStaffId.set(key, new Set());
  clientsByStaffId.get(key).add(socket);
}

function removeClient(staffId, socket) {
  const key = String(staffId);
  const set = clientsByStaffId.get(key);
  if (set) {
    set.delete(socket);
    if (set.size === 0) clientsByStaffId.delete(key);
  }
}

function broadcastToStaffIds(staffIds, event, payload) {
  if (!Array.isArray(staffIds) || staffIds.length === 0) return;
  const msg = { type: event, ...(payload || {}) };
  const uniqueIds = new Set(staffIds.map((id) => String(id)));
  for (const id of uniqueIds) {
    const set = clientsByStaffId.get(id);
    if (!set) continue;
    for (const sock of set) {
      sendWsJson(sock, msg);
    }
  }
}

function bufferCallSignal(toId, signal) {
  const key = String(toId);
  const now = Date.now();
  const list = (pendingCallSignals.get(key) || []).filter((x) => x.expiresAt > now);
  list.push({ signal, expiresAt: now + 45_000 });
  pendingCallSignals.set(key, list.slice(-20));
}

function flushBufferedCallSignals(staffId, socket) {
  const key = String(staffId);
  const list = pendingCallSignals.get(key);
  if (!list || list.length === 0) return;
  pendingCallSignals.delete(key);
  const now = Date.now();
  for (const item of list) {
    if (item.expiresAt > now) {
      sendWsJson(socket, item.signal);
    }
  }
}

function handleCallSignal(senderSocket, senderId, senderName, msg) {
  const kind = String(msg.kind || '').trim();
  const toId = String(msg.to || '').trim();
  const callId = String(msg.callId || '').trim();
  if (!kind || !toId || !callId) return;

  const forward = {
    type: 'call.signal',
    kind,
    from: String(senderId),
    fromName: String(senderName || ''),
    to: toId,
    callId,
    video: Boolean(msg.video),
    data: msg.data,
  };

  // Notify caller's other tabs when this tab answers or rejects
  if (kind === 'answer' || kind === 'end') {
    const mySet = clientsByStaffId.get(String(senderId));
    if (mySet) {
      for (const sock of mySet) {
        if (sock !== senderSocket) {
          sendWsJson(sock, {
            type: 'call.signal',
            kind: 'taken',
            callId,
            from: String(senderId),
          });
        }
      }
    }
  }

  const targetSet = clientsByStaffId.get(toId);
  if (targetSet && targetSet.size > 0) {
    for (const sock of targetSet) {
      sendWsJson(sock, forward);
    }
    return;
  }

  // Target has no active chat WS connection
  if (kind === 'offer') {
    sendWsJson(senderSocket, {
      type: 'call.signal',
      kind: 'end',
      reason: 'offline',
      callId,
      from: toId,
    });
    bufferCallSignal(toId, forward);
    sendWebPushToUserIds(
      [Number(toId)],
      ({ role }) => ({
        title: forward.video ? 'Incoming video call' : 'Incoming voice call',
        body: `${senderName || 'Colleague'} is calling you`,
        tag: `call-${callId}`,
        url: buildCrmUrl(role, 'lena_chat'),
        contact: '',
      })
    );
  } else if (kind === 'ice') {
    bufferCallSignal(toId, forward);
  }
}

function decodeWsFrames(buffer, onFrame) {
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let pos = offset + 2;

    if (payloadLen === 126) {
      if (pos + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (pos + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }

    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + payloadLen > buffer.length) break;

    let payload = buffer.subarray(pos + maskLen, pos + maskLen + payloadLen);
    if (masked) {
      const mask = buffer.subarray(pos, pos + 4);
      const unmasked = Buffer.alloc(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        unmasked[i] = payload[i] ^ mask[i % 4];
      }
      payload = unmasked;
    }

    onFrame(opcode, payload);
    offset = pos + maskLen + payloadLen;
  }
  return buffer.subarray(offset);
}

function attachChatWebSocket(httpServer) {
  httpServer.on('upgrade', (req, socket) => {
    try {
      const urlObj = new URL(req.url || '/', 'http://localhost');
      const pathname = urlObj.pathname.replace(/\/+$/, '');
      if (pathname !== '/api/v1/chat/ws' && pathname !== '/chat/ws') {
        return;
      }

      const token = String(urlObj.searchParams.get('token') || '').trim();
      if (!token) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      let decoded;
      try {
        decoded = jwt.verify(
          token,
          process.env.JWT_SECRET || 'lena_promoters_jwt_secret_key_2026_super_secure'
        );
      } catch (_) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      const wsKey = req.headers['sec-websocket-key'];
      if (!wsKey) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }

      const acceptKey = crypto
        .createHash('sha1')
        .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');

      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey}\r\n` +
        '\r\n'
      );

      const staffId = decoded.id;
      const staffName = decoded.fullName || decoded.name || '';
      addClient(staffId, socket);
      sendWsJson(socket, { type: 'hello', me: String(staffId) });
      flushBufferedCallSignals(staffId, socket);

      const pingTimer = setInterval(() => {
        if (socket.destroyed || !socket.writable) {
          clearInterval(pingTimer);
          return;
        }
        try {
          socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
        } catch (_) {}
      }, 25000);

      let rxBuf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        rxBuf = decodeWsFrames(rxBuf, (opcode, payload) => {
          if (opcode === 0x8) {
            try { socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch (_) {}
            socket.end();
          } else if (opcode === 0x9) {
            try { socket.write(encodeWsFrame(0xA, payload)); } catch (_) {}
          } else if (opcode === 0x1) {
            try {
              const parsed = JSON.parse(payload.toString('utf8'));
              if (parsed && parsed.type === 'call.signal') {
                handleCallSignal(socket, staffId, staffName, parsed);
              }
            } catch (_) {}
          }
        });
      });

      const cleanup = () => {
        clearInterval(pingTimer);
        removeClient(staffId, socket);
      };
      socket.on('close', cleanup);
      socket.on('error', cleanup);
    } catch (_) {
      try { socket.destroy(); } catch (__) {}
    }
  });
}

module.exports = {
  attachChatWebSocket,
  broadcastToStaffIds,
  hasActiveChatConnection,
};
