import { createServer } from "./server.ts";

const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 8787);

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error("PORT must be an integer between 0 and 65535");
  process.exit(1);
}

const server = createServer();

server.on("error", (err: Error & { code?: string }) => {
  if (err.code === "EADDRINUSE") {
    console.error(`port ${port} on ${host} is already in use — stop the other process or set PORT to a free port`);
  } else {
    console.error(`server error: ${err.message}`);
  }
  process.exit(1);
});

server.listen(port, host, () => {
  const shownHost = host.includes(":") ? `[${host}]` : host;
  console.log(`listening on http://${shownHost}:${port}`);
});
