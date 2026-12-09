import { it } from 'bun:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { sanitizeProjectKey } from '../../server/http.ts';

it('normalizes arbitrary project keys idempotently', () => {
  fc.assert(
    fc.property(fc.string(), (input) => {
      const key = sanitizeProjectKey(input);
      assert.match(key, /^[A-Z0-9_]{0,20}$/);
      assert.equal(sanitizeProjectKey(key), key);
    })
  );
});
