import fs from "node:fs";
import readline from "node:readline";
import { spawnCommand } from "../../lib/process.mjs";

const manifest = JSON.parse(fs.readFileSync(new URL("../../../.claude-plugin/plugin.json", import.meta.url), "utf8"));

/** An error reply from agy. Lost connections reject with a plain Error. */
export class AcpError extends Error {
  constructor({ code, message, data }) {
    super(data === undefined ? message : message + "\n" + JSON.stringify(data));
    this.code = code;
  }
}

/** One `agy acp` process: newline-delimited JSON-RPC over stdio, in both directions. */
export class AcpClient {
  /**
   * @param {string[]} args
   * @param {{ cwd: string, env: Record<string, string> }} options
   * @param {{
   *   onMessage(message: any): void,
   *   onUpdate(update: any): void,
   *   onRequest(message: any): { result: unknown } | { error: { code: number, message: string } }
   * }} handlers
   */
  constructor(args, { cwd, env }, handlers) {
    this.handlers = handlers;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    /** @type {Error | null} */
    this.failure = null;
    // agy is a native executable on every platform. A shell on Windows would
    // split --add-dir paths at spaces.
    this.proc = spawnCommand("agy", ["acp", ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: false });
    this.closed = new Promise(resolve => {
      this.proc.on("error", error => { this.fail(error); resolve(); });
      // "close" follows the last output. "exit" can precede it.
      this.proc.on("close", (code, signal) => {
        this.fail(new Error(`agy acp exited (${signal ?? code}).`));
        resolve();
      });
    });
    // A failed write means agy is going away. "close" reports how, after any
    // output still in the pipe has been read.
    this.proc.stdin.on("error", () => {});
    this.proc.stderr.setEncoding("utf8").on("data", chunk => { this.stderr = (this.stderr + chunk).slice(-4096); });
    readline.createInterface({ input: this.proc.stdout }).on("line", line => this.receive(line));
  }

  receive(line) {
    // The turn already misses a message. What follows would pass for a whole one.
    if (this.failure) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.fail(new Error("agy acp sent a line that is not JSON: " + line));
      return;
    }
    try {
      this.dispatch(message);
    } catch (error) {
      const type = message?.params?.update?.sessionUpdate ?? message?.method ?? "reply";
      this.fail(new Error(`oz could not process a ${type} message from agy acp: ${error.message}`));
    }
  }

  dispatch(message) {
    this.handlers.onMessage(message);
    if (message.method === "session/update") this.handlers.onUpdate(message.params.update);
    else if (message.method && message.id !== undefined) {
      const reply = { id: message.id, ...this.handlers.onRequest(message) };
      this.handlers.onMessage(reply);
      this.send(reply);
    } else if (!message.method) {
      const request = this.pending.get(message.id);
      if (message.error) request?.reject(new AcpError(message.error));
      else request?.resolve(message.result);
      // Last, so that a reply oz cannot read leaves the request for fail() to reject.
      this.pending.delete(message.id);
    }
  }

  fail(error) {
    this.failure ??= error;
    for (const { reject } of this.pending.values()) reject(this.failure);
    this.pending.clear();
  }

  send(message) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  request(method, params) {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  /** Waits for a promise that never rejects, but no longer than the connection lasts. */
  waitFor(promise) {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.pending.set(promise, { resolve, reject });
      void promise.then(resolve);
    });
  }

  initialize() {
    return this.request("initialize", {
      protocolVersion: 1,
      // Without it agy writes a question as text and ends the turn.
      clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: "oz", version: manifest.version }
    });
  }

  /** Kills agy if it is still running after ms. */
  killAfter(ms) {
    const timer = setTimeout(() => this.proc.kill("SIGKILL"), ms);
    void this.closed.then(() => clearTimeout(timer));
  }

  /** Closing stdin asks agy to exit. */
  close() {
    this.proc.stdin.end();
    return this.closed;
  }
}
