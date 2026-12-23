#!/usr/bin/env node
// Modified for oz.
import net from "node:net";
import readline from "node:readline";
import { parseArgs } from "../../lib/args.mjs";
import { parseBrokerEndpoint } from "../../lib/broker-endpoint.mjs";
import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "./app-server.mjs";
import { claimBroker, codexVersion } from "./broker-lifecycle.mjs";
import { serverReply } from "./interactions.mjs";

const idleMs = Number(process.env.OZ_BROKER_IDLE_MS ?? 300000);

function send(socket, message) {
  if (socket.writable) socket.write(JSON.stringify(message) + "\n");
}

async function serve(cwd, endpoint, pidFile) {
  const session = claimBroker(cwd, endpoint, pidFile);
  if (!session) return;

  const sockets = new Set();
  const threads = new Map();
  const turns = new Map();
  const pending = new Map();
  const unloading = new Map();
  let nextId = 0;
  let reserved;
  let request;
  let timer;
  let stopping = false;
  const server = net.createServer(accept);
  const version = codexVersion(cwd);
  const upstream = await CodexAppServerClient.connect(cwd, { disableBroker: true });

  function idle() {
    clearTimeout(timer);
    if (!stopping && !sockets.size && !turns.size) {
      timer = setTimeout(() => shutdown(), idleMs);
    }
  }

  async function shutdown(reason = null) {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    server.close();
    session.close();
    if (reason) {
      for (const socket of sockets) send(socket, { method: "broker/runtimeExited", params: { reason } });
    }
    for (const socket of sockets) socket.destroySoon();
    await upstream.close();
  }

  async function interrupt(threadId, turnId) {
    // Stop routing immediately, but keep the broker busy until interrupted.
    turns.set(turnId, { threadId, socket: null });
    try {
      await upstream.request("turn/interrupt", { threadId, turnId });
    } catch (error) {
      // If the upstream cannot stop an abandoned turn, close it so the
      // agent cannot keep working without a client.
      if (!upstream.exitResolved && turns.has(turnId)) await shutdown(error.message);
    } finally {
      turns.delete(turnId);
      idle();
    }
  }

  function disconnect(socket) {
    if (!sockets.delete(socket) || stopping) return;
    if (reserved === socket) reserved = null;
    // A pending reply may still hand this client a thread or turn. In that
    // case receive() cleans up once it has arrived.
    if (request?.socket !== socket) abandon(socket);
    idle();
  }

  function abandon(socket) {
    const owned = [];
    for (const [id, owner] of threads) {
      if (owner.socket !== socket) continue;
      threads.delete(id);
      if (!owner.child) owned.push(id);
    }
    for (const [id, entry] of pending) {
      if (entry.socket !== socket) continue;
      pending.delete(id);
      upstream.sendMessage(serverReply(entry.message));
    }
    const interrupts = [];
    for (const [turnId, owner] of turns) {
      if (owner.socket === socket) interrupts.push(interrupt(owner.threadId, turnId));
    }
    // Codex keeps a thread and its MCP servers loaded while the broker is
    // subscribed. A failure changes nothing for the client, which is gone.
    const stopped = Promise.all(interrupts);
    for (const threadId of owned) {
      unloading.set(threadId, stopped
        .then(() => upstream.request("thread/unsubscribe", { threadId })).catch(() => {})
        .finally(() => unloading.delete(threadId)));
    }
  }

  function route(message) {
    if (stopping) return;
    const { method, params } = message;
    const thread = method === "thread/started" ? params.thread : null;
    const legacy = method === "execCommandApproval" || method === "applyPatchApproval";
    const threadId = legacy ? params.conversationId : thread?.id ?? params?.threadId;
    const turnId = legacy ? null : params?.turnId ?? params?.turn?.id;
    const parentId = thread?.parentThreadId ?? thread?.source?.subAgent?.thread_spawn?.parent_thread_id;
    const parent = threads.get(parentId);
    if (parent) threads.set(threadId, { socket: parent.socket, child: true });

    const owner = threads.get(threadId);
    if (method === "turn/started" && owner?.child) {
      turns.set(turnId, { threadId, socket: owner.socket });
    }
    // A supplied turn ID must match as well. Only thread-scoped events
    // (including MCP elicitation with a null turn) use thread ownership alone.
    const turn = turns.get(turnId);
    const matches = turn && (threadId == null || turn.threadId === threadId);
    const socket = turnId == null ? owner?.socket : matches && turn.socket;
    if (message.id !== undefined) {
      if (!socket) {
        upstream.sendMessage(serverReply(message));
        return;
      }
      const id = "broker-" + (++nextId);
      pending.set(id, { socket, message });
      send(socket, { ...message, id });
      return;
    }
    if (method === "turn/completed" && matches) {
      turns.delete(turnId);
      idle();
    }
    if (!socket) {
      // A detached review can announce its thread before review/start
      // returns the ID. Recheck ownership once the start reply arrives.
      request?.early?.push(message);
      return;
    }
    if (params.item?.type === "collabAgentToolCall") {
      // A subagent can also message the main thread, which stays the client's own.
      for (const id of params.item.receiverThreadIds) {
        if (!threads.has(id)) threads.set(id, { socket, child: true });
      }
    }
    send(socket, message);
  }

  // A response and its first events can arrive in the same stdout chunk.
  // Let the response's await continuation install ownership in wire order.
  upstream.setNotificationHandler(message => queueMicrotask(() => route(message)));
  upstream.serverRequestHandler = message => queueMicrotask(() => route(message));
  upstream.exitPromise.then(() => {
    if (!stopping) return shutdown([upstream.exitError.message, upstream.stderr].filter(Boolean).join("\n"));
  });

  async function receive(socket, message) {
    if (stopping || !sockets.has(socket)) return;
    const { method, id, params = {} } = message;
    if (id === undefined) return;
    if (!method) {
      const entry = pending.get(id);
      if (entry?.socket !== socket) return;
      pending.delete(id);
      upstream.sendMessage({ ...message, id: entry.message.id });
      return;
    }
    if (method === "initialize") return send(socket, { id, result: { userAgent: "oz-broker" } });
    // The previous client's unsubscribe must not land after this resume, or
    // the new client would never hear from the thread.
    if (method === "thread/resume") {
      await unloading.get(params.threadId);
      if (stopping || !sockets.has(socket)) return;
    }
    const interrupting = method === "turn/interrupt";
    // Once a thread is loaded, replaying the job on a direct server
    // would create a second writer. Reserve the whole connection.
    const busy = (reserved && reserved !== socket) || request || turns.size;
    if (!interrupting && busy) {
      send(socket, { id, error: { code: BROKER_BUSY_RPC_CODE, message: "Shared Codex broker is busy." } });
      return;
    }
    reserved ??= socket;
    if (method === "broker/shutdown") {
      send(socket, { id, result: {} });
      return shutdown();
    }
    if (!interrupting) {
      request = { socket, early: method.endsWith("/start") || method === "thread/resume" ? [] : null };
    }
    try {
      const result = await upstream.request(method, params);
      if (method === "thread/start" || method === "thread/resume") {
        threads.set(result.thread.id, { socket });
      }
      if (method === "turn/start" || method === "review/start") {
        const threadId = result.reviewThreadId ?? params.threadId;
        threads.set(threadId, { socket });
        // Route turn/completed even if the reply already reports a terminal
        // status. Without a client there is nothing to route or interrupt then.
        if (sockets.has(socket) || result.turn.status === "inProgress") turns.set(result.turn.id, { socket, threadId });
      }
      send(socket, { id, result });
    } catch (error) {
      if (!upstream.exitResolved) send(socket, { id, error: { code: error.rpcCode ?? -32000, message: error.message } });
    } finally {
      if (!interrupting) {
        const { early } = request;
        request = null;
        early?.forEach(route);
        if (!sockets.has(socket) && !stopping) abandon(socket);
      }
      idle();
    }
  }

  function accept(socket) {
    sockets.add(socket);
    clearTimeout(timer);
    const lines = readline.createInterface({ input: socket });
    lines.on("line", line => {
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        send(socket, { id: null, error: { code: -32700, message: error.message } });
        return;
      }
      void receive(socket, message);
    });
    lines.on("error", () => socket.destroy());
    socket.on("close", () => disconnect(socket));
  }

  process.on("SIGTERM", () => shutdown());
  process.on("SIGINT", () => shutdown());
  server.listen(parseBrokerEndpoint(endpoint).path, () => {
    session.publish(version);
    idle();
  });
}

const [command, ...argv] = process.argv.slice(2);
const { options } = parseArgs(argv, { valueOptions: ["endpoint", "cwd", "pid-file"] });
if (command !== "serve" || !options.endpoint || !options["pid-file"]) {
  throw new Error("Usage: app-server-broker.mjs serve --endpoint <value> [--cwd <path>] --pid-file <path>");
}
await serve(options.cwd ?? process.cwd(), options.endpoint, options["pid-file"]);
