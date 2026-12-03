import { writeSync } from 'node:fs';

export interface OutputPort {
  writeStdout(text: string): Promise<void>;
  writeStderr(text: string): void;
}

export function createOutputPort(stdout: Pick<NodeJS.WriteStream, 'write'>, stderrFd: number): OutputPort {
  return {
    async writeStdout(text) {
      await new Promise<void>((resolve, reject) => {
        stdout.write(`${text}\n`, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
    writeStderr(text) {
      writeSync(stderrFd, `${text}\n`);
    },
  };
}
