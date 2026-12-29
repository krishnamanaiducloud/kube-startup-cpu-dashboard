"use strict";

const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const { X509Certificate } = require("node:crypto");

// Docker starts this process separately, so inspect the exec'd entrypoint
// (or the component argument retained by docker --init).
const args = fs.readFileSync("/proc/1/cmdline", "utf8").split("\0");
const ingester = args.includes("/usr/local/bin/log-ingester") || args.includes("ingester");
if (!ingester && !args.includes("/opt/app/cmd/dashboard/server.js") && !args.includes("dashboard")) {
  process.exit(1);
}

const env = process.env;
const tls = ingester && !/^(0|false|no)$/i.test((env.TLS_ENABLED || "").trim());
const options = {
  host: "127.0.0.1",
  port: ingester ? env.TLS_PORT || 8443 : env.PORT || 8080,
  path: ingester ? "/readyz" : "/health/ready",
  signal: AbortSignal.timeout(3000),
};
if (tls) {
  // A Service certificate need not have a loopback SAN. Trust the exact
  // mounted leaf and retain TLS chain and expiration checks.
  const leaf = new X509Certificate(fs.readFileSync(`${env.TLS_CERT_DIR || "/certs"}/tls.crt`));
  options.ca = leaf.toString();
  options.allowPartialTrustChain = true;
  options.checkServerIdentity = (_, cert) =>
    leaf.raw.equals(cert.raw) ? undefined : new Error("Unexpected health server certificate");
}

(tls ? https : http).get(options, (response) => {
  process.exit(response.statusCode === 200 ? 0 : 1);
}).on("error", () => process.exit(1));
