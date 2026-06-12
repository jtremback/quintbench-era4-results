import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { default as AutocompletePrompt } from '../../src/prompts/autocomplete.js';
import { MockReadable } from '../mock-readable.js';
import { MockWritable } from '../mock-writable.js';

describe('AutocompletePrompt async options', () => {
	let input: MockReadable;
	let output: MockWritable;

	beforeEach(() => {
		input = new MockReadable();
		output = new MockWritable();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	test('detects async function and starts loading on user input', async () => {
		let resolveFetch: (opts: any[]) => void;
		const fetchPromise = new Promise<any[]>((resolve) => {
			resolveFetch = resolve;
		});

		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: async (_search: string) => fetchPromise,
			debounceMs: 0,
		});
		instance.prompt();

		// Simulate user typing via userInput event
		instance.emit('userInput', 'a');
		await vi.runAllTimersAsync();

		// loading should be true while fetch is pending
		expect(instance.loading).toBe(true);
		expect(instance.filteredOptions).toEqual([]);

		// Resolve the fetch
		resolveFetch!([{ value: 'apple', label: 'Apple' }]);
		await fetchPromise;
		await Promise.resolve();

		expect(instance.loading).toBe(false);
		expect(instance.filteredOptions).toEqual([{ value: 'apple', label: 'Apple' }]);
	});

	test('detects zero-parameter async function', async () => {
		let resolveFetch: (opts: any[]) => void;
		const fetchPromise = new Promise<any[]>((resolve) => {
			resolveFetch = resolve;
		});

		// Zero-parameter async function
		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: async () => fetchPromise,
			debounceMs: 0,
		});
		instance.prompt();

		instance.emit('userInput', 'a');
		await vi.runAllTimersAsync();

		// Should be loading
		expect(instance.loading).toBe(true);

		resolveFetch!([{ value: 'apple', label: 'Apple' }]);
		await fetchPromise;
		await Promise.resolve();

		expect(instance.loading).toBe(false);
		expect(instance.filteredOptions).toEqual([{ value: 'apple', label: 'Apple' }]);
	});

	test('stale results are discarded when new fetch starts', async () => {
		let resolveFirst: (opts: any[]) => void;
		let resolveSecond: (opts: any[]) => void;
		const firstFetch = new Promise<any[]>((resolve) => {
			resolveFirst = resolve;
		});
		const secondFetch = new Promise<any[]>((resolve) => {
			resolveSecond = resolve;
		});

		let callCount = 0;
		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: async (_search: string) => {
				callCount++;
				if (callCount === 1) return firstFetch;
				return secondFetch;
			},
			debounceMs: 0,
		});
		instance.prompt();

		// First search
		instance.emit('userInput', 'a');
		await vi.runAllTimersAsync();
		expect(instance.loading).toBe(true);

		// Second search (before first resolves) — aborts first
		instance.emit('userInput', 'ab');
		await vi.runAllTimersAsync();
		expect(instance.loading).toBe(true);

		// Resolve first (stale) — result should be discarded
		resolveFirst!([{ value: 'stale', label: 'Stale Result' }]);
		await firstFetch;
		await Promise.resolve();

		// filteredOptions should NOT be updated with stale result
		expect(instance.filteredOptions).toEqual([]);

		// Resolve second (current)
		resolveSecond!([{ value: 'apple', label: 'Apple' }]);
		await secondFetch;
		await Promise.resolve();

		expect(instance.filteredOptions).toEqual([{ value: 'apple', label: 'Apple' }]);
		expect(instance.loading).toBe(false);
	});

	test('AbortError is silently ignored (loading set false, no loadError)', async () => {
		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: async (_search: string, { signal }: { signal: AbortSignal }) => {
				return new Promise<any[]>((_, reject) => {
					signal.addEventListener('abort', () => {
						const err = new Error('Aborted');
						err.name = 'AbortError';
						reject(err);
					});
				});
			},
			debounceMs: 0,
		});
		instance.prompt();

		// Start first fetch
		instance.emit('userInput', 'a');
		await vi.runAllTimersAsync();
		expect(instance.loading).toBe(true);

		// Start second fetch (aborts first)
		instance.emit('userInput', 'ab');
		await vi.runAllTimersAsync();

		// First fetch was aborted — should be silently ignored
		await Promise.resolve();
		await Promise.resolve();

		expect(instance.loadError).toBeNull();
		// Second fetch still loading
		expect(instance.loading).toBe(true);
	});

	test('non-abort error sets loadError', async () => {
		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: async (_search: string) => {
				throw new Error('Network error');
			},
			debounceMs: 0,
			maxRetries: 0,
		});
		instance.prompt();

		instance.emit('userInput', 'a');
		await vi.runAllTimersAsync();
		await Promise.resolve();

		expect(instance.loading).toBe(false);
		expect(instance.loadError).toBe('Network error');
	});

	test('minSearchLength suppresses fetch for short input', async () => {
		const fetchPromise = new Promise<any[]>((_resolve) => {});
		const fetchFn = vi.fn().mockReturnValue(fetchPromise);

		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: fetchFn,
			debounceMs: 0,
			minSearchLength: 3,
		});
		instance.prompt();

		// Single char — should NOT fetch
		instance.emit('userInput', 'a');
		await vi.runAllTimersAsync();
		await Promise.resolve();

		expect(instance.searchTooShort).toBe(true);
		expect(instance.loading).toBe(false);
		expect(instance.filteredOptions).toEqual([]);

		// Two chars — still too short
		instance.emit('userInput', 'ap');
		await vi.runAllTimersAsync();
		expect(instance.searchTooShort).toBe(true);
		expect(instance.loading).toBe(false);

		// Three chars — should fetch
		instance.emit('userInput', 'app');
		await vi.advanceTimersByTimeAsync(0);

		expect(instance.searchTooShort).toBe(false);
		expect(instance.loading).toBe(true);
	});

	test('empty input always fetches regardless of minSearchLength', async () => {
		let fetchCalled = false;
		const fetchPromise = new Promise<any[]>((_resolve) => {});

		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: (_search: string) => {
				fetchCalled = true;
				return fetchPromise;
			},
			debounceMs: 0,
			minSearchLength: 3,
		});
		instance.prompt();

		// Empty input — should always fetch regardless of minSearchLength
		instance.emit('userInput', '');
		await vi.advanceTimersByTimeAsync(0);

		expect(fetchCalled).toBe(true);
		expect(instance.searchTooShort).toBe(false);
		expect(instance.loading).toBe(true);
	});

	test('retry on failure with linear backoff', async () => {
		let callCount = 0;
		let resolveThird: (opts: any[]) => void;
		const thirdFetch = new Promise<any[]>((resolve) => {
			resolveThird = resolve;
		});

		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: async (_search: string) => {
				callCount++;
				if (callCount < 3) throw new Error('Retry needed');
				return thirdFetch; // third call returns pending promise
			},
			debounceMs: 0,
			maxRetries: 2,
			retryDelay: 100,
			retryBackoff: 'linear',
		});
		instance.prompt();

		instance.emit('userInput', 'a');
		// Advance past debounce (0ms) to fire first fetch
		await vi.advanceTimersByTimeAsync(0);
		await Promise.resolve(); // flush microtasks — first attempt fails, retry timer set
		await Promise.resolve(); // extra flush

		// First attempt failed, retry scheduled
		expect(instance.retryCount).toBe(1);
		expect(instance.loading).toBe(true);

		// Advance past retry delay (100ms) to fire second attempt
		await vi.advanceTimersByTimeAsync(100);
		await Promise.resolve(); // flush — second attempt fails, retry timer set
		await Promise.resolve();

		expect(instance.retryCount).toBe(2);
		expect(instance.loading).toBe(true);

		// Advance past retry delay again for third attempt
		await vi.advanceTimersByTimeAsync(100);
		await Promise.resolve(); // third call starts, returns thirdFetch (pending)
		await Promise.resolve();

		// Third attempt is in progress
		expect(instance.loading).toBe(true);

		// Resolve third attempt
		resolveThird!([{ value: 'apple', label: 'Apple' }]);
		await thirdFetch;
		await Promise.resolve();

		expect(instance.loading).toBe(false);
		expect(instance.loadError).toBeNull();
		expect(instance.filteredOptions).toEqual([{ value: 'apple', label: 'Apple' }]);
	});

	test('fallbackOptions shown after all retries exhausted', async () => {
		const fallback = [{ value: 'fallback', label: 'Fallback' }];
		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: async () => {
				throw new Error('Always fails');
			},
			debounceMs: 0,
			maxRetries: 1,
			retryDelay: 100,
			fallbackOptions: fallback,
		});
		instance.prompt();

		instance.emit('userInput', 'a');
		await vi.advanceTimersByTimeAsync(0);
		await Promise.resolve();
		await Promise.resolve();

		// First attempt failed, retry timer set
		expect(instance.retryCount).toBe(1);

		await vi.advanceTimersByTimeAsync(100);
		await Promise.resolve();
		await Promise.resolve();

		// Second attempt (last retry) also failed
		expect(instance.loadError).toBe('Always fails');
		expect(instance.filteredOptions).toEqual(fallback);
	});

	test('cache prevents duplicate fetches', async () => {
		let fetchCount = 0;
		let resolveFirst: (opts: any[]) => void;
		const firstFetch = new Promise<any[]>((resolve) => {
			resolveFirst = resolve;
		});

		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: async (_search: string) => {
				fetchCount++;
				if (_search === 'a' && fetchCount === 1) return firstFetch;
				return [{ value: 'apple', label: 'Apple' }];
			},
			debounceMs: 0,
			cacheResults: true,
		});
		instance.prompt();

		// First fetch for 'a'
		instance.emit('userInput', 'a');
		await vi.advanceTimersByTimeAsync(0);
		// loading=true, fetch started

		resolveFirst!([{ value: 'apple', label: 'Apple' }]);
		await firstFetch;
		await Promise.resolve();

		expect(fetchCount).toBe(1);
		expect(instance.filteredOptions).toEqual([{ value: 'apple', label: 'Apple' }]);

		// Change to different input
		instance.emit('userInput', 'b');
		await vi.advanceTimersByTimeAsync(0);
		await Promise.resolve();

		expect(fetchCount).toBe(2);

		// Back to 'a' — should hit cache
		instance.emit('userInput', 'a');
		await vi.advanceTimersByTimeAsync(0);
		await Promise.resolve();

		expect(fetchCount).toBe(2); // still 2 — cache hit for 'a'
		expect(instance.filteredOptions).toEqual([{ value: 'apple', label: 'Apple' }]);
	});

	test('searchTooShort entering aborts in-flight fetch', async () => {
		let signalAborted = false;
		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: async (_search: string, { signal }: { signal: AbortSignal }) => {
				signal.addEventListener('abort', () => {
					signalAborted = true;
				});
				return new Promise<any[]>(() => {}); // never resolves
			},
			debounceMs: 0,
			minSearchLength: 3,
		});
		instance.prompt();

		// 3 chars: fetch starts
		instance.emit('userInput', 'abc');
		await vi.runAllTimersAsync();
		expect(instance.loading).toBe(true);

		// Back to 2 chars: should abort
		instance.emit('userInput', 'ab');
		await vi.runAllTimersAsync();
		await Promise.resolve();

		expect(signalAborted).toBe(true);
		expect(instance.loading).toBe(false);
		expect(instance.searchTooShort).toBe(true);
	});

	test('on finalize, loading is reset and fetch is aborted', async () => {
		let signalAborted = false;
		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: async (_search: string, { signal }: { signal: AbortSignal }) => {
				signal.addEventListener('abort', () => {
					signalAborted = true;
				});
				return new Promise<any[]>(() => {}); // never resolves
			},
			debounceMs: 0,
		});
		instance.prompt();

		instance.emit('userInput', 'a');
		await vi.runAllTimersAsync();
		expect(instance.loading).toBe(true);

		// Submit (triggers finalize which calls #clearAsyncState)
		input.emit('keypress', '', { name: 'return' });
		await Promise.resolve();

		expect(signalAborted).toBe(true);
		expect(instance.loading).toBe(false);
	});

	test('debounce prevents rapid-fire fetches', async () => {
		let fetchCount = 0;
		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: async (_search: string) => {
				fetchCount++;
				return [];
			},
			debounceMs: 200,
		});
		instance.prompt();

		// Type rapidly
		instance.emit('userInput', 'a');
		instance.emit('userInput', 'ap');
		instance.emit('userInput', 'app');
		instance.emit('userInput', 'appl');

		// Advance only 100ms (not past debounce)
		await vi.advanceTimersByTimeAsync(100);
		expect(fetchCount).toBe(0);

		// Advance past debounce
		await vi.advanceTimersByTimeAsync(200);
		await Promise.resolve();
		expect(fetchCount).toBe(1); // only one fetch fired
	});

	test('loadingMinDuration keeps loading true for minimum duration', async () => {
		// Use a manually-controlled fetch that resolves immediately once called
		let resolveFetch: (opts: any[]) => void;
		const fetchPromise = new Promise<any[]>((resolve) => {
			resolveFetch = resolve;
		});

		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: (_search: string) => {
				// Resolve immediately (sync-style via Promise.resolve)
				resolveFetch([{ value: 'fast', label: 'Fast' }]);
				return fetchPromise;
			},
			debounceMs: 0,
			loadingMinDuration: 500,
		});
		instance.prompt();

		instance.emit('userInput', 'a');
		// Fire debounce (0ms): startFetch, loading=true, fetch called, Promise registered
		await vi.advanceTimersByTimeAsync(0);
		// Flush microtasks: fetch resolves, minDuration timer (500ms) set, loading stays true
		await Promise.resolve();
		await Promise.resolve();

		// Advance only 200ms (not past 500ms min duration)
		await vi.advanceTimersByTimeAsync(200);
		await Promise.resolve();
		expect(instance.loading).toBe(true);

		// Advance remaining 300ms
		await vi.advanceTimersByTimeAsync(300);
		await Promise.resolve();

		expect(instance.loading).toBe(false);
		expect(instance.filteredOptions).toEqual([{ value: 'fast', label: 'Fast' }]);
	});

	test('exponential retry backoff doubles delay', async () => {
		const delays: number[] = [];
		let lastFailTime = 0;

		const instance = new AutocompletePrompt({
			input,
			output,
			render: () => 'render',
			options: async (_search: string) => {
				const now = Date.now();
				if (lastFailTime > 0) {
					delays.push(now - lastFailTime);
				}
				lastFailTime = now;
				throw new Error('Fail');
			},
			debounceMs: 0,
			maxRetries: 2,
			retryDelay: 100,
			retryBackoff: 'exponential',
		});
		instance.prompt();

		instance.emit('userInput', 'a');
		await vi.advanceTimersByTimeAsync(0);
		await Promise.resolve();
		await Promise.resolve();

		// After first failure, retry in 100ms (attempt=0, delay = 100 * 2^0 = 100)
		await vi.advanceTimersByTimeAsync(100);
		await Promise.resolve();
		await Promise.resolve();

		// After second failure, retry in 200ms (attempt=1, delay = 100 * 2^1 = 200)
		await vi.advanceTimersByTimeAsync(200);
		await Promise.resolve();
		await Promise.resolve();

		// After third failure (exhausted), loadError set
		expect(instance.loadError).toBe('Fail');
		expect(delays.length).toBeGreaterThanOrEqual(2);
		// Second retry should have taken ~200ms (exponential)
		expect(delays[1]).toBeGreaterThanOrEqual(190);
	});
});
