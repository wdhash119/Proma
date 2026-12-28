/**
 * 内置引擎适配器注册表（8 个引擎）。
 */

import type { WebSearchProviderId } from '@proma/shared'
import type { WebSearchProviderAdapter } from '../types'
import { bingHtmlAdapter } from './bing-html'
import { bochaAdapter } from './bocha'
import { braveAdapter } from './brave'
import { duckDuckGoAdapter } from './duckduckgo'
import { exaAdapter } from './exa'
import { searxngAdapter } from './searxng'
import { serperAdapter } from './serper'
import { tavilyAdapter } from './tavily'

export const WEB_SEARCH_PROVIDER_ADAPTERS: Record<WebSearchProviderId, WebSearchProviderAdapter> = {
  tavily: tavilyAdapter,
  brave: braveAdapter,
  exa: exaAdapter,
  serper: serperAdapter,
  bocha: bochaAdapter,
  searxng: searxngAdapter,
  duckduckgo: duckDuckGoAdapter,
  bing_html: bingHtmlAdapter,
}

export function getWebSearchProviderAdapter(id: WebSearchProviderId): WebSearchProviderAdapter {
  return WEB_SEARCH_PROVIDER_ADAPTERS[id]
}
