// Loaded into `t3 serve` through NODE_OPTIONS, exported by the service launcher (src/ades/core.ts), so
// both the systemd unit and the process loop load it.
//
// Two things T3 reads from a request decide the URL its DPoP check compares with the proof:
// - Host. The instabox port proxy sends a request to T3's published port 3774 with
//   `Host: 127.0.0.1:3774` and the public address in `X-Forwarded-Host`
//   (`3774-<sandbox id>.<domain>`). For such a request this puts the public host in Host.
// - The scheme, from X-Forwarded-Proto. The provider's public address is HTTPS, but the
//   sandbox is reached over plain HTTP behind the proxy (E2B). For a request whose host is
//   the public address this sets X-Forwarded-Proto to https.
// Without both, a client that signs the public https address gets "request_mismatch".
"use strict";

const fs = require("node:fs");
const http = require("node:http");

const PORT = 3774;
const LOCAL = `127.0.0.1:${PORT}`;
const PUBLIC = new RegExp(`^${PORT}-([a-z0-9]+)(\\.[a-z0-9-]+)+$`);
const IDENTITY = "/etc/instabox/identity";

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

// The label of this sandbox's public hosts (its id without "m_"); null when the
// sandbox has no identity stamp.
function ownLabel() {
  try {
    const id = fs.readFileSync(IDENTITY, "utf8").trim().toLowerCase();
    if (id === "") return null;
    return id.startsWith("m_") ? id.slice(2) : id;
  } catch {
    return null;
  }
}

let label = ownLabel();

// True when a host is this sandbox's public address (`3774-<id>.<domain>`).
function ownPublic(host) {
  const m = PUBLIC.exec(host);
  if (m === null) return false;
  if (label !== null && m[1] !== label) {
    // A clone gets a new identity: read it again before refusing.
    label = ownLabel();
    if (label !== null && m[1] !== label) return false;
  }
  return true;
}

// The public host of a request that came through the proxy to this port, else null.
function publicHost(headers) {
  if (headers.host !== LOCAL) return null;
  const forwarded = headers["x-forwarded-host"];
  if (typeof forwarded !== "string") return null;
  const host = forwarded.toLowerCase();
  return ownPublic(host) ? host : null;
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

function fix(req) {
  const host = publicHost(req.headers);
  if (host !== null) setHeader(req, "host", host);
  // The public address is always HTTPS, even though the sandbox is reached over plain HTTP
  // behind the provider's proxy. T3 takes the scheme from X-Forwarded-Proto (DPoP checks
  // the URL with it), so a request for the public host says https.
  const effective = host ?? (typeof req.headers.host === "string" ? req.headers.host.toLowerCase() : null);
  if (effective !== null && ownPublic(effective)) setHeader(req, "x-forwarded-proto", "https");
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
