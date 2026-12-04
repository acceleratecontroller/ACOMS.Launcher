'use strict';

// A small local TURN server (node-turn) for scripts/call-smoke.js, run as its
// own process so the smoke test can kill it outright to cut a relayed call,
// then start a fresh one. Developers only.
//   node scripts/turn-server.js <host> <port> <user> <password>

const Turn = require('node-turn');

const [host, port, user, pass] = process.argv.slice(2);
const server = new Turn({
  listeningPort: Number(port),
  listeningIps: [host],
  relayIps: [host],
  authMech: 'long-term',
  credentials: { [user]: pass },
  realm: 'acoms-smoke',
  debugLevel: 'OFF'
});
server.start();
console.log(`TURN listening on ${host}:${port}`);
