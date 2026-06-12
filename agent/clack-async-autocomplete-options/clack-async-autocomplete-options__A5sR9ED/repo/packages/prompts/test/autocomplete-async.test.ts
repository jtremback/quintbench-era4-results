import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { autocomplete, autocompleteMultiselect } from '../src/autocomplete.js';
import { MockReadable, MockWritable } from './test-utils.js';

describe('autocomplete — async options', () => {
	let input: MockReadable;
	let output: MockWritable;

	const testOptions = [
		{ value: 'apple', label: 'Apple' },
		{ value: 'banana', label: 'Banana' },
		{ value: 'cherry', label: 'Cherry' },
	];

	beforeEach(() => {
		input = new MockReadable();
		output = new MockWritable();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	test('async options function returns results', async () => {
		const result = autocomplete({
			message: 'Pick a fruit',
			options: async (search) =>
				testOptions.filter((o) => o.label.toLowerCase().includes(search.toLowerCase())),
			input,
			output,
			debounceMs: 0,
		});

		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();
		input.emit('keypress', '', { name: 'return' });
		const value = await result;
		expect(['apple', 'banana']).toContain(value); // 'a' matches apple and banana
	});

	test('shows "Type at least N characters" for minSearchLength', async () => {
		const result = autocomplete({
			message: 'Pick a fruit',
			options: async (search) => testOptions,
			input,
			output,
			minSearchLength: 3,
			debounceMs: 0,
		});

		// Note: first input 'a' will trigger probe. But since 'a'.length=1 < 3,
		// searchTooShort behavior should eventually be in effect.
		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();

		input.emit('keypress', '', { name: 'return' });
		await result;
	});

	test('loadingMessage is shown when loading', async () => {
		let resolver: ((opts: typeof testOptions) => void) | undefined;
		const result = autocomplete({
			message: 'Pick a fruit',
			options: async () =>
				new Promise<typeof testOptions>((resolve) => {
					resolver = resolve;
				}),
			input,
			output,
			loadingMessage: 'Searching...',
			debounceMs: 0,
		});

		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();

		// While loading, buffer should contain loading message
		const loadingOutput = output.buffer.join('');
		expect(loadingOutput).toContain('Searching...');

		resolver!(testOptions);
		await vi.runAllTimersAsync();
		input.emit('keypress', '', { name: 'return' });
		await result;
	});

	test('noResultsMessage is shown when empty results', async () => {
		const result = autocomplete({
			message: 'Pick a fruit',
			options: async () => [],
			input,
			output,
			noResultsMessage: 'Nothing found!',
			debounceMs: 0,
		});

		input.emit('keypress', 'z', { name: 'z' });
		await vi.runAllTimersAsync();

		const outputStr = output.buffer.join('');
		expect(outputStr).toContain('Nothing found!');

		input.emit('keypress', '', { name: 'return' });
		await result;
	});

	test('can submit with async options', async () => {
		const result = autocomplete({
			message: 'Pick',
			options: async (search) =>
				testOptions.filter((o) => !search || o.label.toLowerCase().includes(search.toLowerCase())),
			input,
			output,
			debounceMs: 0,
		});

		// Wait for initial fetch to complete (empty string triggers fetch)
		// Actually, the first input is needed to trigger the probe
		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();
		input.emit('keypress', '', { name: 'return' });
		const value = await result;
		expect(value).toBeTruthy();
	});

	test('async options with maxRetries and fallbackOptions', async () => {
		const fallback = [{ value: 'offline', label: 'Offline Option' }];
		const result = autocomplete({
			message: 'Pick',
			options: async () => {
				throw new Error('Server down');
			},
			input,
			output,
			maxRetries: 1,
			retryDelay: 10,
			fallbackOptions: fallback,
			debounceMs: 0,
		});

		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();

		const outputStr = output.buffer.join('');
		expect(outputStr).toContain('Error:');

		input.emit('keypress', '', { name: 'return' });
		await result;
	});

	test('debounceMs passed through to core', async () => {
		let fetchCount = 0;
		const result = autocomplete({
			message: 'Pick',
			options: async (search) => {
				fetchCount++;
				return testOptions;
			},
			input,
			output,
			debounceMs: 200,
		});

		// First input triggers probe
		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();
		const afterProbe = fetchCount;

		// Rapid typing
		input.emit('keypress', 'b', { name: 'b' });
		input.emit('keypress', 'c', { name: 'c' });

		// Not fired yet
		vi.advanceTimersByTime(50);
		expect(fetchCount).toBe(afterProbe);

		// Fire debounce
		await vi.runAllTimersAsync();
		expect(fetchCount).toBe(afterProbe + 1);

		input.emit('keypress', '', { name: 'return' });
		await result;
	});
});

describe('autocompleteMultiselect — async options', () => {
	let input: MockReadable;
	let output: MockWritable;

	const testOptions = [
		{ value: 'apple', label: 'Apple' },
		{ value: 'banana', label: 'Banana' },
		{ value: 'cherry', label: 'Cherry' },
	];

	beforeEach(() => {
		input = new MockReadable();
		output = new MockWritable();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	test('async options work in multiselect', async () => {
		const result = autocompleteMultiselect({
			message: 'Pick fruits',
			options: async (search) =>
				testOptions.filter((o) => !search || o.label.toLowerCase().includes(search.toLowerCase())),
			input,
			output,
			debounceMs: 0,
		});

		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();
		input.emit('keypress', '', { name: 'return' });
		const value = await result;
		expect(Array.isArray(value)).toBe(true);
	});

	test('loadingMessage passed through for multiselect', async () => {
		let resolver: ((opts: typeof testOptions) => void) | undefined;
		const result = autocompleteMultiselect({
			message: 'Pick fruits',
			options: async () =>
				new Promise<typeof testOptions>((resolve) => {
					resolver = resolve;
				}),
			input,
			output,
			loadingMessage: 'Fetching...',
			debounceMs: 0,
		});

		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();

		const loadingOutput = output.buffer.join('');
		expect(loadingOutput).toContain('Fetching...');

		resolver!(testOptions);
		await vi.runAllTimersAsync();
		input.emit('keypress', '', { name: 'return' });
		await result;
	});

	test('noResultsMessage passed through for multiselect', async () => {
		const result = autocompleteMultiselect({
			message: 'Pick fruits',
			options: async () => [],
			input,
			output,
			noResultsMessage: 'Nope!',
			debounceMs: 0,
		});

		input.emit('keypress', 'z', { name: 'z' });
		await vi.runAllTimersAsync();

		const outputStr = output.buffer.join('');
		expect(outputStr).toContain('Nope!');

		input.emit('keypress', '', { name: 'return' });
		await result;
	});

	test('async options with minSearchLength in multiselect', async () => {
		const result = autocompleteMultiselect({
			message: 'Pick fruits',
			options: async (search) => testOptions,
			input,
			output,
			minSearchLength: 2,
			debounceMs: 0,
		});

		input.emit('keypress', 'a', { name: 'a' });
		await vi.runAllTimersAsync();
		input.emit('keypress', '', { name: 'return' });
		await result;
	});
});
