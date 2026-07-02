import { spawn, ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";

type Json = any;

interface Pending {
  resolve: (v: Json) => void;
  reject: (e: Error) => void;
}

export interface Location {
  uri: string;
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
}

export interface SymbolInfo {
  name: string;
  kind: number;
  containerName?: string;
  location: Location;
}

/**
 * Minimal LSP client that owns a long-lived clangd subprocess.
 * Speaks JSON-RPC over stdio with Content-Length framing.
 */
export class Clangd {
  private proc: ChildProcessWithoutNullStreams;
  private buf = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private opened = new Set<string>();
  private ready: Promise<void>;

  constructor(
    private root: string,
    clangdBin = process.env.CLANGD ?? "clangd",
    extraArgs: string[] = [],
  ) {
    const args = [
      "--background-index",
      `--compile-commands-dir=${root}`,
      "--log=error",
      "--pch-storage=memory",
      ...extraArgs,
    ];
    this.proc = spawn(clangdBin, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.on("data", (d: Buffer) => this.onData(d));
    this.proc.stderr.on("data", (d: Buffer) =>
      process.stderr.write(`[clangd] ${d}`),
    );
    this.proc.on("exit", (code) => {
      const err = new Error(`clangd exited (${code})`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    });
    this.ready = this.initialize();
  }

  private onData(chunk: Buffer) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const headerEnd = this.buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const header = this.buf.subarray(0, headerEnd).toString("ascii");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) {
        // desync; drop the malformed header
        this.buf = this.buf.subarray(headerEnd + 4);
        continue;
      }
      const len = parseInt(m[1], 10);
      const bodyStart = headerEnd + 4;
      if (this.buf.length < bodyStart + len) return; // wait for more
      const body = this.buf.subarray(bodyStart, bodyStart + len).toString("utf8");
      this.buf = this.buf.subarray(bodyStart + len);
      this.dispatch(JSON.parse(body));
    }
  }

  private dispatch(msg: Json) {
    if (typeof msg.id === "number" && (msg.result !== undefined || msg.error)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message ?? "LSP error"));
      else p.resolve(msg.result);
      return;
    }
    // server->client request (e.g. workspace/configuration): answer minimally
    if (typeof msg.id === "number" && msg.method) {
      this.write({ jsonrpc: "2.0", id: msg.id, result: null });
    }
    // notifications (publishDiagnostics, window/logMessage): ignore
  }

  private write(msg: Json) {
    const body = Buffer.from(JSON.stringify(msg), "utf8");
    this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.proc.stdin.write(body);
  }

  private request(method: string, params: Json, timeoutMs = 20000): Promise<Json> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id))
          reject(new Error(`clangd ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: Json) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private async initialize() {
    const rootUri = pathToFileURL(this.root).href;
    await this.request("initialize", {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: path.basename(this.root) }],
      capabilities: {
        textDocument: {
          references: {},
          definition: { linkSupport: false },
        },
        workspace: { symbol: {}, workspaceFolders: true },
      },
    });
    this.notify("initialized", {});
  }

  private async open(file: string) {
    const abs = path.resolve(file);
    const uri = pathToFileURL(abs).href;
    if (this.opened.has(uri)) return uri;
    const text = await readFile(abs, "utf8");
    const ext = path.extname(abs);
    const languageId =
      ext === ".c" ? "c" : ext === ".h" ? "cpp" : "cpp";
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version: 1, text },
    });
    this.opened.add(uri);
    return uri;
  }

  async whenReady() {
    await this.ready;
  }

  /** Symbol search by name across the whole project index. */
  async workspaceSymbol(query: string): Promise<SymbolInfo[]> {
    await this.ready;
    const res = (await this.request("workspace/symbol", { query })) as Json[];
    return (res ?? []).map((s) => ({
      name: s.name,
      kind: s.kind,
      containerName: s.containerName,
      location: s.location,
    }));
  }

  async references(
    file: string,
    line: number,
    character: number,
    includeDeclaration = true,
  ): Promise<Location[]> {
    await this.ready;
    const uri = await this.open(file);
    const res = (await this.request("textDocument/references", {
      textDocument: { uri },
      position: { line, character },
      context: { includeDeclaration },
    })) as Location[];
    return res ?? [];
  }

  async definition(
    file: string,
    line: number,
    character: number,
  ): Promise<Location[]> {
    await this.ready;
    const uri = await this.open(file);
    const res = (await this.request("textDocument/definition", {
      textDocument: { uri },
      position: { line, character },
    })) as Location | Location[] | null;
    if (!res) return [];
    return Array.isArray(res) ? res : [res];
  }

  dispose() {
    try {
      this.notify("exit", {});
    } catch {}
    this.proc.kill();
  }
}

/** Turn a file:// URI back into a plain path for display. */
export function uriToPath(uri: string): string {
  try {
    return fileURLToPath(uri);
  } catch {
    return uri;
  }
}
