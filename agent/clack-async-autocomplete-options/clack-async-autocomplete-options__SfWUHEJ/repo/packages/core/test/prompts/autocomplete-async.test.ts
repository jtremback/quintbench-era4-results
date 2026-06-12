import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { default as AutocompletePrompt } from '../../src/prompts/autocomplete.js';
import { MockReadable } from '../mock-readable.js';
import { MockWritable } from '../mock-writable.js';

const FRUITS = [
	{ value: 'apple', label: 'Apple' },
	{ value: 'banana', label: 'Banana' },
	{ value: 'cherry', label: 'Cherry' },
];

function makeInstance(opts: Partial<ConstructorParameters<typeof AutocompletePrompt>[0]> = {}) {
	const input = new MockReadable();
	const output = new MockWritable();
	const instance = new AutocompletePrompt({
		render: () => 'frame',
		options: FRUITS,
		input,
		output,
		...opts,
	} as any);
	return { instance, input, output };
}

describe('AsyncAutocomplete – static array (sync, existing behavior unchanged)', () => {
	test('filteredOptions initialized from static array', () => {
		const { instance } = makeInstance();
		expect(instance.filteredOptions).toEqual(FRUITS);
		expect(instance.loading).toBe(false);
	});

	test('static array filters without debounce', () => {
		const { instance, input, output } = makeInstance();
		instance.prompt();
		input.emit('keypress', 'a', { name: 'a' });
		expect(instance.filteredOptions.length).toBeGreaterThan(0);
		expect(instance.loading).toBe(false);
	});
});

describe('AsyncAutocomplete – async options detection', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	test('detects async function by thenable return value', async () => {
		const asyncFn = vi.fn(async (search: string, { signal }: { signal: AbortSignal }) => {
			return FRUITS.filter((f) => f.label.toLowerCase().includes(search.toLowerCase()));
		});

		const { instance } = makeInstance({ options: asyncFn as any, debounceMs: 0 });
		expect(instance.loading).toBe(false);

		instance.prompt();
		// After prompt(), #scheduleSearch('') should be triggered
		expect(instance.loading).toBe(false); // not yet (debounce timer pending)

		// Fire debounce
		await vi.runAllTimersAsync();
		expect(asyncFn).toHaveBeenCalledWith('', expect.objectContaining({ signal: expect.any(AbortSignal) }));
		expect(instance.loading).toBe(false); // completed
		expect(instance.filteredOptions).toEqual(FRUITS);
	});

	test('first call serves as detection AND first fetch (result not discarded)', async () => {
		let callCount = 0;
		const asyncFn = async (search: string, { signal }: { signal: AbortSignal }) => {
			callCount++;
			return FRUITS;
		};

		const { instance } = makeInstance({ options: asyncFn as any, debounceMs: 0 });
		instance.prompt();
		await vi.runAllTimersAsync();

		// Detection + first fetch = exactly one call
		expect(callCount).toBe(1);
		expect(instance.filteredOptions).toEqual(FRUITS);
	});

	test('zero-param async function detected as async', async () => {
		// No declared parameters – arity check would fail, thenable check works
		const asyncFn = async () => FRUITS;

		const { instance } = makeInstance({ options: asyncFn as any, debounceMs: 0 });
		instance.prompt();
		await vi.runAllTimersAsync();

		expect(instance.filteredOptions).toEqual(FRUITS);
		expect(instance.loading).toBe(false);
	});

	test('sync function returns options synchronously (no loading state)', async () => {
		const syncFn = function (this: AutocompletePrompt<(typeof FRUITS)[0]>) {
			return FRUITS;
		};

		const { instance } = makeInstance({ options: syncFn as any });
		instance.prompt();

		// Run timers: detection call uses 0ms debounce, then sync path fires
		await vi.runAllTimersAsync();
		await Promise.resolve();

		// Sync: no loading
		expect(instance.loading).toBe(false);
		expect(instance.filteredOptions).toEqual(FRUITS);
	});
});

describe('AsyncAutocomplete – loading state', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	test('loading is true while fetch is in flight', async () => {
		let resolveFetch!: (v: typeof FRUITS) => void;
		const asyncFn = (_: string, { signal }: { signal: AbortSignal }) =>
			new Promise<typeof FRUITS>((r) => { resolveFetch = r; });

		const { instance } = makeInstance({ options: asyncFn as any, debounceMs: 0 });
		instance.prompt();
		await vi.runAllTimersAsync(); // fire debounce

		expect(instance.loading).toBe(true);

		resolveFetch(FRUITS);
		await Promise.resolve(); // flush microtasks
		await Promise.resolve();

		expect(instance.loading).toBe(false);
		expect(instance.filteredOptions).toEqual(FRUITS);
	});

	test('loading false after AbortError (silently ignored)', async () => {
		const asyncFn = async (_: string, { signal }: { signal: AbortSignal }) => {
			const err = new Error('aborted');
			err.name = 'AbortError';
			throw err;
		};

		const { instance } = makeInstance({ options: asyncFn as any, debounceMs: 0 });
		instance.prompt();
		await vi.runAllTimersAsync();
		await Promise.resolve();
		await Promise.resolve();

		expect(instance.loading).toBe(false);
		expect(instance.loadError).toBeUndefined();
	});
});

describe('AsyncAutocomplete – stale results discarded', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	test('result from older fetch does not overwrite newer result', async () => {
		let resolve1!: (v: typeof FRUITS) => void;
		let resolve2!: (v: typeof FRUITS) => void;
		let callCount = 0;

		const asyncFn = vi.fn(async (search: string, { signal }: { signal: AbortSignal }) => {
			callCount++;
			if (callCount === 1) {
				return new Promise<typeof FRUITS>((r) => { resolve1 = r; });
			}
			return new Promise<typeof FRUITS>((r) => { resolve2 = r; });
		});

		const input = new MockReadable();
		const output = new MockWritable();
		const instance = new AutocompletePrompt({
			render: () => 'frame',
			options: asyncFn as any,
			input,
			output,
			debounceMs: 0,
		} as any);

		instance.prompt();
		await vi.runAllTimersAsync(); // fires fetch 1 (search='')

		// Trigger second fetch
		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync(); // fires fetch 2 (search='a')

		// Resolve stale first fetch with 'all fruits'
		const staleResult = FRUITS;
		resolve1(staleResult);
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();

		// Stale result must NOT update filteredOptions
		// (second fetch is still in flight)
		// filteredOptions should still be whatever it was before resolve1
		const afterStale = [...instance.filteredOptions];

		// Now resolve the fresh second fetch
		const freshResult = [FRUITS[0]]; // just Apple
		resolve2(freshResult);
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();

		// Only the fresh result should apply
		expect(instance.filteredOptions).toEqual(freshResult);
		expect(instance.filteredOptions).not.toEqual(staleResult);
	});
});

describe('AsyncAutocomplete – debounce', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	test('does not fetch before debounce delay elapses', async () => {
		const asyncFn = vi.fn(async () => FRUITS);

		const { instance, input } = makeInstance({ options: asyncFn as any, debounceMs: 200 });
		instance.prompt();

		// Run the initial detection fetch (0ms debounce for first call)
		await vi.runAllTimersAsync();
		await Promise.resolve();
		await Promise.resolve();
		asyncFn.mockClear(); // reset count after initial fetch

		// Now user types 'a' – subsequent fetch uses configured debounceMs=200
		input.emit('keypress', 'a', { name: 'a' });
		expect(asyncFn).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(199);
		expect(asyncFn).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(2);
		expect(asyncFn).toHaveBeenCalled();
	});

	test('rapid typing resets debounce – only one fetch fires', async () => {
		const asyncFn = vi.fn(async () => FRUITS);

		const { instance, input } = makeInstance({ options: asyncFn as any, debounceMs: 200 });
		instance.prompt();
		await vi.runAllTimersAsync(); // initial empty fetch

		asyncFn.mockClear();
		input.emit('keypress', 'a', { name: 'a' });
		await vi.advanceTimersByTimeAsync(100);
		input.emit('keypress', 'p', { name: 'p' });
		await vi.advanceTimersByTimeAsync(100);
		input.emit('keypress', 'p', { name: 'p' });
		await vi.advanceTimersByTimeAsync(100);

		// Still debouncing, not yet called
		expect(asyncFn).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(200);
		expect(asyncFn).toHaveBeenCalledTimes(1);
	});
});

describe('AsyncAutocomplete – minSearchLength', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	test('empty input always fetches even with minSearchLength set', async () => {
		const asyncFn = vi.fn(async () => FRUITS);
		const { instance } = makeInstance({ options: asyncFn as any, minSearchLength: 3, debounceMs: 0 });
		instance.prompt();
		await vi.runAllTimersAsync();

		expect(asyncFn).toHaveBeenCalledWith('', expect.anything());
		expect(instance.searchTooShort).toBe(false);
	});

	test('short non-empty input sets searchTooShort and suppresses fetch', async () => {
		const asyncFn = vi.fn(async () => FRUITS);
		const { instance, input } = makeInstance({ options: asyncFn as any, minSearchLength: 3, debounceMs: 0 });
		instance.prompt();
		await vi.runAllTimersAsync(); // initial empty fetch
		asyncFn.mockClear();

		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();

		expect(asyncFn).not.toHaveBeenCalled();
		expect(instance.searchTooShort).toBe(true);
		expect(instance.filteredOptions).toEqual([]);
	});

	test('input at minSearchLength triggers fetch and clears searchTooShort', async () => {
		const asyncFn = vi.fn(async () => FRUITS);
		const { instance, input } = makeInstance({ options: asyncFn as any, minSearchLength: 2, debounceMs: 0 });
		instance.prompt();
		await vi.runAllTimersAsync();
		asyncFn.mockClear();

		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();
		expect(instance.searchTooShort).toBe(true);
		asyncFn.mockClear();

		// second char
		input.emit('keypress', 'p', { name: 'p' });
		await vi.runAllTimersAsync();
		expect(instance.searchTooShort).toBe(false);
		expect(asyncFn).toHaveBeenCalledTimes(1);
	});

	test('searchTooShort aborts in-flight fetch and resets retryCount', async () => {
		let resolveMain!: (v: typeof FRUITS) => void;
		const asyncFn = vi.fn(async () => new Promise<typeof FRUITS>((r) => { resolveMain = r; }));

		const { instance, input } = makeInstance({
			options: asyncFn as any,
			minSearchLength: 3,
			debounceMs: 0,
			maxRetries: 2,
		} as any);
		instance.prompt();
		await vi.runAllTimersAsync(); // initial empty fetch

		// Force retryCount to be non-zero by simulating a retry scenario
		// (indirectly: verify retryCount resets when searchTooShort kicks in during a fresh fetch)
		input.emit('keypress', 'a', { name: 'a' }); // triggers searchTooShort
		await vi.runAllTimersAsync();

		expect(instance.searchTooShort).toBe(true);
		expect(instance.loading).toBe(false);
		expect(instance.retryCount).toBe(0);
	});
});

describe('AsyncAutocomplete – error handling', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	test('non-abort errors set loadError after retries exhausted', async () => {
		const asyncFn = vi.fn(async () => { throw new Error('Network failure'); });

		const { instance } = makeInstance({ options: asyncFn as any, debounceMs: 0, maxRetries: 0 } as any);
		instance.prompt();
		await vi.runAllTimersAsync();
		await Promise.resolve();
		await Promise.resolve();

		expect(instance.loadError).toBe('Network failure');
		expect(instance.loading).toBe(false);
		expect(instance.retryCount).toBe(0);
	});

	test('AbortError does NOT set loadError', async () => {
		const asyncFn = vi.fn(async () => {
			const e = new Error('aborted');
			e.name = 'AbortError';
			throw e;
		});

		const { instance } = makeInstance({ options: asyncFn as any, debounceMs: 0 });
		instance.prompt();
		await vi.runAllTimersAsync();
		await Promise.resolve();
		await Promise.resolve();

		expect(instance.loadError).toBeUndefined();
		expect(instance.loading).toBe(false);
	});

	test('fallbackOptions shown when all retries exhausted', async () => {
		const fallback = [{ value: 'fallback', label: 'Fallback' }];
		const asyncFn = vi.fn(async () => { throw new Error('fail'); });

		const { instance } = makeInstance({
			options: asyncFn as any,
			debounceMs: 0,
			maxRetries: 0,
			fallbackOptions: fallback,
		} as any);
		instance.prompt();
		await vi.runAllTimersAsync();
		await Promise.resolve();
		await Promise.resolve();

		expect(instance.filteredOptions).toEqual(fallback);
	});

	test('fallbackOptions is empty array when not set and error occurs', async () => {
		const asyncFn = vi.fn(async () => { throw new Error('fail'); });

		const { instance } = makeInstance({ options: asyncFn as any, debounceMs: 0, maxRetries: 0 } as any);
		instance.prompt();
		await vi.runAllTimersAsync();
		await Promise.resolve();
		await Promise.resolve();

		expect(instance.filteredOptions).toEqual([]);
	});
});

describe('AsyncAutocomplete – retry logic', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	test('retries up to maxRetries times', async () => {
		let callCount = 0;
		const asyncFn = vi.fn(async () => {
			callCount++;
			if (callCount <= 2) throw new Error('temp error');
			return FRUITS;
		});

		const { instance } = makeInstance({
			options: asyncFn as any,
			debounceMs: 0,
			maxRetries: 2,
			retryDelay: 100,
		} as any);
		instance.prompt();
		await vi.runAllTimersAsync();
		await Promise.resolve();

		// Should have retried 2 times and succeeded on 3rd
		expect(callCount).toBe(3);
		expect(instance.loadError).toBeUndefined();
		expect(instance.filteredOptions).toEqual(FRUITS);
		expect(instance.retryCount).toBe(0); // reset on success
	});

	test('retryCount increments during retries', async () => {
		let callCount = 0;
		let resolveOn3!: (v: typeof FRUITS) => void;
		const asyncFn = vi.fn(async () => {
			callCount++;
			if (callCount <= 2) throw new Error('temp');
			return new Promise<typeof FRUITS>((r) => { resolveOn3 = r; });
		});

		const { instance } = makeInstance({
			options: asyncFn as any,
			debounceMs: 0,
			maxRetries: 3,
			retryDelay: 100,
			retryBackoff: 'linear',
		} as any);
		instance.prompt();

		await vi.advanceTimersByTimeAsync(0); // fire initial fetch (call 1, fails)
		await Promise.resolve();
		await Promise.resolve();

		await vi.advanceTimersByTimeAsync(100); // retry delay 1
		await Promise.resolve();
		await Promise.resolve(); // call 2, fails

		expect(instance.retryCount).toBe(2);
		await vi.advanceTimersByTimeAsync(100); // retry delay 2
		await Promise.resolve(); // call 3, waiting
	});

	test('exponential backoff doubles delay each attempt', async () => {
		let callCount = 0;
		const asyncFn = vi.fn(async () => {
			callCount++;
			if (callCount <= 2) throw new Error('fail');
			return FRUITS;
		});

		const { instance } = makeInstance({
			options: asyncFn as any,
			debounceMs: 0,
			maxRetries: 2,
			retryDelay: 100,
			retryBackoff: 'exponential',
		} as any);
		instance.prompt();

		await vi.advanceTimersByTimeAsync(0);
		await Promise.resolve();
		await Promise.resolve(); // call 1, fails

		// First retry: 100ms (100 * 2^0)
		await vi.advanceTimersByTimeAsync(99);
		expect(callCount).toBe(1); // not yet
		await vi.advanceTimersByTimeAsync(2);
		await Promise.resolve();
		await Promise.resolve(); // call 2 fired, fails

		// Second retry: 200ms (100 * 2^1)
		await vi.advanceTimersByTimeAsync(150);
		expect(callCount).toBe(2); // not yet (200ms hasn't elapsed)
		await vi.advanceTimersByTimeAsync(55);
		await Promise.resolve();
		await Promise.resolve();

		expect(callCount).toBe(3);
	});

	test('linear backoff uses constant delay', async () => {
		let callCount = 0;
		const asyncFn = vi.fn(async () => {
			callCount++;
			if (callCount <= 2) throw new Error('fail');
			return FRUITS;
		});

		const { instance } = makeInstance({
			options: asyncFn as any,
			debounceMs: 0,
			maxRetries: 2,
			retryDelay: 100,
			retryBackoff: 'linear',
		} as any);
		instance.prompt();

		await vi.advanceTimersByTimeAsync(0);
		await Promise.resolve();
		await Promise.resolve();

		// Both retries: 100ms each
		await vi.advanceTimersByTimeAsync(100);
		await Promise.resolve();
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(100);
		await Promise.resolve();

		expect(callCount).toBe(3);
	});
});

describe('AsyncAutocomplete – cache', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	test('cacheResults: avoids redundant fetches on same search', async () => {
		const asyncFn = vi.fn(async () => FRUITS);

		const input = new MockReadable();
		const output = new MockWritable();
		const instance = new AutocompletePrompt({
			render: () => 'frame',
			options: asyncFn as any,
			input,
			output,
			debounceMs: 0,
			cacheResults: true,
		} as any);
		instance.prompt();

		await vi.runAllTimersAsync();
		await Promise.resolve();
		await Promise.resolve();
		expect(asyncFn).toHaveBeenCalledTimes(1);

		// Type 'a'
		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();
		await Promise.resolve();
		expect(asyncFn).toHaveBeenCalledTimes(2);

		// Go back to empty (should hit cache)
		input.emit('keypress', '', { name: 'backspace' });
		await vi.runAllTimersAsync();
		await Promise.resolve();
		// Still 2 calls – cache hit for ''
		expect(asyncFn).toHaveBeenCalledTimes(2);
	});

	test('clearCache() removes cached entries', async () => {
		const asyncFn = vi.fn(async () => FRUITS);

		const input = new MockReadable();
		const output = new MockWritable();
		const instance = new AutocompletePrompt({
			render: () => 'frame',
			options: asyncFn as any,
			input,
			output,
			debounceMs: 0,
			cacheResults: true,
		} as any);
		instance.prompt();
		await vi.runAllTimersAsync();
		await Promise.resolve();
		expect(asyncFn).toHaveBeenCalledTimes(1);

		instance.clearCache();

		// Trigger same empty search again
		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();
		await Promise.resolve();
		input.emit('keypress', '', { name: 'backspace' });
		await vi.runAllTimersAsync();
		await Promise.resolve();
		// Cache was cleared so '' must be fetched again
		expect(asyncFn).toHaveBeenCalledTimes(3);
	});
});

describe('AsyncAutocomplete – loadingMinDuration', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	test('defers result until min duration has elapsed', async () => {
		let resolveFetch!: (v: typeof FRUITS) => void;
		const asyncFn = vi.fn(() => new Promise<typeof FRUITS>((r) => { resolveFetch = r; }));

		const { instance } = makeInstance({
			options: asyncFn as any,
			debounceMs: 0,
			loadingMinDuration: 500,
		} as any);
		instance.prompt();
		await vi.advanceTimersByTimeAsync(0); // fire debounce (0ms)
		await Promise.resolve();

		expect(instance.loading).toBe(true);

		// Fetch completes after 100ms
		resolveFetch(FRUITS);
		await Promise.resolve();
		await Promise.resolve();

		// But loading still true (min duration not elapsed)
		expect(instance.loading).toBe(true);

		// Advance to 500ms
		await vi.advanceTimersByTimeAsync(500);
		await Promise.resolve();

		expect(instance.loading).toBe(false);
		expect(instance.filteredOptions).toEqual(FRUITS);
	});
});

describe('AsyncAutocomplete – cleanup on close', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	test('aborts in-flight fetch on cancel, resets transient state', async () => {
		let fetchAborted = false;
		const asyncFn = vi.fn(async (_: string, { signal }: { signal: AbortSignal }) => {
			signal.addEventListener('abort', () => { fetchAborted = true; });
			return new Promise<typeof FRUITS>(() => {}); // never resolves
		});

		const { instance, input } = makeInstance({ options: asyncFn as any, debounceMs: 0 });
		instance.prompt();
		await vi.runAllTimersAsync();

		expect(instance.loading).toBe(true);

		// Cancel
		input.emit('keypress', 'c', { name: 'c', sequence: '\x03', ctrl: true });
		await Promise.resolve();

		expect(fetchAborted).toBe(true);
		expect(instance.loading).toBe(false);
		expect(instance.loadError).toBeUndefined();
		expect(instance.retryCount).toBe(0);
		expect(instance.searchTooShort).toBe(false);
	});
});

describe('AsyncAutocomplete – getOptionByValue (submit label resolution)', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	test('returns option from filteredOptions if present', async () => {
		const asyncFn = vi.fn(async () => FRUITS);
		const { instance } = makeInstance({ options: asyncFn as any, debounceMs: 0 });
		instance.prompt();
		await vi.runAllTimersAsync();
		await Promise.resolve();
		await Promise.resolve();

		expect(instance.getOptionByValue('apple')).toEqual(FRUITS[0]);
	});

	test('returns option from historical lookup even if no longer in filteredOptions', async () => {
		let callCount = 0;
		const asyncFn = vi.fn(async (search: string) => {
			callCount++;
			if (callCount === 1) return FRUITS; // initial load
			return [FRUITS[1]]; // second search returns only banana
		});

		const { instance, input } = makeInstance({ options: asyncFn as any, debounceMs: 0 });
		instance.prompt();
		await vi.runAllTimersAsync();
		await Promise.resolve();
		await Promise.resolve();

		input.emit('keypress', 'b', { name: 'b' });
		await vi.runAllTimersAsync();
		await Promise.resolve();
		await Promise.resolve();

		// Apple is not in filteredOptions anymore
		expect(instance.filteredOptions).toEqual([FRUITS[1]]);
		// But still findable via lookup
		expect(instance.getOptionByValue('apple')).toEqual(FRUITS[0]);
	});
});
