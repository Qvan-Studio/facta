/* Run by Bun, not Node: `bun pty.mjs <program> [args]` runs a program in a terminal of its own, with this process's
 * stdin as the keyboard and its stdout as the screen. Node has no pty, and macOS's `script` refuses a piped stdin. */
const child = Bun.spawn(process.argv.slice(2), {
  terminal: { cols: 120, rows: 40, data: (_terminal, bytes) => void process.stdout.write(bytes) },
});
process.stdin.on("data", (bytes) => child.terminal.write(bytes));
process.exit(await child.exited);
