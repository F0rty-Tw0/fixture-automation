import type { Provider } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import type { AiFillProgressEvent, AiFillResultEvent } from '@fixture-automation/fixture-studio-api/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StudioEngine } from '../../shared/studio-engine/common/engine.type.ts';
import { STUDIO_ENGINE } from '../../shared/studio-engine/common/studio-engine.token.ts';
import { languageModelMock, languageModelSessionMock } from '../../test/mocks/browser.mock.ts';
import { AI_PROMPT_RESULT_STUB, MISSING_FILE_STUB } from '../../test/stubs/studio.stub.ts';
import { rejectionOf } from '../../test/utils/promise.spec.util.ts';
import type { AiFillContext, AiRunOptions, ChromeAiProvider } from '../common/ai-fill.type.ts';
import { studioEngineMock } from '../test/mocks/studio-engine.mock.ts';
import { streamOf } from '../test/utils/stream.spec.util.ts';
import { CHROME_AI_PROVIDER } from './chrome-built-in-ai.provider.ts';

const FIXTURE = { id: 'in_1' };
const POPULATED = { status: 'open' };
const CONTEXT: AiFillContext = {
  specId: 'spec-1',
  endpointId: 'GET /v1/invoices',
  fixture: FIXTURE,
  missing: MISSING_FILE_STUB,
  complete: undefined,
  scenario: 'overdue',
  tool: 'claude',
  model: undefined
};
const SYSTEM_PROMPT: LanguageModelPrompt = { role: 'system', content: 'You fill fixtures.' };
const SESSION_OPTIONS = { initialPrompts: [SYSTEM_PROMPT] };
const PROMPT_OPTIONS = { responseConstraint: AI_PROMPT_RESULT_STUB.responseSchema };
const DOWNLOAD_HALF = { loaded: 0.5 };

describe('FEATURE: Chrome built-in AI provider', (): void => {
  let engine: StudioEngine;
  let provider: ChromeAiProvider;
  let progress: AiFillProgressEvent[];
  let downloads: number[];
  let options: AiRunOptions;

  beforeEach((): void => {
    engine = studioEngineMock();
    const engineProvider: Provider = { provide: STUDIO_ENGINE, useValue: engine };

    TestBed.configureTestingModule({ providers: [engineProvider] });
    provider = TestBed.inject(CHROME_AI_PROVIDER);
    progress = [];
    downloads = [];
    options = {
      signal: new AbortController().signal,
      onProgress: (event): number => progress.push(event),
      onDownload: (ratio): number => downloads.push(ratio)
    };
    vi.mocked(engine.aiPrompt).mockResolvedValue(AI_PROMPT_RESULT_STUB);
  });

  afterEach((): void => {
    vi.unstubAllGlobals();
  });

  describe('SCENARIO: availability', (): void => {
    it('GIVEN a browser without the Prompt API WHEN asked THEN is unavailable', async (): Promise<void> => {
      vi.stubGlobal('LanguageModel', undefined);

      await expect(provider.availability()).resolves.toBe('unavailable');
    });

    it('GIVEN the Prompt API WHEN asked THEN reports what Chrome says', async (): Promise<void> => {
      const factory = languageModelMock();

      vi.mocked(factory.availability).mockResolvedValue('downloadable');
      vi.stubGlobal('LanguageModel', factory);

      await expect(provider.availability()).resolves.toBe('downloadable');
    });

    it('GIVEN the Prompt API throws WHEN asked THEN is unavailable', async (): Promise<void> => {
      const factory = languageModelMock();

      vi.mocked(factory.availability).mockRejectedValue(new Error('policy'));
      vi.stubGlobal('LanguageModel', factory);

      await expect(provider.availability()).resolves.toBe('unavailable');
    });
  });

  describe('SCENARIO: filling', (): void => {
    let factory: LanguageModelFactory;
    let session: LanguageModelSession;

    beforeEach((): void => {
      factory = languageModelMock();
      session = languageModelSessionMock();
      vi.stubGlobal('LanguageModel', factory);
    });

    describe('GIVEN a model that downloads, then streams JSON in chunks', (): void => {
      beforeEach((): void => {
        const createSession = async (createOptions?: LanguageModelCreateOptions): Promise<LanguageModelSession> => {
          const monitor: LanguageModelMonitor = new EventTarget();

          createOptions?.monitor?.(monitor);
          monitor.dispatchEvent(Object.assign(new Event('downloadprogress'), DOWNLOAD_HALF));
          monitor.dispatchEvent(new Event('downloadprogress'));

          return Promise.resolve(session);
        };

        vi.mocked(factory.create).mockImplementation(createSession);
        vi.mocked(session.promptStreaming).mockReturnValue(streamOf(['{"status":', '"open"}']));
      });

      it('WHEN filled THEN resolves the parsed answer, credited to AI', async (): Promise<void> => {
        const sources = { status: 'ai' } as const;
        const expected: AiFillResultEvent = { type: 'result', populated: POPULATED, sources, notes: [] };

        await expect(provider.fill(CONTEXT, options)).resolves.toStrictEqual(expected);
      });

      it('WHEN filled THEN starts with the system prompt and constrains the answer to the schema', async (): Promise<void> => {
        await provider.fill(CONTEXT, options);

        expect(factory.create).toHaveBeenCalledWith(expect.objectContaining(SESSION_OPTIONS));
        expect(session.promptStreaming).toHaveBeenCalledWith('Fill status.', expect.objectContaining(PROMPT_OPTIONS));
      });

      it('WHEN filled THEN reports download progress (ignoring events without a ratio) and destroys the session', async (): Promise<void> => {
        await provider.fill(CONTEXT, options);

        expect(downloads).toStrictEqual([0.5]);
        expect(progress.length).toBeGreaterThan(0);
        expect(session.destroy).toHaveBeenCalledTimes(1);
      });
    });

    describe('GIVEN a Chrome that rejects the response schema', (): void => {
      beforeEach((): void => {
        vi.mocked(factory.create).mockResolvedValue(session);
      });

      it.each([
        ['a TypeError', new TypeError('responseConstraint')],
        ['a NotSupportedError', new DOMException('no structured output', 'NotSupportedError')]
      ])('WHEN it throws %s THEN asks once more without the schema', async (_label, rejection): Promise<void> => {
        const reject = (): never => {
          throw rejection;
        };

        vi.mocked(session.promptStreaming).mockImplementationOnce(reject);
        vi.mocked(session.promptStreaming).mockReturnValueOnce(streamOf(['{"status":"open"}']));

        const answer = await provider.fill(CONTEXT, options);
        const retryOptions = vi.mocked(session.promptStreaming).mock.lastCall?.[1];

        expect(answer.populated).toStrictEqual(POPULATED);
        expect(session.promptStreaming).toHaveBeenCalledTimes(2);
        expect(retryOptions).not.toHaveProperty('responseConstraint');
      });

      it('WHEN the failure is something else THEN does not retry', async (): Promise<void> => {
        const failure = new Error('model crashed');
        const reject = (): never => {
          throw failure;
        };

        vi.mocked(session.promptStreaming).mockImplementation(reject);

        await expect(provider.fill(CONTEXT, options)).rejects.toBe(failure);
        expect(session.promptStreaming).toHaveBeenCalledTimes(1);
      });
    });

    it('GIVEN a fixture too large for the model WHEN filled THEN suggests the local CLI', async (): Promise<void> => {
      vi.mocked(factory.create).mockRejectedValue(new DOMException('too big', 'QuotaExceededError'));

      const error = await rejectionOf(provider.fill(CONTEXT, options));

      expect(error).toHaveProperty('message', 'This fixture is too large for the on-device model.');
      expect(error).toHaveProperty('fix', 'Turn off "Use on-device Chrome AI" to fill it with the local CLI instead.');
    });

    it('GIVEN an answer wrapped in a Markdown fence WHEN filled THEN reads the JSON inside', async (): Promise<void> => {
      vi.mocked(factory.create).mockResolvedValue(session);
      vi.mocked(session.promptStreaming).mockReturnValue(streamOf(['```json\n{"status":"open"}\n```']));

      const answer = await provider.fill(CONTEXT, options);

      expect(answer.populated).toStrictEqual(POPULATED);
    });

    it('GIVEN an answer that is not JSON WHEN filled THEN rejects and still destroys the session', async (): Promise<void> => {
      vi.mocked(factory.create).mockResolvedValue(session);
      vi.mocked(session.promptStreaming).mockReturnValue(streamOf(['not json']));

      const error = await rejectionOf(provider.fill(CONTEXT, options));

      expect(error).toHaveProperty('message', 'The on-device model answered with text that is not JSON.');
      expect(session.destroy).toHaveBeenCalledTimes(1);
    });

    it('GIVEN a model not downloaded yet WHEN filled THEN rejects without starting the download', async (): Promise<void> => {
      vi.mocked(factory.availability).mockResolvedValue('downloadable');

      const error = await rejectionOf(provider.fill(CONTEXT, options));

      expect(error).toHaveProperty('message', 'The on-device model is not downloaded yet.');
      expect(factory.create).not.toHaveBeenCalled();
    });

    it('GIVEN the Prompt API WHEN the model is downloaded THEN creates a session only to drop it', async (): Promise<void> => {
      vi.mocked(factory.create).mockResolvedValue(session);

      await provider.download(options);

      expect(session.destroy).toHaveBeenCalledTimes(1);
      expect(session.promptStreaming).not.toHaveBeenCalled();
    });

    it('GIVEN another failure WHEN filled THEN passes it through', async (): Promise<void> => {
      const failure = new Error('aborted');

      vi.mocked(factory.create).mockRejectedValue(failure);

      await expect(provider.fill(CONTEXT, options)).rejects.toBe(failure);
    });
  });

  it('GIVEN a browser without the Prompt API WHEN filled THEN rejects pointing at the local CLI', async (): Promise<void> => {
    vi.stubGlobal('LanguageModel', undefined);

    const error = await rejectionOf(provider.fill(CONTEXT, options));

    expect(error).toHaveProperty('message', 'This browser has no on-device Chrome AI.');
  });

  it('GIVEN a browser without the Prompt API WHEN the model is downloaded THEN rejects pointing at the local CLI', async (): Promise<void> => {
    vi.stubGlobal('LanguageModel', undefined);

    const error = await rejectionOf(provider.download(options));

    expect(error).toHaveProperty('fix', 'Turn off "Use on-device Chrome AI" to fill it with the local CLI instead.');
  });
});
