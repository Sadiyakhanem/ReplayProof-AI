import { execFile } from 'node:child_process';
import { isolatedGitEnvironment, toolEnvironment, trustedTool } from '../scripts/trusted-tools.mjs';

export interface CommandOptions {
  cwd?: string;
  timeout: number;
  preserveOutput?: boolean;
}

export type Command = (program: 'git' | 'docker', args: string[], options: CommandOptions) => Promise<string>;

export class CommandTimeout extends Error {}

export function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 4000);
}

export const command: Command = (program, args, options) => new Promise((resolve, reject) => {
  const tool = trustedTool(program);
  const env = program === 'git' ? isolatedGitEnvironment(tool, options.cwd ?? process.cwd()) : toolEnvironment(tool, process.env);
  const { preserveOutput, ...childOptions } = options;
  execFile(tool.file, args, { ...childOptions, env, windowsHide: true, shell: false, maxBuffer: 1024 * 1024 },
    (error, stdout, stderr) => {
      if (!error) {
        resolve(preserveOutput ? stdout : stdout.trim());
        return;
      }
      const detail = (stderr || error.message).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, 2000);
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reject(new Error(`${program} exceeded its output limit: ${detail}`));
      else if (error.killed) reject(new CommandTimeout(`${program} timed out: ${detail}`));
      else reject(new Error(`${program} failed: ${detail}`));
    });
});
