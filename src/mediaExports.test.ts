/**
 * The public-media helpers `/core` exports: exactly this set of values from the media module, each reachable from
 * `@vectros-ai/react/core`.
 */
import { describe, expect, it } from 'vitest';
import * as core from './core';
import * as media from './media';

const MEDIA_VALUES = [
  'MediaUploadError',
  'isHeicMedia',
  'mediaHead',
  'mediaTypeFromFileName',
  'prepareMediaForUpload',
  'uploadMedia',
  'waitForMedia',
];

describe('/core media exports', () => {
  it('the media module exports exactly the documented values', () => {
    expect(Object.keys(media).sort()).toEqual([...MEDIA_VALUES].sort());
  });

  it('/core exports each of them, as the same value', () => {
    const exported = core as unknown as Record<string, unknown>;
    const values = media as unknown as Record<string, unknown>;
    for (const name of MEDIA_VALUES) {
      expect(exported[name], name).toBeDefined();
      expect(exported[name], name).toBe(values[name]);
    }
  });
});
