import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { FactaPaths } from "../../src/home/paths.ts";
import type { MethodName, MethodParams } from "../../src/ipc/methods.ts";
import { connectToDaemon, ensureDaemon } from "../../src/mcp/autostart.ts";
import { createDaemonLink, type DaemonLink } from "../../src/mcp/daemon-link.ts";
import { createFactaMcpServer } from "../../src/mcp/server.ts";

export interface SentCall {
  method: MethodName;
  params: MethodParams<MethodName>;
}

export interface McpHarness {
  client: Client;
  link: DaemonLink;
  /** Every call the server forwarded to the daemon link, in order. */
  sent: SentCall[];
  close(): Promise<void>;
}

export interface McpHarnessOptions {
  paths: FactaPaths;
  agent?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

/** The MCP server over an in-memory transport, a real daemon link and a spy on what it forwards. */
export async function startMcpHarness(options: McpHarnessOptions): Promise<McpHarness> {
  const { paths } = options;
  const real = createDaemonLink({
    paths,
    ensure: () =>
      ensureDaemon({
        paths,
        connect: () => connectToDaemon(paths),
        spawnDaemon: () => {
          throw new Error("tests never autostart a daemon here");
        },
      }),
  });
  const sent: SentCall[] = [];
  const link: DaemonLink = {
    ...real,
    call: (method, params) => {
      sent.push({ method, params });
      return real.call(method, params);
    },
  };
  const server = createFactaMcpServer({
    link,
    agent: options.agent ?? "test",
    env: options.env ?? {},
    cwd: options.cwd ?? tmpdir(),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "facta-test", version: "0.0.0" });
  await client.connect(clientTransport);
  return {
    client,
    link,
    sent,
    close: async () => {
      await client.close();
      await server.close();
      await real.close();
    },
  };
}

/** A temp directory that looks like a clone of `acme/widgets` to the daemon (it reads `.git/config`). */
export async function makeRepoDir(remote = "git@github.com:acme/widgets.git"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "f-repo-"));
  await mkdir(join(root, ".git"));
  await writeFile(join(root, ".git", "config"), `[remote "origin"]\n\turl = ${remote}\n`);
  return root;
}

export async function makePlainDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "f-plain-"));
}

export const removeDir = (dir: string): Promise<void> => rm(dir, { recursive: true, force: true });
