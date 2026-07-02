#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import path from "node:path";
import { Clangd, uriToPath, type Location, type SymbolInfo } from "./clangd.js";

const ROOT = path.resolve(
  process.env.PROJECT_ROOT ?? process.cwd(),
);

const cd = new Clangd(ROOT);

// Warm the background index so first real query isn't cold. Non-fatal.
cd.whenReady().catch((e) => process.stderr.write(`[init] ${e}\n`));

const rel = (uri: string) => path.relative(ROOT, uriToPath(uri)) || uriToPath(uri);

const fmtLoc = (l: Location) =>
  `${rel(l.uri)}:${l.range.start.line + 1}:${l.range.start.character + 1}`;

const KIND: Record<number, string> = {
  5: "class", 6: "method", 8: "field", 9: "constructor", 10: "enum",
  11: "interface", 12: "function", 13: "variable", 22: "struct", 23: "event",
  25: "typeParameter", 26: "namespace",
};
const kindName = (k: number) => KIND[k] ?? String(k);

const server = new McpServer({ name: "clangd-mcp", version: "1.0.0" });

server.registerTool(
  "workspace_symbol",
  {
    title: "Find symbol by name",
    description:
      "Search the clangd index for C/C++ symbols by name (classes, structs, " +
      "functions, methods, fields). Returns each symbol's kind and definition " +
      "location. Use this to locate a symbol before asking for its references.",
    inputSchema: { query: z.string().describe("Symbol name or fragment") },
  },
  async ({ query }) => {
    const syms: SymbolInfo[] = await cd.workspaceSymbol(query);
    if (!syms.length)
      return { content: [{ type: "text", text: `No symbols match "${query}".` }] };
    const lines = syms.map((s) => {
      const container = s.containerName ? `${s.containerName}::` : "";
      return `${container}${s.name}  [${kindName(s.kind)}]  ${fmtLoc(s.location)}`;
    });
    return { content: [{ type: "text", text: lines.join("\n") }] };
  },
);

server.registerTool(
  "find_references",
  {
    title: "Find all references",
    description:
      "Return every resolved reference to the symbol at the given position. " +
      "Position is 1-based line and column as printed by workspace_symbol / your " +
      "editor. This is semantic (scope- and overload-aware), not textual grep.",
    inputSchema: {
      file: z.string().describe("Path to source file (abs or relative to PROJECT_ROOT)"),
      line: z.number().int().describe("1-based line"),
      column: z.number().int().describe("1-based column"),
      include_declaration: z.boolean().optional().default(true),
    },
  },
  async ({ file, line, column, include_declaration }) => {
    const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
    const locs = await cd.references(abs, line - 1, column - 1, include_declaration);
    if (!locs.length)
      return { content: [{ type: "text", text: "No references found." }] };
    const text = `${locs.length} reference(s):\n` + locs.map(fmtLoc).join("\n");
    return { content: [{ type: "text", text }] };
  },
);

server.registerTool(
  "definition",
  {
    title: "Go to definition",
    description:
      "Resolve the definition location(s) of the symbol at a 1-based " +
      "line/column position in a file.",
    inputSchema: {
      file: z.string(),
      line: z.number().int().describe("1-based line"),
      column: z.number().int().describe("1-based column"),
    },
  },
  async ({ file, line, column }) => {
    const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
    const locs = await cd.definition(abs, line - 1, column - 1);
    if (!locs.length)
      return { content: [{ type: "text", text: "No definition found." }] };
    return { content: [{ type: "text", text: locs.map(fmtLoc).join("\n") }] };
  },
);

process.on("SIGINT", () => { cd.dispose(); process.exit(0); });
process.on("SIGTERM", () => { cd.dispose(); process.exit(0); });

const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write(`[clangd-mcp] ready, root=${ROOT}\n`);
