// The release check's stand-in for a service behind a published port (src/sandbox/release-check.ts). It is started with the same
// preload T3 runs with (src/ades/t3/forwarded-host.cjs) and answers every request with the headers the provider's edge sent and the
// host and scheme the service sees once the preload has run: the URL a DPoP proof is checked against.
"use strict";

const http = require("node:http");

const port = Number(process.argv[2]);
const NAMES = ["host", "x-forwarded-host", "x-original-host", "forwarded", "x-forwarded-proto"];

// Wraps the preload's own wrapper, so it sees each request's headers before the preload changes them.
let sent = null;
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, ...rest) {
  if (event === "request" && req && req.headers) {
    sent = {};
    for (const name of NAMES) if (req.headers[name] !== undefined) sent[name] = String(req.headers[name]);
  }
  return emit.call(this, event, req, ...rest);
};

http
  .createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ sent, host: req.headers.host ?? null, proto: req.headers["x-forwarded-proto"] ?? null }));
  })
  .listen(port, "0.0.0.0");
