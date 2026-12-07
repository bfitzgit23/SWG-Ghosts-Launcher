'use strict';

// SWGEmu login-server handshake.
//
// The game can be started with a login session instead of making the player
// type their account into the client again.  This is the same UDP login
// protocol the SWGEmu client uses: a session request, an account login packet
// and the LoginClientToken response.  The wire format comes from the
// open-source SWGEmu client/server; this module is maintained in this
// launcher.  No password is written to disk here; the caller stores it with
// Electron's safeStorage.

const dgram = require('dgram');
const zlib = require('zlib');
const crypto = require('crypto');

const LOGIN_CLIENT_ID = 1091772310;
const LOGIN_CLIENT_TOKEN = 2863830726;
const ERROR_MESSAGE = 3047946522;
const CLIENT_VERSION = '20050408-18:00';
const MAX_PACKET = 1500000;

function endpoint(value) {
  const match = String(value || '').match(/^([A-Za-z0-9.-]+):(\d{1,5})$/);
  const port = match ? Number(match[2]) : 0;
  if (!match || port < 1 || port > 65535) throw new Error('LOGIN_ENDPOINT_INVALID');
  return { host: match[1], port };
}

function ascii(value) {
  const bytes = Buffer.from(String(value), 'utf8');
  if (bytes.length > 65535) throw new Error('LOGIN_FIELD_TOO_LONG');
  const result = Buffer.allocUnsafe(bytes.length + 2);
  result.writeUInt16LE(bytes.length, 0);
  bytes.copy(result, 2);
  return result;
}

function accountVersion(username, password, clientVersion = CLIENT_VERSION) {
  const header = Buffer.allocUnsafe(6);
  header.writeUInt16LE(4, 0);
  header.writeUInt32LE(LOGIN_CLIENT_ID, 2);
  return Buffer.concat([header, ascii(username), ascii(password), ascii(clientVersion)]);
}

function crcTable() {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let value = i;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 3988292384 ^ value >>> 1 : value >>> 1;
    table[i] = value >>> 0;
  }
  return table;
}

const CRC_TABLE = crcTable();

function generateSoeCrc(data, seed) {
  let crc = (CRC_TABLE[~seed & 255] ^ 16777215) >>> 0;
  for (const shift of [8, 16, 24]) {
    const index = (seed >>> shift ^ crc) & 255;
    crc = (crc >>> 8 & 16777215 ^ CRC_TABLE[index]) >>> 0;
  }
  for (const byte of data) crc = (crc >>> 8 & 16777215 ^ CRC_TABLE[(byte ^ crc) & 255]) >>> 0;
  return ~crc >>> 0;
}

function appendCrc(packet, seed) {
  const crc = generateSoeCrc(packet.subarray(0, -2), seed);
  packet.writeUInt16BE(crc & 65535, packet.length - 2);
}

function cryptSoePacket(packet, seedValue, decrypt) {
  let seed = seedValue >>> 0;
  const offset = packet[0] === 0 ? 2 : 1;
  const cryptLength = packet.length - (packet[0] === 0 ? 4 : 3);
  let position = offset;
  for (let block = 0; block < Math.floor(cryptLength / 4); block++, position += 4) {
    const original = packet.readUInt32LE(position);
    packet.writeUInt32LE((original ^ seed) >>> 0, position);
    seed = decrypt ? original : packet.readUInt32LE(position);
  }
  for (let byte = 0; byte < cryptLength % 4; byte++, position++) packet[position] ^= seed & 255;
}

function validateCrc(packet, seed) {
  if (packet.length < 2) return false;
  return (generateSoeCrc(packet.subarray(0, -2), seed) & 65535) === packet.readUInt16BE(packet.length - 2);
}

function dataPacket(payload, seed, sequence = 0) {
  const packet = Buffer.allocUnsafe(payload.length + 7);
  packet.writeUInt16LE(2304, 0);
  packet.writeUInt16BE(sequence, 2);
  payload.copy(packet, 4);
  packet[packet.length - 3] = 0;
  packet.writeUInt16BE(0, packet.length - 2);
  cryptSoePacket(packet, seed, false);
  appendCrc(packet, seed);
  return packet;
}

function ackPacket(sequence, seed) {
  const packet = Buffer.alloc(7);
  packet.writeUInt16LE(5376, 0);
  packet.writeUInt16BE(sequence, 2);
  cryptSoePacket(packet, seed, false);
  appendCrc(packet, seed);
  return packet;
}

function splitMessages(payload) {
  if (payload.length < 2 || payload.readUInt16LE(0) !== 6400) return [payload];
  const result = [];
  let offset = 2;
  while (offset < payload.length) {
    let length = payload[offset++];
    if (length === 255) {
      if (offset + 2 > payload.length) break;
      length = payload.readUInt16BE(offset);
      offset += 2;
    }
    if (offset + length > payload.length) break;
    result.push(payload.subarray(offset, offset + length));
    offset += length;
  }
  return result;
}

function readAscii(buffer, cursor) {
  if (cursor.value + 2 > buffer.length) throw new Error('LOGIN_RESPONSE_MALFORMED');
  const length = buffer.readUInt16LE(cursor.value);
  cursor.value += 2;
  if (cursor.value + length > buffer.length) throw new Error('LOGIN_RESPONSE_MALFORMED');
  const result = buffer.toString('utf8', cursor.value, cursor.value + length);
  cursor.value += length;
  return result;
}

function parseApplication(message) {
  if (message.length < 6) return undefined;
  const opcode = message.readUInt16LE(0);
  // SWGEmu's ErrorMessage is opcode 3; LoginClientToken is opcode 4.
  if (opcode !== 3 && opcode !== 4) return undefined;
  const hash = message.readUInt32LE(2);
  const cursor = { value: 6 };

  if (hash === ERROR_MESSAGE) {
    const type = readAscii(message, cursor);
    const detail = readAscii(message, cursor);
    throw new Error(`LOGIN_REJECTED:${type}:${detail}`);
  }

  if (opcode !== 4 || hash !== LOGIN_CLIENT_TOKEN || cursor.value + 4 > message.length) return undefined;

  const tokenPlusAccount = message.readUInt32LE(cursor.value);
  cursor.value += 4;
  const tokenLength = tokenPlusAccount - 4;
  if (tokenLength < 1 || tokenLength > 256 || cursor.value + tokenLength + 8 > message.length) {
    throw new Error('LOGIN_TOKEN_MALFORMED');
  }

  const sessionId = message.toString('ascii', cursor.value, cursor.value + tokenLength);
  cursor.value += tokenLength;
  // LoginClientToken: session length, session id, account id, station id,
  // then the station account name.  The old code skipped the station id and
  // four bytes of the name, so a successful login failed as malformed.
  if (cursor.value + 8 > message.length) throw new Error('LOGIN_RESPONSE_MALFORMED');
  const accountId = message.readUInt32LE(cursor.value);
  cursor.value += 4;
  const stationId = message.readUInt32LE(cursor.value);
  cursor.value += 4;
  const username = readAscii(message, cursor);

  if (!/^[\x21-\x7e]+$/.test(sessionId)) throw new Error('LOGIN_TOKEN_MALFORMED');
  return { username, sessionId, accountId, stationId };
}

function receiveQueue(socket) {
  const queued = [];
  let bytes = 0;
  let failure;
  let pending;

  const fail = (error) => {
    failure = error;
    if (pending) {
      const next = pending;
      pending = undefined;
      next.reject(error);
    }
  };

  const onMessage = (message) => {
    if (failure) return;
    if (pending) {
      const next = pending;
      pending = undefined;
      next.resolve(Buffer.from(message));
      return;
    }
    if (bytes + message.length > MAX_PACKET * 2 || queued.length >= 2048) {
      fail(new Error('LOGIN_RESPONSE_TOO_LARGE'));
      return;
    }
    queued.push(Buffer.from(message));
    bytes += message.length;
  };

  const onError = () => fail(new Error('LOGIN_SERVER_UNAVAILABLE'));
  socket.on('message', onMessage);
  socket.on('error', onError);

  return {
    read(timeoutMs) {
      if (failure) return Promise.reject(failure);
      const next = queued.shift();
      if (next) {
        bytes -= next.length;
        return Promise.resolve(next);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending = undefined;
          reject(new Error('LOGIN_SERVER_TIMEOUT'));
        }, timeoutMs);
        pending = {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          }
        };
      });
    },
    close() {
      socket.off('message', onMessage);
      socket.off('error', onError);
      queued.length = 0;
    }
  };
}

function send(socket, packet, host, port) {
  return new Promise((resolve, reject) => {
    socket.send(packet, port, host, (error) => {
      if (error) reject(new Error('LOGIN_SERVER_UNAVAILABLE'));
      else resolve();
    });
  });
}

/**
 * Sign in to an SWGEmu login server and return
 * { username, sessionId, accountId, stationId }.
 * Throws a short code-style error; callers convert it to a user-facing message.
 */
async function createLoginSession(server, username, password, timeoutMs = 10000, clientVersion = CLIENT_VERSION) {
  const { host, port } = endpoint(server);
  const socket = dgram.createSocket('udp4');
  const inbox = receiveQueue(socket);
  const connectionId = crypto.randomBytes(4).readUInt32LE();
  let seed = 0;
  const fragments = [];
  let fragmentSize = 0;
  let credentials = null;

  try {
    // Use an unconnected UDP socket. Some Windows network stacks drop the
    // server's reply on a connected dgram socket even though the same packet
    // is delivered to an unconnected one.
    await new Promise((resolve, reject) => {
      const onError = () => reject(new Error('LOGIN_SERVER_UNAVAILABLE'));
      socket.once('error', onError);
      socket.bind(0, '0.0.0.0', () => {
        socket.off('error', onError);
        resolve();
      });
    });

    const request = Buffer.alloc(14);
    request.writeUInt16LE(256, 0);
    request.writeUInt16LE(0, 2);
    request.writeUInt16BE(2, 4);
    request.writeUInt32LE(connectionId, 6);
    request.writeUInt32BE(496, 10);
    await send(socket, request, host, port);

    const response = await inbox.read(timeoutMs);
    if (response.length !== 17 || response.readUInt16LE(0) !== 512 || response.readUInt32LE(2) !== connectionId) {
      throw new Error('LOGIN_HANDSHAKE_INVALID');
    }

    seed = response.readUInt32BE(6);
    credentials = accountVersion(username, password, clientVersion);
    const loginPacket = dataPacket(credentials, seed);
    credentials.fill(0);
    credentials = null;
    await send(socket, loginPacket, host, port);

    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const packet = await inbox.read(Math.max(1, deadline - Date.now()));
      if (!validateCrc(packet, seed)) continue;

      const opcode = packet.readUInt16LE(0);
      if (opcode !== 2304 && opcode !== 3328) continue;

      cryptSoePacket(packet, seed, true);
      if (packet.length < 7) continue;

      const sequence = packet.readUInt16BE(2);
      await send(socket, ackPacket(sequence, seed), host, port);

      let payload = packet.subarray(4, -3);
      if (packet[packet.length - 3] === 1) {
        // Bound the decompression: the packet comes from the network, so an
        // unbounded inflate would let a malicious server exhaust memory.
        try {
          payload = zlib.inflateSync(payload, { maxOutputLength: MAX_PACKET });
        } catch (_) {
          throw new Error('LOGIN_RESPONSE_MALFORMED');
        }
      }

      if (opcode === 3328) {
        if (fragments.length === 0) {
          if (payload.length < 4) continue;
          fragmentSize = payload.readUInt32BE(0);
          if (fragmentSize < 1 || fragmentSize > MAX_PACKET) throw new Error('LOGIN_RESPONSE_MALFORMED');
          payload = payload.subarray(4);
        }
        fragments.push(payload);
        const length = fragments.reduce((sum, part) => sum + part.length, 0);
        if (length < fragmentSize) continue;
        payload = Buffer.concat(fragments, length).subarray(0, fragmentSize);
        fragments.length = 0;
        fragmentSize = 0;
      }

      for (const message of splitMessages(payload)) {
        const result = parseApplication(message);
        if (result) return result;
      }
    }

    throw new Error('LOGIN_SERVER_TIMEOUT');
  } finally {
    // Do not keep the password or packet buffer alive longer than needed.
    password = '';
    if (credentials) credentials.fill(0);
    if (seed) {
      const disconnect = Buffer.alloc(11);
      disconnect.writeUInt16LE(1280, 0);
      disconnect.writeUInt32LE(connectionId, 2);
      disconnect.writeUInt16LE(1536, 6);
      cryptSoePacket(disconnect, seed, false);
      appendCrc(disconnect, seed);
      await send(socket, disconnect, host, port).catch(() => undefined);
    }
    inbox.close();
    try { socket.close(); } catch (_) {}
  }
}

module.exports = { createLoginSession, endpoint };
