import { describe, expect, it } from 'vitest';
import type { VectrosClient } from '@vectros-ai/sdk';
import type { MediaClient } from './index';

// Compile-time check, run by the package's typecheck: a real SDK client fits the structural client the media helpers take.
describe('MediaClient', () => {
  it('a VectrosClient is assignable to it', () => {
    const fits = (client: VectrosClient): MediaClient => client;
    expect(typeof fits).toBe('function');
  });
});
