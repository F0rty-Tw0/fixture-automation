import type { Provider } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import type { AiFillProgressEvent, AiPromptBody, AiPromptResult } from '@fixture-automation/fixture-studio-api/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StudioEngine } from '../../shared/studio-engine/common/engine.type.ts';
import { STUDIO_ENGINE } from '../../shared/studio-engine/common/studio-engine.token.ts';
import { languageModelMock, languageModelSessionMock } from '../../test/mocks/browser.mock.ts';
import { AI_PROMPT_RESULT_STUB, MISSING_FILE_STUB } from '../../test/stubs/studio.stub.ts';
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

describe('FEATURE: Chrome built-in AI provider, large fixtures', (): void => {
  let engine: StudioEngine;
  let provider: ChromeAiProvider;
  let factory: LanguageModelFactory;
  let session: LanguageModelSession;
  let progress: AiFillProgressEvent[];
  let options: AiRunOptions;

  beforeEach((): void => {
    engine = studioEngineMock();
    const engineProvider: Provider = { provide: STUDIO_ENGINE, useValue: engine };

    TestBed.configureTestingModule({ providers: [engineProvider] });
    provider = TestBed.inject(CHROME_AI_PROVIDER);
    progress = [];
    options = {
      signal: new AbortController().signal,
      onProgress: (event): number => progress.push(event),
      onDownload: vi.fn()
    };
    factory = languageModelMock();
    vi.stubGlobal('LanguageModel', factory);
  });

  afterEach((): void => {
    vi.unstubAllGlobals();
  });

  describe('GIVEN a model that measures prompts against a 1000-token context window', (): void => {
    const GAP_PATHS = ['customer', 'error.customer', 'error.source'];
    const GAP_MISSING = { ...MISSING_FILE_STUB, paths: GAP_PATHS };
    const SAMPLED_ERROR = { customer: 'cus_sampled', source: 'src_sampled' };
    const SAMPLED = { customer: 'cus_sampled', error: SAMPLED_ERROR };
    const GAP_CONTEXT: AiFillContext = { ...CONTEXT, missing: GAP_MISSING, complete: SAMPLED };
    const MERGED_ERROR = { customer: 'cus_2', source: 'src_1' };
    const ANSWERS: Record<string, string> = {
      customer: '{"customer":"cus_1"}',
      'customer,error.customer': '{"customer":"cus_1","error":{"customer":"cus_2"}}',
      'error.customer,error.source': '{"error":{"customer":"cus_2","source":"src_1"}}',
      'error.customer': '{"error":{"customer":"cus_2"}}',
      'error.source': '{"error":{"source":"src_1"}}'
    };
    let clones: LanguageModelSession[];
    let promptTokens: Record<string, number>;
    let failingInputs: Set<string>;

    const promptKey = (paths: string[] | undefined): string => paths?.join(',') ?? 'whole';

    const promptFor = async (_specId: string, body: AiPromptBody): Promise<AiPromptResult> => {
      const prompt: AiPromptResult = { ...AI_PROMPT_RESULT_STUB, prompt: promptKey(body.paths) };

      return Promise.resolve(prompt);
    };

    const measure = async (input: string): Promise<number> => Promise.resolve(promptTokens[input] ?? 100);

    const cloneSession = async (): Promise<LanguageModelSession> => {
      const clone = languageModelSessionMock();
      const answerTextOf = (input: string): string => {
        const isFailing = failingInputs.has(input);

        if (isFailing) return 'Sorry, I cannot answer that.';

        return ANSWERS[input] ?? '{"status":"open"}';
      };
      const answer = (input: string): ReadableStream<string> => streamOf([answerTextOf(input)]);

      vi.mocked(clone.promptStreaming).mockImplementation(answer);
      clones.push(clone);

      return Promise.resolve(clone);
    };

    const requestedPaths = (): (string[] | undefined)[] => vi.mocked(engine.aiPrompt).mock.calls.map((call) => call[1].paths);

    beforeEach((): void => {
      clones = [];
      promptTokens = {};
      failingInputs = new Set();
      const measured = languageModelSessionMock();

      session = {
        ...measured,
        contextWindow: 1000,
        contextUsage: 10,
        measureContextUsage: vi.fn(measure),
        clone: vi.fn(cloneSession)
      };
      vi.mocked(factory.create).mockResolvedValue(session);
      vi.mocked(engine.aiPrompt).mockImplementation(promptFor);
    });

    it('WHEN the whole fixture fits THEN answers it in one prompt, in a clone of the session', async (): Promise<void> => {
      const answer = await provider.fill(GAP_CONTEXT, options);

      expect(answer.populated).toMatchObject(POPULATED);
      expect(requestedPaths()).toStrictEqual([undefined]);
      expect(clones).toHaveLength(1);
      expect(session.promptStreaming).not.toHaveBeenCalled();
    });

    it('WHEN only the parts around the missing paths fit THEN asks with every path and a trimmed baseline', async (): Promise<void> => {
      promptTokens = { whole: 900, 'customer,error.customer,error.source': 700 };

      await provider.fill(GAP_CONTEXT, options);

      expect(requestedPaths()).toStrictEqual([undefined, GAP_PATHS]);
    });

    it('WHEN even those are too large THEN fills each half on its own and merges the answers', async (): Promise<void> => {
      promptTokens = { whole: 900, 'customer,error.customer,error.source': 900, 'customer,error.customer': 900 };

      const answer = await provider.fill(GAP_CONTEXT, options);

      expect(requestedPaths()).toStrictEqual([
        undefined,
        GAP_PATHS,
        ['customer', 'error.customer'],
        ['customer'],
        ['error.customer'],
        ['error.source']
      ]);
      expect(answer.populated).toStrictEqual({ customer: 'cus_1', error: MERGED_ERROR });
      expect(answer.sources).toStrictEqual({ customer: 'ai', 'error.customer': 'ai', 'error.source': 'ai' });
    });

    it('WHEN one missing path alone is too large THEN fills the rest and takes the sampler value for it', async (): Promise<void> => {
      promptTokens = { whole: 900, 'customer,error.customer,error.source': 900, 'customer,error.customer': 900, customer: 900 };

      const answer = await provider.fill(GAP_CONTEXT, options);

      expect(answer.populated).toStrictEqual({ customer: 'cus_sampled', error: MERGED_ERROR });
      expect(answer.sources).toStrictEqual({ customer: 'sampler', 'error.customer': 'ai', 'error.source': 'ai' });
      expect(answer.notes?.[0]).toContain('failed on 1 missing fields (This fixture is too large for the on-device model.)');
      expect(session.destroy).toHaveBeenCalledTimes(1);
    });

    it('WHEN the second half answers with prose THEN keeps the first half and samples the second', async (): Promise<void> => {
      const error = { customer: 'cus_2', source: 'src_sampled' };

      promptTokens = { whole: 900, 'customer,error.customer,error.source': 900 };
      failingInputs = new Set(['error.source']);

      const answer = await provider.fill(GAP_CONTEXT, options);
      const statusLines = progress.filter((event) => event.stream === 'status').map((event) => event.text);

      expect(answer.sources).toStrictEqual({ customer: 'ai', 'error.customer': 'ai', 'error.source': 'sampler' });
      expect(answer.populated).toStrictEqual({ customer: 'cus_1', error });
      expect(statusLines).toContain(answer.notes?.[0]);
      expect(clones.every((clone) => vi.mocked(clone.destroy).mock.calls.length === 1)).toBe(true);
    });

    it('WHEN the fill is cancelled while a half fails THEN rejects instead of sampling', async (): Promise<void> => {
      const controller = new AbortController();
      const cancellable: AiRunOptions = { ...options, signal: controller.signal };
      const cancelOnCustomer = async (input: string): Promise<number> => {
        if (input === 'customer') controller.abort();

        return measure(input);
      };

      promptTokens = { whole: 900, 'customer,error.customer,error.source': 900, 'customer,error.customer': 900 };
      failingInputs = new Set(['customer']);
      session = { ...session, measureContextUsage: vi.fn(cancelOnCustomer) };
      vi.mocked(factory.create).mockResolvedValue(session);

      await expect(provider.fill(GAP_CONTEXT, cancellable)).rejects.toThrow('not JSON');
    });

    it('WHEN a chunk answer is not JSON THEN rejects and destroys its clone', async (): Promise<void> => {
      const answerText = (): ReadableStream<string> => streamOf(['not json']);
      const brokenClone = async (): Promise<LanguageModelSession> => {
        const clone = languageModelSessionMock();

        vi.mocked(clone.promptStreaming).mockImplementation(answerText);
        clones.push(clone);

        return Promise.resolve(clone);
      };

      session = { ...session, clone: vi.fn(brokenClone) };
      vi.mocked(factory.create).mockResolvedValue(session);

      await expect(provider.fill(GAP_CONTEXT, options)).rejects.toThrow('not JSON');
      expect(clones[0]?.destroy).toHaveBeenCalledTimes(1);
    });
  });
});
