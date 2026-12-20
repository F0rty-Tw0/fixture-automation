import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { access, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import type { AiFixtureOptions } from '../../shared/ai-tool/common/ai-fixtures.type.ts';
import { AI_FIXTURE_OPTIONS_STUB } from '../../test/stubs/ai-fixture-options.stub.ts';
import { processFixture } from '../../test/utils/process-fixture.spec.util.ts';
import { processWorkspace } from '../../test/utils/process-workspace.spec.util.ts';
import { AgentTerminationError } from '../common/agent-process-termination.error.ts';
import { childCommand } from '../test/utils/process-child.spec.util.ts';
import { terminateAgentTree } from './agent-process-tree.client.ts';
import { runAgent } from './agent-process.client.ts';

const executeFile = promisify(execFile);
/** How long `process-grandchild.mjs` sleeps before it writes its survival marker, plus a margin. */
const GRANDCHILD_LIFETIME_MS = 3_500;

/** A detached Node child, as the lifecycle spawns it on POSIX, so its pid doubles as its process group. */
const detachedChild = (script: string): ChildProcess => {
  return spawn(process.execPath, ['-e', script], { detached: true, stdio: 'ignore' });
};

describe('FEATURE: agent process tree termination', (): void => {
  describe('GIVEN no process id', (): void => {
    it('WHEN terminating THEN resolves without signaling anything', async (): Promise<void> => {
      await expect(terminateAgentTree(undefined)).resolves.toBeUndefined();
    });
  });

  describe('GIVEN a detached running child', (): void => {
    it.runIf(process.platform !== 'win32')('WHEN terminating THEN the child exits by signal', async (): Promise<void> => {
      const child = detachedChild('setInterval(() => undefined, 1000)');
      const exited = once(child, 'exit');

      await once(child, 'spawn');
      await terminateAgentTree(child.pid);

      await expect(exited).resolves.toStrictEqual([null, 'SIGTERM']);
    });
  });

  describe('GIVEN a child that already exited', (): void => {
    it.runIf(process.platform !== 'win32')('WHEN terminating THEN resolves because nothing is running', async (): Promise<void> => {
      const child = detachedChild('');

      await once(child, 'exit');

      await expect(terminateAgentTree(child.pid)).resolves.toBeUndefined();
    });
  });

  describe('GIVEN an unavailable Windows tree terminator', (): void => {
    it.runIf(process.platform === 'win32')(
      'WHEN aborting a running child THEN reports the failure and retains its workspace',
      async (): Promise<void> => {
        const workspace = await processWorkspace();
        const controller = new AbortController();
        const marker = workspace.file('child-cwd.txt');
        const command = childCommand('wait', [marker]);
        const options: AiFixtureOptions = { tool: 'claude', timeoutMs: 5_000, signal: controller.signal };
        const execution = runAgent(command, options);
        const outcome = execution.catch((error: unknown): unknown => error);
        let retainedDirectory: string | undefined;

        try {
          retainedDirectory = await workspace.waitForFile('child-cwd.txt');
          vi.stubEnv('SystemRoot', '');
          controller.abort(new Error('test cancellation'));

          const error = await outcome;

          expect(error).toBeInstanceOf(AgentTerminationError);
          await access(retainedDirectory);
        } finally {
          vi.unstubAllEnvs();
          controller.abort();
          await outcome;

          if (retainedDirectory !== undefined) {
            await rm(retainedDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
          }

          await workspace.dispose();
        }
      }
    );
  });

  describe('GIVEN an agent that exits while its own child keeps running', (): void => {
    it.runIf(process.platform !== 'win32').each([
      ['succeeds', '0'],
      ['fails', '23']
    ])(
      'WHEN the agent %s THEN the leftover child is terminated',
      async (_outcome: string, exitCode: string): Promise<void> => {
        const workspace = await processWorkspace();
        const survivedMarker = workspace.file('grandchild.txt');
        const readyMarker = workspace.file('grandchild-ready.txt');
        const command = childCommand('orphan', [survivedMarker, readyMarker, exitCode]);

        try {
          await runAgent(command, AI_FIXTURE_OPTIONS_STUB).catch((error: unknown): unknown => error);
          await delay(GRANDCHILD_LIFETIME_MS);

          await expect(access(survivedMarker)).rejects.toThrow('ENOENT');
        } finally {
          await workspace.dispose();
        }
      },
      15_000
    );
  });

  describe('GIVEN a SIGTERM-resistant descendant and a short-lived host', (): void => {
    it.runIf(process.platform !== 'win32')(
      'WHEN the host times out and exits THEN no descendant continues working',
      async (): Promise<void> => {
        const workspace = await processWorkspace();
        const host = processFixture('process-child', 'process-host.mjs');
        const cwdMarker = workspace.file('child-cwd.txt');
        const grandchildMarker = workspace.file('grandchild.txt');
        const readyMarker = workspace.file('grandchild-ready.txt');
        const execution = executeFile(process.execPath, [host, cwdMarker, grandchildMarker, readyMarker], { timeout: 10_000 });

        try {
          await Promise.all([workspace.waitForFile('grandchild-ready.txt'), execution]);

          const cwd = await workspace.waitForFile('child-cwd.txt');

          await expect(access(cwd)).rejects.toThrow('ENOENT');
          await expect(workspace.waitForFile('grandchild.txt')).rejects.toThrow('Timed out waiting for fixture file');
        } finally {
          await Promise.allSettled([execution]);
          await workspace.dispose();
        }
      },
      15_000
    );
  });
});
