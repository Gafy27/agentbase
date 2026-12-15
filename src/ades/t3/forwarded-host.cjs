// Loaded into `t3 serve` through NODE_OPTIONS, exported by the service launcher (src/ades/core.ts), so
// both the systemd unit and the process loop load it.
//
// T3 checks a DPoP proof against the URL it believes a request was sent to: the Host header and the
// scheme from X-Forwarded-Proto. A request through the provider's published port does not say that URL
// the same way on every provider:
// - InstaBox's proxy sends `Host: 127.0.0.1:<port>` with the public host in X-Forwarded-Host.
// - E2B's sends the public host in Host, over plain HTTP, with no X-Forwarded-Proto.
// - Agent37's public port has a host of its own (a random slug), however its edge forwards it.
// So the published URL itself is the reference: the pairing flow writes it, as the provider returned it,
// to the file the launcher names in AGENTBASE_PUBLIC_URL_FILE, before it makes a pairing link. A request
// whose forwarded host (X-Forwarded-Host, else the RFC 7239 Forwarded host, else Host) is that URL's host
// gets that host in Host and that URL's scheme in X-Forwarded-Proto. Any other request is left as it is.
// Without this, a client that signs the public https address gets "request_mismatch", which the desktop
// app reports as an invalid environment credential.
"use strict";

const fs = require("node:fs");
const http = require("node:http");

const FILE = process.env.AGENTBASE_PUBLIC_URL_FILE;
delete process.env.AGENTBASE_PUBLIC_URL_FILE; // T3's children need it no more than they need this file

// T3's own children (terminals, agents, the user's dev servers) must not load this file.
function dropOwnOption() {
  const options = process.env.NODE_OPTIONS;
  if (options === undefined) return;
  const own = (o) => {
    if (!o.startsWith("--require=")) return false;
    try {
      return fs.realpathSync(o.slice("--require=".length)) === __filename;
    } catch {
      return false;
    }
  };
  const kept = options.split(/\s+/).filter((o) => o !== "" && !own(o));
  if (kept.length > 0) process.env.NODE_OPTIONS = kept.join(" ");
  else delete process.env.NODE_OPTIONS;
}

// The published address: { host, proto }, or null before the pairing flow wrote one (or when it is not a
// URL). The file is read again only when it changes: the flow replaces it by a rename, so a new address
// is a new inode, and a new port or a new sandbox takes effect without a restart.
let seen = null;
let published = null;
function publicAddress() {
  if (FILE === undefined) return null;
  let stat;
  try {
    stat = fs.statSync(FILE);
  } catch {
    seen = null;
    published = null;
    return null;
  }
  const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  if (key === seen) return published;
  seen = key;
  try {
    const url = new URL(fs.readFileSync(FILE, "utf8").trim());
    published = url.protocol === "https:" || url.protocol === "http:" ? { host: url.host.toLowerCase(), proto: url.protocol.slice(0, -1) } : null;
  } catch {
    published = null;
  }
  return published;
}

// The first value of a header that a proxy may have sent more than once or as a list.
function first(value) {
  if (Array.isArray(value)) value = value[0];
  if (typeof value !== "string") return null;
  const head = value.split(",")[0].trim();
  return head === "" ? null : head;
}

// The host the client sent the request to, as the proxy in front reports it.
function requestedHost(headers) {
  const forwardedHost = first(headers["x-forwarded-host"]);
  if (forwardedHost !== null) return forwardedHost.toLowerCase();
  const forwarded = first(headers.forwarded);
  if (forwarded !== null) {
    const m = /(?:^|;)\s*host="?([^";]+)"?/i.exec(forwarded);
    if (m !== null) return m[1].toLowerCase();
  }
  return typeof headers.host === "string" ? headers.host.toLowerCase() : null;
}

// Sets a header in both the parsed headers and the raw list (the raw list is what
// Node's own parsing leaves for later readers, T3 included).
function setHeader(req, name, value) {
  req.headers[name] = value;
  const raw = req.rawHeaders;
  let found = false;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (raw[i].toLowerCase() === name) {
      raw[i + 1] = value;
      found = true;
    }
  }
  if (!found) raw.push(name, value);
}

// A request from outside the sandbox (not loopback) for another host is said once per host in the
// service log, so a proxy that reports the host some other way shows up there, not only as a failed pairing.
const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;
const reported = new Set();
function report(req, host, address) {
  const peer = req.socket && req.socket.remoteAddress;
  if (typeof peer !== "string" || LOOPBACK.test(peer) || reported.has(host) || reported.size >= 8) return;
  reported.add(host);
  console.error(`agentbase: a request from ${peer} names the host ${host}, not the published ${address.host}; it is left as it is`);
}

function fix(req) {
  const address = publicAddress();
  if (address === null) return;
  const host = requestedHost(req.headers);
  if (host !== address.host) {
    report(req, String(host), address);
    return;
  }
  setHeader(req, "host", address.host);
  setHeader(req, "x-forwarded-proto", address.proto);
}

dropOwnOption();

const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, ...rest) {
  if ((event === "request" || event === "upgrade") && req && req.headers) {
    try {
      fix(req);
    } catch {
      // Never stop a request: without the fix it is only the old behavior.
    }
  }
  return emit.call(this, event, req, ...rest);
};
