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
// for that URL's host gets that host in Host and that URL's scheme in X-Forwarded-Proto. A request is for
// it when any header a proxy names the host in (X-Forwarded-Host, the RFC 7239 Forwarded host,
// X-Original-Host, Host) is that host, the scheme's own port aside, or when its DPoP proof was signed for
// it: some edges forward through a hop that keeps none of the public host. Any other request is left as it is.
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

// A host as a URL would write it for the published scheme: lower case, no trailing dot, and no port when the port is the scheme's
// own (an edge may say `host:443`, which the client's URL never does).
function sameHost(candidate, address) {
  if (typeof candidate !== "string" || candidate === "") return false;
  let host = candidate.trim().toLowerCase().replace(/\.(?=:\d+$|$)/, "");
  const port = address.proto === "https" ? ":443" : ":80";
  if (host.endsWith(port)) host = host.slice(0, -port.length);
  return host === address.host;
}

// Every place a proxy may name the host the client sent the request to: X-Forwarded-Host, the RFC 7239 Forwarded host, X-Original-Host,
// and Host itself. Proxies differ in which they set and in what they leave in the others, so a match in any one is the request.
function namedHosts(headers) {
  const hosts = [first(headers["x-forwarded-host"]), first(headers["x-original-host"]), headers.host];
  const forwarded = first(headers.forwarded);
  if (forwarded !== null) {
    const m = /(?:^|;)\s*host="?([^";]+)"?/i.exec(forwarded);
    if (m !== null) hosts.push(m[1]);
  }
  return hosts.filter((h) => typeof h === "string" && h !== "");
}

// The host of the URL a DPoP proof was signed for (its htu claim), or null. The proof is in the DPoP header, or, on a WebSocket
// upgrade, in the `dpop` query parameter. This reads the claim only to tell which address the client used; T3 verifies the proof.
function proofHost(req) {
  let proof = first(req.headers.dpop);
  if (proof === null && typeof req.url === "string" && req.url.includes("dpop=")) {
    try {
      proof = new URL(req.url, "http://localhost").searchParams.get("dpop");
    } catch {
      proof = null;
    }
  }
  if (typeof proof !== "string") return null;
  const parts = proof.split(".");
  if (parts.length !== 3) return null;
  try {
    const htu = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")).htu;
    return typeof htu === "string" ? new URL(htu).host.toLowerCase() : null;
  } catch {
    return null;
  }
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

// A request that names another host is said once per host in the service log, with the headers that name it, when it came from
// outside the sandbox or carries a DPoP proof (the request that fails pairing, whichever hop it came through). So a proxy that reports
// the host some other way shows up there, not only as a failed pairing.
const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;
const reported = new Set();
function report(req, address, signed) {
  const peer = req.socket && req.socket.remoteAddress;
  const outside = typeof peer === "string" && !LOOPBACK.test(peer);
  if (!outside && signed === null) return;
  const shape = ["host", "x-forwarded-host", "x-original-host", "forwarded", "x-forwarded-proto"]
    .filter((h) => req.headers[h] !== undefined)
    .map((h) => `${h}=${JSON.stringify(String(req.headers[h]))}`)
    .join(" ");
  const key = `${shape} ${signed}`;
  if (reported.has(key) || reported.size >= 8) return;
  reported.add(key);
  const proof = signed === null ? "" : `, and a DPoP proof signed for ${signed}`;
  console.error(`agentbase: a request from ${peer} with ${shape || "no host headers"}${proof} does not name the published ${address.host}; it is left as it is`);
}

function fix(req) {
  const address = publicAddress();
  if (address === null) return;
  const signed = proofHost(req);
  // A proof signed for the published address is a client that sent this request there, however the hops in between wrote the host.
  if (!namedHosts(req.headers).some((h) => sameHost(h, address)) && !sameHost(signed, address)) {
    report(req, address, signed);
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
