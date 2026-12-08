import { describe, expect, it } from 'vitest';
import { resolveNsfwTags } from '../nsfw';

const detection = (label: string) => ({ label, score: 0.9, box: [0, 0, 1, 1] as [number, number, number, number] });

describe('resolveNsfwTags', () => {
  it('maps known labels and marks explicit ones', () => {
    expect(resolveNsfwTags([detection('FEMALE_GENITALIA_EXPOSED')])).toEqual({
      nsfw: true,
      tags: ['exposed_genital', 'nsfw'],
    });
  });

  it('never returns prototype-chain values for hostile labels', () => {
    for (const label of ['__proto__', 'constructor', 'toString']) {
      const result = resolveNsfwTags([detection(label)]);
      expect(result.nsfw).toBe(false);
      expect(result.tags).toEqual([]);
    }
  });
});
