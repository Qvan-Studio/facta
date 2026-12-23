"use strict";

/*
 * Preloaded into every Node process of the install E2E run through NODE_OPTIONS=--require. It throws
 * on any connection, name lookup or datagram that is not loopback, a Unix socket or a named pipe.
 *
 * $NETGUARD_LOG gets one line per blocked attempt, and $NETGUARD_LOG.loaded one line per process
 * that loaded the guard: an empty first file proves nothing without the second.
 *
 * Not covered: programs that are not Node (git), native addons with their own sockets, and the
 * dns.resolve* functions.
 */

const { appendFileSync } = require("node:fs");
const dgram = require("node:dgram");
const dns = require("node:dns");
const net = require("node:net");

const LOG = process.env.NETGUARD_LOG;
const BLOCKED_CODE = "ENETGUARD";

if (LOG) appendFileSync(`${LOG}.loaded`, `loaded ${process.pid} ${process.argv.slice(1).join(" ")}\n`);

/** No host means localhost. */
function isLoopback(host) {
  if (host === undefined || host === null || host === "") return true;
  const name = String(host).toLowerCase();
  if (name === "localhost" || name === "::1") return true;
  const ipv4 = name.startsWith("::ffff:") ? name.slice("::ffff:".length) : name;
  return net.isIPv4(ipv4) && ipv4.startsWith("127.");
}

/** Records the destination only: never a path, a query or a payload. */
function block(api, destination) {
  if (LOG) appendFileSync(LOG, `blocked ${process.pid} ${api} ${destination}\n`);
  return Object.assign(new Error(`netguard: ${api} to ${destination} is blocked`), { code: BLOCKED_CODE });
}

const isPortText = (text) => text.trim() !== "" && Number(text) >= 0;

/** The host `socket.connect` was asked for, or null for a Unix socket or named pipe path. */
function connectHost(args) {
  // net.connect passes its arguments on as one array.
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  if (typeof first === "object" && first !== null) return first.path ? null : { host: first.host };
  if (typeof first === "string" && !isPortText(first)) return null;
  return { host: typeof second === "string" ? second : undefined };
}

const socketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connect(...args) {
  const target = connectHost(args);
  if (target !== null && !isLoopback(target.host)) throw block("connect", target.host);
  return socketConnect.apply(this, args);
};

/** A lookup of an unspecified address asks no server: it is how a server or datagram socket binds. */
const isLocalName = (name) => isLoopback(name) || name === "0.0.0.0" || name === "::";

/** `patched` keeps the symbols util.promisify reads from the original. */
function keepSymbols(patched, original) {
  for (const symbol of Object.getOwnPropertySymbols(original)) patched[symbol] = original[symbol];
  return patched;
}

const lookup = dns.lookup;
dns.lookup = keepSymbols(function guardedLookup(hostname, ...rest) {
  if (!isLocalName(hostname)) throw block("dns.lookup", hostname);
  return lookup.call(this, hostname, ...rest);
}, lookup);

const promisedLookup = dns.promises.lookup;
dns.promises.lookup = async function guardedPromisedLookup(hostname, ...rest) {
  if (!isLocalName(hostname)) throw block("dns.promises.lookup", hostname);
  return promisedLookup.call(this, hostname, ...rest);
};

/** `send(msg[, offset, length][, port][, address][, callback])`: the address is the first string. */
const socketSend = dgram.Socket.prototype.send;
dgram.Socket.prototype.send = function send(message, ...rest) {
  const address = rest.find((arg) => typeof arg === "string");
  if (!isLoopback(address)) throw block("dgram.send", address);
  return socketSend.call(this, message, ...rest);
};

/** A connected datagram socket sends with no address, so its peer is checked here. */
const datagramConnect = dgram.Socket.prototype.connect;
dgram.Socket.prototype.connect = function connect(port, address, ...rest) {
  if (typeof address === "string" && !isLoopback(address)) throw block("dgram.connect", address);
  return datagramConnect.call(this, port, address, ...rest);
};
