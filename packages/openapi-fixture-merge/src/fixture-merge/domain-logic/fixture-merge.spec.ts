import { access, readFile } from 'node:fs/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MergeInput, MergeResult, MergeSpec } from '../common/fixture-merge.type.ts';
import type { MergeProject } from '../test/common/merge-project.type.ts';
import { mergeProject } from '../test/utils/merge-project.spec.util.ts';
import { mergeFixture } from './fixture-merge.ts';

const invoiceSpec = (project: MergeProject): MergeSpec => {
  const spec: MergeSpec = { url: project.specUrl, schemaName: 'invoice' };

  return spec;
};

const mergeInput = (project: MergeProject, populatedFile: string, spec: MergeSpec | undefined): MergeInput => {
  const base: MergeInput = {
    corruptFile: project.corruptFile,
    populatedFile,
    outDir: project.directory,
    endpointUrl: project.endpointUrl
  };

  if (spec === undefined) return base;

  const input: MergeInput = { ...base, spec };

  return input;
};

describe('FEATURE: fixture merge', (): void => {
  let project: MergeProject;

  beforeEach(async (): Promise<void> => {
    project = await mergeProject();
    vi.spyOn(console, 'error').mockImplementation((): void => undefined);
  });

  afterEach(async (): Promise<void> => {
    vi.restoreAllMocks();
    await project.dispose();
  });

  describe('GIVEN a populated file that completes the fixture', (): void => {
    it('WHEN merging with a spec THEN it writes validated JSON and provenance artifacts', async (): Promise<void> => {
      const input = mergeInput(project, project.populatedFile, invoiceSpec(project));
      const expected = { id: 'in_1', amount_due: 100, status: 'open' };
      const expectedJson = `${JSON.stringify(expected, null, 2)}\n`;
      const expectedProvenance = {
        endpointUrl: project.endpointUrl,
        sha256: 'ad7f90a28226334d3d09f9e34d2ac03a50818107a34a1056bface5ea5992a59f'
      };
      const expectedProvenanceSource = `${JSON.stringify(expectedProvenance, null, 2)}\n`;
      const expectedResult: MergeResult = {
        value: expected,
        filled: ['status'],
        outFile: project.outFile,
        provenanceFile: project.provenanceFile,
        provenance: expectedProvenance
      };

      const result = await mergeFixture(input);

      expect(result).toStrictEqual(expectedResult);
      await expect(readFile(result.outFile, 'utf8')).resolves.toBe(expectedJson);
      await expect(readFile(result.provenanceFile, 'utf8')).resolves.toBe(expectedProvenanceSource);
    });
  });

  describe('GIVEN a populated envelope that completes the body payload', (): void => {
    it('WHEN merging with an object shape THEN it validates the payload and preserves corrupt envelope siblings', async (): Promise<void> => {
      const corruptSource = '{ "request_id": "req_1", "body": { "id": "in_1", "amount_due": 100 }, "trace": { "source": "corrupt" } }';
      const populatedSource = '{ "body": { "status": "open" }, "trace": { "source": "populated" }, "ignored": true }';
      const corruptFile = await project.write('enveloped-corrupt.json', corruptSource);
      const populatedFile = await project.write('enveloped-populated.json', populatedSource);
      const base = mergeInput(project, populatedFile, invoiceSpec(project));
      const input: MergeInput = { ...base, corruptFile, objectShape: ' body ' };
      const body = { id: 'in_1', amount_due: 100, status: 'open' };
      const trace = { source: 'corrupt' };
      const expected = {
        request_id: 'req_1',
        body,
        trace
      };

      const result = await mergeFixture(input);

      expect(result.value).toStrictEqual(expected);
      expect(result.filled).toStrictEqual(['body.status']);
    });

    it('WHEN the body violates the schema THEN it reports the payload path and writes neither artifact', async (): Promise<void> => {
      const corruptSource = '{ "body": { "id": "in_1", "amount_due": 100 } }';
      const populatedSource = '{ "body": { "status": "paid" } }';
      const corruptFile = await project.write('invalid-enveloped-corrupt.json', corruptSource);
      const populatedFile = await project.write('invalid-enveloped-populated.json', populatedSource);
      const base = mergeInput(project, populatedFile, invoiceSpec(project));
      const input: MergeInput = { ...base, corruptFile, objectShape: 'body' };

      await expect(mergeFixture(input)).rejects.toThrow('/status: must be equal to one of the allowed values');
      await expect(access(project.outFile)).rejects.toThrow('ENOENT');
      await expect(access(project.provenanceFile)).rejects.toThrow('ENOENT');
    });
  });

  describe('GIVEN the original fixture the corrupt one was cut from', (): void => {
    it('WHEN merging THEN the written JSON follows the original key order', async (): Promise<void> => {
      const base = mergeInput(project, project.populatedFile, undefined);
      const original = { status: 'draft', id: 'in_1', amount_due: 0 };
      const input: MergeInput = { ...base, original };
      const expected = { status: 'open', id: 'in_1', amount_due: 100 };
      const expectedJson = `${JSON.stringify(expected, null, 2)}\n`;

      const result = await mergeFixture(input);

      await expect(readFile(result.outFile, 'utf8')).resolves.toBe(expectedJson);
    });
  });

  describe('GIVEN an envelope whose payload is a root array', (): void => {
    it('WHEN merging with an object shape THEN it prefixes filled element paths without an extra dot', async (): Promise<void> => {
      const corruptFile = await project.write('array-corrupt.json', '{ "body": [{ "id": "in_1" }] }');
      const populatedFile = await project.write('array-populated.json', '{ "body": [{ "status": "open" }] }');
      const base = mergeInput(project, populatedFile, undefined);
      const input: MergeInput = { ...base, corruptFile, objectShape: 'body' };

      const result = await mergeFixture(input);

      expect(result.filled).toStrictEqual(['body[0].status']);
    });
  });

  describe('GIVEN a corrupt fixture without the configured envelope', (): void => {
    it('WHEN merging THEN it rejects the missing object shape', async (): Promise<void> => {
      const corruptFile = await project.write('root-corrupt.json', '{ "id": "in_1", "amount_due": 100 }');
      const base = mergeInput(project, project.populatedFile, undefined);
      const input: MergeInput = { ...base, corruptFile, objectShape: 'body' };

      await expect(mergeFixture(input)).rejects.toThrow('fixture has no own property "body" for object-shape');
    });
  });

  describe('GIVEN a populated fixture without the configured envelope', (): void => {
    it('WHEN merging THEN it rejects the missing object shape', async (): Promise<void> => {
      const corruptFile = await project.write('body-corrupt.json', '{ "body": { "id": "in_1", "amount_due": 100 } }');
      const populatedFile = await project.write('root-populated.json', '{ "status": "open" }');
      const base = mergeInput(project, populatedFile, undefined);
      const input: MergeInput = { ...base, corruptFile, objectShape: 'body' };

      await expect(mergeFixture(input)).rejects.toThrow('fixture has no own property "body" for object-shape');
    });
  });

  describe('GIVEN a required property still absent after the merge', (): void => {
    it('WHEN merging THEN it reports the document root path', async (): Promise<void> => {
      const corruptFile = await project.write('bare.json', '{ "id": "in_1" }');
      const populatedFile = await project.write('status.json', '{ "status": "open" }');
      const base = mergeInput(project, populatedFile, invoiceSpec(project));
      const input: MergeInput = { ...base, corruptFile };

      await expect(mergeFixture(input)).rejects.toThrow("/: must have required property 'amount_due'");
    });
  });

  describe('GIVEN repeated merges for one endpoint', (): void => {
    it('WHEN the content changes THEN the artifact name stays stable and the checksum changes', async (): Promise<void> => {
      const input = mergeInput(project, project.populatedFile, undefined);

      const first = await mergeFixture(input);
      const second = await mergeFixture(input);
      const draftFile = await project.write('draft.json', '{ "status": "draft" }');
      const changedInput = mergeInput(project, draftFile, undefined);
      const changed = await mergeFixture(changedInput);

      expect(second).toStrictEqual(first);
      expect(changed.outFile).toBe(first.outFile);
      expect(changed.provenanceFile).toBe(first.provenanceFile);
      expect(changed.provenance.sha256).not.toBe(first.provenance.sha256);
    });
  });
});
