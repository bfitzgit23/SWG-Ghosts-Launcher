#!/usr/bin/env node
'use strict';

// Regression test for the LoginClientToken wire format.  The live server only
// returns this packet after successful authentication, so the test uses a
// local UDP server and the real createLoginSession() implementation.
//
// Run with: npm run test:login-protocol

const assert = require('assert');
const dgram = require('dgram');
const path = require('path');
const { createLoginSession } = require(path.join(__dirname, '..', 'login.js'));

const LOGIN_CLIENT_TOKEN = 2863830726;
const TOKEN = 'TESTTOKEN123';
const USERNAME = 'tester';
const ACCOUNT_ID = 42;
const STATION_ID = 7;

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
  for (const shift of [8, 16, 24]) crc = (crc >>> 8 & 16777215 ^ CRC_TABLE[(seed >>> shift ^ crc) & 255]) >>> 0;
  for (const byte of data) crc = (crc >>> 8 & 16777215 ^ CRC_TABLE[(byte ^ crc) & 255]) >>> 0;
  return ~crc >>> 0;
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

function dataPacket(payload, seed, sequence = 1) {
  const packet = Buffer.allocUnsafe(payload.length + 7);
  packet.writeUInt16LE(2304, 0);
  packet.writeUInt16BE(sequence, 2);
  payload.copy(packet, 4);
  packet[packet.length - 3] = 0;
  packet.writeUInt16BE(0, packet.length - 2);
  cryptSoePacket(packet, seed, false);
  const crc = generateSoeCrc(packet.subarray(0, -2), seed);
  packet.writeUInt16BE(crc & 65535, packet.length - 2);
  return packet;
}

function ascii(value) {
  const bytes = Buffer.from(value, 'ascii');
  const result = Buffer.allocUnsafe(bytes.length + 2);
  result.writeUInt16LE(bytes.length, 0);
  bytes.copy(result, 2);
  return result;
}

const header = Buffer.allocUnsafe(6);
header.writeUInt16LE(4, 0);
header.writeUInt32LE(LOGIN_CLIENT_TOKEN, 2);
const payload = Buffer.concat([
  header,
  (() => { const b = Buffer.allocUnsafe(4); b.writeUInt32LE(TOKEN.length + 4, 0); return b; })(),
  Buffer.from(TOKEN, 'ascii'),
  (() => { const b = Buffer.allocUnsafe(4); b.writeUInt32LE(ACCOUNT_ID, 0); return b; })(),
  (() => { const b = Buffer.allocUnsafe(4); b.writeUInt32LE(STATION_ID, 0); return b; })(),
  ascii(USERNAME)
]);

const server = dgram.createSocket('udp4');
let seed = null;

server.on('message', (message, remote) => {
  if (message.length === 14) {
    const connectionId = message.readUInt32LE(6);
    seed = 0x12345678;
    const reply = Buffer.alloc(17);
    reply.writeUInt16LE(512, 0);
    reply.writeUInt32LE(connectionId, 2);
    reply.writeUInt32BE(seed, 6);
    server.send(reply, remote.port, remote.address);
  } else if (seed !== null) {
    server.send(dataPacket(payload, seed), remote.port, remote.address);
  }
});

server.bind(0, '127.0.0.1', async () => {
  const { port } = server.address();
  let failure = null;
  try {
    const result = await createLoginSession(`127.0.0.1:${port}`, USERNAME, 'secret', 3000);
    assert.deepStrictEqual(result, {
      username: USERNAME,
      sessionId: TOKEN,
      accountId: ACCOUNT_ID,
      stationId: STATION_ID
    });
    console.log('ok   LoginClientToken parses session, account, station and username');
  } catch (error) {
    failure = error;
    console.log(`FAIL LoginClientToken regression: ${error.message}`);
  } finally {
    server.close(() => {
      if (failure) process.exitCode = 1;
    });
  }
});
