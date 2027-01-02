#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { CredentialsError } from "./auth.js";
import { run } from "./cli.js";
import { configDirectory } from "./credentials.js";
import { systemKeyring } from "./keyring.js";

async function prompt(question: string): Promise<string> {
    if (!process.stdin.isTTY) throw new CredentialsError("auth login needs a terminal; set the environment variables instead");
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    try {
        return await terminal.question(question);
    } finally {
        terminal.close();
    }
}

process.exitCode = await run(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    stdin: () => readFileSync(0, "utf8"),
    prompt,
    env: process.env,
    keyring: systemKeyring(configDirectory(process.env)),
    fetch,
});
