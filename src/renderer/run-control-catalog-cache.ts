import type { CapabilityEnvelope, ProviderContext } from '@shared/provider'
import type { AgentRunControlCatalog } from '@shared/runtime'
import {
  contextKey,
  isAuthoritativeRunControlCatalog,
  writeRunControlCatalogCache
} from './hooks/integration-model'

export const RUN_CONTROL_CATALOG_CACHE_LIMIT = 16

export type RunControlCatalogFetcher = (
  context: ProviderContext
) => Promise<CapabilityEnvelope<AgentRunControlCatalog>>

export interface RunControlCatalogCacheOptions {
  readonly maxEntries?: number
  readonly persist?: (catalogs: Map<string, CapabilityEnvelope<AgentRunControlCatalog>>) => void
}

export interface RunControlCatalogCache {
  /** 当前缓存的只读视图，供展示解析函数查询。 */
  readonly entries: ReadonlyMap<string, CapabilityEnvelope<AgentRunControlCatalog>>
  get(context: ProviderContext): CapabilityEnvelope<AgentRunControlCatalog> | undefined
  request(
    context: ProviderContext,
    fetcher: RunControlCatalogFetcher
  ): Promise<CapabilityEnvelope<AgentRunControlCatalog>>
}

export function createRunControlCatalogCache(
  initial: ReadonlyMap<string, CapabilityEnvelope<AgentRunControlCatalog>> = new Map(),
  options: RunControlCatalogCacheOptions = {}
): RunControlCatalogCache {
  const catalogs = new Map(initial)
  const requests = new Map<string, Promise<CapabilityEnvelope<AgentRunControlCatalog>>>()
  const maxEntries = Math.max(1, options.maxEntries ?? RUN_CONTROL_CATALOG_CACHE_LIMIT)
  const persist = options.persist ?? writeRunControlCatalogCache

  return {
    get entries() {
      return catalogs
    },
    get(context) {
      return catalogs.get(contextKey(context))
    },
    request(context, fetcher) {
      const key = contextKey(context)
      const pending = requests.get(key)
      if (pending) return pending
      let fetched: Promise<CapabilityEnvelope<AgentRunControlCatalog>>
      try {
        fetched = Promise.resolve(fetcher(context))
      } catch (error) {
        fetched = Promise.reject(error)
      }
      const request = fetched
        .then((result) => {
          if (isAuthoritativeRunControlCatalog(result)) {
            catalogs.delete(key)
            catalogs.set(key, result)
            while (catalogs.size > maxEntries) {
              const oldest = catalogs.keys().next().value
              if (oldest === undefined) break
              catalogs.delete(oldest)
            }
            persist(catalogs)
          }
          return result
        })
        .finally(() => {
          if (requests.get(key) === request) requests.delete(key)
        })
      requests.set(key, request)
      return request
    }
  }
}
