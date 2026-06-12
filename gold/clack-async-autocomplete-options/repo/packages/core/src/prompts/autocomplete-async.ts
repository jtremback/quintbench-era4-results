export const DEFAULT_DEBOUNCE_MS = 200;
export const DEFAULT_MAX_CACHE_SIZE = 50;
export const DEFAULT_RETRY_DELAY = 1000;
export const DEFAULT_LOADING_MIN_DURATION = 0;

export type RetryBackoff = 'linear' | 'exponential';

export function computeRetryDelay(
	baseDelay: number,
	attempt: number,
	backoff: RetryBackoff
): number {
	if (backoff === 'exponential') {
		return baseDelay * 2 ** (attempt - 1);
	}
	return baseDelay;
}

export type AsyncResolver<T> = (
	search: string,
	opts: { signal: AbortSignal }
) => Promise<T[]>;

export function isThenable<T>(value: unknown): value is PromiseLike<T> {
	if (value === null || value === undefined) {
		return false;
	}
	const maybeObject = value as { then?: unknown };
	return typeof maybeObject.then === 'function';
}

export function clearTimer(timer: ReturnType<typeof setTimeout> | undefined): undefined {
	if (timer !== undefined) {
		clearTimeout(timer);
	}
	return undefined;
}

export function abortAndClear(
	controller: AbortController | undefined
): undefined {
	if (controller) {
		controller.abort();
	}
	return undefined;
}

export function shouldEnforceMinSearchLength(
	search: string,
	minSearchLength: number
): boolean {
	return search.length > 0 && minSearchLength > 0 && search.length < minSearchLength;
}

export function withBoundedCacheSet<T>(
	cache: Map<string, T[]>,
	key: string,
	value: T[],
	maxCacheSize: number
): void {
	if (maxCacheSize <= 0) {
		return;
	}
	if (cache.size >= maxCacheSize) {
		const oldestKey = cache.keys().next().value;
		if (oldestKey !== undefined) {
			cache.delete(oldestKey);
		}
	}
	cache.set(key, value);
}

export function toLoadError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function isAbortError(error: unknown): boolean {
	if (!error || typeof error !== 'object') {
		return false;
	}
	const maybeError = error as { name?: unknown };
	return maybeError.name === 'AbortError';
}
