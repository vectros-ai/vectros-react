// ---------------------------------------------------------------------------
// React Query hooks over a public client: one public record, and a type's public records listed by one lookup field,
// page after page. They need a QueryClientProvider above them, as every query hook does, and take the client you
// created with createPublicClient, so one page can read from several app contexts, or for one visitor after another
// (each client's id is part of its cache keys, and names the visitor when the key requires tokens). They do not retry on their own: the client already retries a 429 or a 5xx answer.
// ---------------------------------------------------------------------------

import { useInfiniteQuery, useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import type { PublicClient, PublicListOptions, PublicRecord, PublicRecordPage } from './publicClient';

/** The query key prefix every public-read hook uses: invalidate `['vectros-public']` to refetch them all. */
export const PUBLIC_QUERY_KEY = 'vectros-public';

/**
 * The app's own default `placeholderData` (`keepPreviousData`, for example), held back when the answer on screen came from another client:
 * after a change of visitor or app context, the previous one's data must not stay up while the new read runs.
 */
function usePlaceholder(client: PublicClient, queryKey: QueryKey) {
  const inherited: unknown = useQueryClient().defaultQueryOptions({ queryKey }).placeholderData;
  if (typeof inherited !== 'function') return {};
  return {
    placeholderData: (previous: unknown, query: { queryKey: QueryKey } | undefined): never =>
      (query !== undefined && query.queryKey[1] !== client.id ? undefined : inherited(previous, query)) as never,
  };
}

/** One public record. Pass `publicId: undefined` to wait (the query stays disabled). */
export function usePublicRecord(client: PublicClient, type: string, publicId: string | undefined, options: { staleTimeMs?: number } = {}) {
  const queryKey = [PUBLIC_QUERY_KEY, client.id, 'record', type, publicId];
  return useQuery<PublicRecord>({
    ...usePlaceholder(client, queryKey),
    queryKey,
    queryFn: ({ signal }) => client.get(type, publicId as string, { abortSignal: signal }),
    enabled: typeof publicId === 'string' && publicId.length > 0,
    ...(options.staleTimeMs !== undefined ? { staleTime: options.staleTimeMs } : {}),
    retry: false,
  });
}

/** A type's public records listed by one published lookup field; `fetchNextPage` loads the next page while `hasNextPage`. */
export function usePublicList(client: PublicClient, type: string, options: Omit<PublicListOptions, 'cursor'>, query: { staleTimeMs?: number } = {}) {
  const queryKey = [PUBLIC_QUERY_KEY, client.id, 'list', type, options.by, options.limit];
  return useInfiniteQuery<PublicRecordPage, Error, { pages: PublicRecordPage[] }, unknown[], string | undefined>({
    ...usePlaceholder(client, queryKey),
    queryKey,
    retry: false,
    queryFn: ({ pageParam, signal }) => client.list(type, { ...options, ...(pageParam ? { cursor: pageParam } : {}) }, { abortSignal: signal }),
    initialPageParam: undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    ...(query.staleTimeMs !== undefined ? { staleTime: query.staleTimeMs } : {}),
  });
}
