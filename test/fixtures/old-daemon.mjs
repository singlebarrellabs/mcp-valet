import fs from "node:fs";
import net from "node:net";

const socketPath = process.env.OLD_SOCKET;
const protocol = Number(process.env.OLD_PROTOCOL ?? "0");
const exitOnShutdown = process.env.OLD_EXIT_ON_SHUTDOWN !== "0";
const ignoreTerm = process.env.OLD_IGNORE_TERM === "1";

if (ignoreTerm) process.on("SIGTERM", () => {});

try {
  fs.unlinkSync(socketPath);
} catch {
  /* no stale socket */
}

const sockets = new Set();
const server = net.createServer((socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  socket.setEncoding("utf8");
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const cut = buffer.indexOf("\n");
      if (cut < 0) break;
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      if (!line) continue;
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        continue;
      }
      if (request.op === "ping") {
        socket.write(
          JSON.stringify({
            id: request.id,
            result: { ok: true, protocol, version: "0.0.9", pid: process.pid },
          }) + "\n",
        );
      } else if (request.op === "shutdown" && exitOnShutdown) {
        socket.write(JSON.stringify({ id: request.id, result: { ok: true } }) + "\n");
        setTimeout(() => {
          for (const item of sockets) item.destroy();
          server.close(() => {
            try {
              fs.unlinkSync(socketPath);
            } catch {
              /* ignore */
            }
            process.exit(0);
          });
        }, 20);
      } else if (!ignoreTerm) {
        socket.write(
          JSON.stringify({
            id: request.id,
            error: { message: "unsupported operation", code: "OLD_UNSUPPORTED" },
          }) + "\n",
        );
      }
    }
  });
});

server.listen(socketPath, () => {
  process.stdout.write("READY\n");
});

setInterval(() => {}, 1000);
