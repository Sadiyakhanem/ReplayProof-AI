import { execFile } from 'node:child_process';
import { isolatedGitEnvironment, toolEnvironment, trustedTool } from '../scripts/trusted-tools.mjs';

export interface CommandOptions {
  cwd?: string;
  timeout: number;
}

export type Command = (program: 'git' | 'docker', args: string[], options: CommandOptions) => Promise<string>;

export function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 4000);
}

export const command: Command = (program, args, options) => new Promise((resolve, reject) => {
  const tool = trustedTool(program);
  const env = program === 'git' ? isolatedGitEnvironment(tool, options.cwd ?? process.cwd()) : toolEnvironment(tool, process.env);
  execFile(tool.file, args, { ...options, env, windowsHide: true, shell: false, maxBuffer: 1024 * 1024 },
    (error, stdout, stderr) => {
      if (!error) {
        resolve(stdout.trim());
        return;
      }
      const detail = (stderr || error.message).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, 2000);
      reject(new Error(`${program} ${error.killed ? 'timed out or exceeded its output limit' : 'failed'}: ${detail}`));
    });
});
