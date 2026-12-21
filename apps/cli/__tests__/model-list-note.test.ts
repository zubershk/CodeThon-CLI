import { describe, expect, it } from 'vitest';
import { modelListCredentialNote } from '../src/commands/model';

describe('model list credential note (#279)', () => {
  it('warns for hosted providers without a key', () => {
    expect(modelListCredentialNote('nvidia', false)).toContain('ct auth add');
    expect(modelListCredentialNote('openai', false)).toContain('OpenAI');
  });

  it('stays quiet when a key is available', () => {
    expect(modelListCredentialNote('nvidia', true)).toBeUndefined();
  });

  it('stays quiet for local providers that need no key', () => {
    expect(modelListCredentialNote('ollama', false)).toBeUndefined();
    expect(modelListCredentialNote('local-server', false)).toBeUndefined();
  });
});
