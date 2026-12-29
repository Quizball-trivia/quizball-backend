import { it, expect } from 'vitest'; import { expectSliced } from './sliced.js';
it('catches work done in one go', () => { expect(() => expectSliced([26.5])).toThrow(); expect(() => expectSliced([90, 1, 1])).toThrow(); expectSliced([24.5, 10, 9, 9, 8]); });
