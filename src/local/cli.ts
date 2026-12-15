import { createInterface, type Interface } from 'node:readline';
import { z } from 'zod';
import { login, logout, machineOf, pair, pairedProviders, type Ask } from '../agents/custody.ts';
import { AGENT_LIST } from '../agents/registry.ts';
import { loadConfig, ModelId, PROVIDERS } from './config.ts';
import { MachineName } from './provider.ts';
import { SessionId } from './session.ts';
import { agentRun, chooseProvider, machinesDestroy, machinesList, providerFor } from './run.ts';

/** One command per agent, named as its binary: `claude --machine <name>`, `codex --machine <name>`. */
const AGENT_COMMANDS = AGENT_LIST.map((a) => a.binary) as [string, ...string[]];

const Command = z.union([
  z.object({ cmd: z.literal('login') }),
  z.object({ cmd: z.literal('logout') }),
  z.object({ cmd: z.literal('pair'), provider: PROVIDERS }),
  z.object({ cmd: z.enum(AGENT_COMMANDS), machine: MachineName, model: ModelId.optional(), session: SessionId.optional() }),
  z.object({ cmd: z.literal('machines'), action: z.literal('list') }),
  z.object({ cmd: z.literal('machines'), action: z.literal('destroy'), name: z.string().min(1) }),
]);
export type Command = z.infer<typeof Command>;

const USAGE =
  `usage: agentbase login | logout | pair <${PROVIDERS.options.join('|')}> | ${AGENT_COMMANDS.join('|')} --machine <name> [--model <id>] [--session <id>] | machines list | machines destroy <name|id>\n`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

/** Raised for arguments the commands do not accept. Only this error prints the usage line. */
class UsageError extends Error {}

/** Turns argv into a typed command. Throws UsageError on anything the commands do not accept. */
export function parseArgs(argv: string[]): Command {
  try {
    return parseCommand(argv);
  } catch {
    throw new UsageError('usage');
  }
}

function parseCommand(argv: string[]): Command {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'login':
    case 'logout':
      return Command.parse({ cmd });
    case 'pair':
      return Command.parse({ cmd, provider: rest[0] });
    case 'machines':
      return Command.parse({ cmd, action: rest[0], name: rest[1] });
    default:
      if (cmd !== undefined && AGENT_COMMANDS.includes(cmd)) {
        return Command.parse({ cmd, machine: flag(rest, '--machine'), model: flag(rest, '--model'), session: flag(rest, '--session') });
      }
      return Command.parse({ cmd: undefined });
  }
}

// One readline for the whole command. Opening and closing one per prompt closes stdin between prompts, and the next prompt then
// waits on input that never arrives. While `muted` is set, readline writes nothing, so typed secrets are not echoed.
let line: Interface | undefined;
let muted = false;

/** Asks one question and returns a non-empty answer. Empty lines are ignored, so a stray newline cannot answer for the person. */
async function prompt(question: string, secret: boolean): Promise<string> {
  const answer = await askOnce(question, secret);
  return answer.trim() === '' ? prompt(question, secret) : answer;
}

function askOnce(question: string, secret: boolean): Promise<string> {
  if (!line) {
    line = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    const internal = line as unknown as { _writeToOutput(text: string): void };
    const write = internal._writeToOutput.bind(line);
    internal._writeToOutput = (text) => {
      if (!muted) write(text);
    };
  }
  return new Promise((resolve) => {
    if (secret) process.stdout.write(question);
    muted = secret;
    line!.question(secret ? '' : question, (answer) => {
      muted = false;
      if (secret) process.stdout.write('\n');
      resolve(answer);
    });
  });
}

const terminal: Ask = {
  async confirm(text) {
    return /^y(es)?$/i.test((await prompt(`${text}\nContinue? [y/N] `, false)).trim());
  },
  secret: (question) => prompt(question, true),
};

export async function main(argv: string[]): Promise<void> {
  const command = parseArgs(argv);
  try {
    await run(command);
  } finally {
    line?.close();
    line = undefined;
  }
}

async function run(command: Command): Promise<void> {
  const cfg = loadConfig();
  if ('machine' in command) {
    const agent = AGENT_LIST.find((a) => a.binary === command.cmd)!;
    await agentRun({ machine: command.machine, agent, model: command.model ?? agent.models[0]!.id, cfg, session: command.session });
    return;
  }
  switch (command.cmd) {
    case 'login':
      { const stored = await login(terminal); process.stdout.write(`stored a ${stored.agent} ${stored.kind} login\n`); }
      return;
    case 'logout':
      process.stdout.write(`${logout()}\n`);
      return;
    case 'pair':
      await pair(command.provider, terminal);
      process.stdout.write(`stored the ${command.provider} key\n`);
      return;
    case 'machines': {
      const paired = pairedProviders();
      if (command.action === 'list') {
        const kind = chooseProvider({ paired });
        for (const line of await machinesList(providerFor(cfg, kind))) process.stdout.write(`${line}\n`);
        return;
      }
      // A machine is destroyed with the provider its sandbox was created with. An orphan id has no record, so it takes the one paired provider.
      const kind = chooseProvider({ known: machineOf(command.name)?.provider, paired });
      await machinesDestroy(command.name, providerFor(cfg, kind));
      process.stdout.write(`destroyed ${command.name}\n`);
      return;
    }
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    if (err instanceof UsageError) {
      process.stderr.write(USAGE);
      process.exitCode = 2;
      return;
    }
    process.stderr.write(`agentbase: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
