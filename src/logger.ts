import * as fs from 'node:fs';
import * as path from 'node:path';

export class ExecutionLogger {
  private logFilePath: string;

  constructor(logDir: string = './logs', private readonly writeConsole = console.log) {
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    this.logFilePath = path.join(logDir, `execution-${timestamp}.jsonl`);
  }

  public log(level: 'INFO' | 'WARN' | 'ERROR' | 'CHECKPOINT', message: string, meta?: Record<string, any>): void {
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      message,
      ...(meta ? { meta } : {})
    };
    fs.appendFileSync(this.logFilePath, JSON.stringify(entry) + '\n');
    this.writeConsole(`[${entry.timestamp}] [${level}] ${message}`, meta ? meta : '');
  }

  public getLogFilePath(): string {
    return this.logFilePath;
  }
}
