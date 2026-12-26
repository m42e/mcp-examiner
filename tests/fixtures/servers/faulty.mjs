// A server that misbehaves on request. Usage:
//   node faulty.mjs stdio
//   node faulty.mjs http   (prints its port)
//   node faulty.mjs sse    (the older HTTP + SSE at /sse, prints its port)
import http from "node:http";
import readline from "node:readline";

const tools = ["echo", "hang", "slow-progress", "cancelled", "crash", "fails", "token"].map((name) => ({
  name,
  inputSchema: { type: "object", properties: {} },
}));
const cancelled = [];

if (process.env.CRASH) {
  console.error(`\x1b[31mFATAL\x1b[0m: ${process.env.CRASH}`);
  process.exit(3);
}
if (process.env.GREETING) console.error(process.env.GREETING);

// Calls `send` with every message that answers `message`.
function handle(message, send) {
  const { id, method, params } = message;
  const reply = (result) => send({ jsonrpc: "2.0", id, result });
  const text = (value) => reply({ content: [{ type: "text", text: value }], isError: false });
  if (method === "notifications/cancelled") cancelled.push(params.requestId);
  if (id === undefined) return;
  if (method === "initialize") {
    reply({
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "faulty", version: "1.0.0" },
    });
  } else if (method === "tools/list") {
    if (process.env.HANG_LIST) return;
    reply({ tools });
  } else if (method === "tools/call" && params.name === "echo") {
    text("ok");
  } else if (method === "tools/call" && params.name === "cancelled") {
    text(String(cancelled.length));
  } else if (method === "tools/call" && params.name === "slow-progress") {
    const progressToken = params._meta?.progressToken;
    let progress = 0;
    const timer = setInterval(() => {
      progress += 1;
      if (progress < 6) {
        send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress } });
      } else {
        clearInterval(timer);
        text("done");
      }
    }, 150);
  } else if (method === "tools/call" && params.name === "fails") {
    reply({ content: [{ type: "text", text: "disk full" }], isError: true });
  } else if (method === "tools/call" && params.name === "token") {
    reply({ content: [{ type: "text", text: "page" }], structuredContent: { pageToken: "abc123" } });
  } else if (method === "tools/call" && params.name === "crash") {
    console.error("out of cheese");
    process.exit(4);
  } else if (method === "tools/call") {
    // "hang" never answers.
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } });
  }
}

if (process.argv[2] === "http") {
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.method !== "POST") return response.writeHead(405).end();
      const message = JSON.parse(body);
      handle(message, (answer) => {
        response.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "faulty" });
        response.end(JSON.stringify(answer));
      });
      if (message.id === undefined) response.writeHead(202).end();
    });
  });
  server.listen(0, "127.0.0.1", () => console.log(server.address().port));
} else if (process.argv[2] === "sse") {
  let events;
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const { pathname } = new URL(request.url, "http://localhost");
      if (pathname === "/sse" && request.method === "GET") {
        events = response.writeHead(200, { "Content-Type": "text/event-stream" });
        events.write(": welcome\n\n");
        if (process.env.ENDPOINT !== "") {
          events.write(`event: endpoint\ndata: ${process.env.ENDPOINT ?? "/message?session=1"}\n\n`);
        }
      } else if (pathname === "/message" && request.method === "POST") {
        if (process.env.EXPIRED) return response.writeHead(404).end("no such session");
        // Some servers use 200 and a text instead of 202.
        response.writeHead(200, { "Content-Type": "text/plain" }).end("Accepted");
        handle(JSON.parse(body), (answer) => events.write(`event: message\ndata: ${JSON.stringify(answer)}\n\n`));
      } else {
        response.writeHead(pathname === "/sse" ? 405 : 404).end();
      }
    });
  });
  server.listen(0, "127.0.0.1", () => console.log(server.address().port));
} else {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    handle(JSON.parse(line), (answer) => process.stdout.write(`${JSON.stringify(answer)}\n`));
  });
}
