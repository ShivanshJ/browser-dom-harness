import type { AppMap, AppMapAction, AppMapPage, ToolResult } from '../core/types.js';

export interface MapSearchMatch {
  kind: 'page' | 'surface' | 'element' | 'action';
  path?: string;
  name: string;
  snippet: string;
}

const MAP_STALENESS_NOTE =
  'Map elements are hints and may be stale. Confirm the element exists in inspect_dom before acting on it or telling the user about it.';

function includesFolded(haystack: string | undefined, needle: string): boolean {
  return typeof haystack === 'string' && haystack.toLowerCase().includes(needle);
}

/**
 * Searches pages, surfaces, elements, and API actions inside an in-memory AppMap.
 */
export function searchMap(
  appMap: AppMap,
  query: string,
  limit = 10,
): ToolResult<{ query: string; matches: MapSearchMatch[]; note?: string }> {
  if (typeof query !== 'string') {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: 'search_map requires a string "query" argument.',
    };
  }

  if (!Number.isInteger(limit) || limit < 1) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: 'search_map "limit" must be a positive integer.',
    };
  }

  const needle = query.trim().toLowerCase();
  if (!needle) {
    return { ok: true, result: { query, matches: [] } };
  }

  const matches: MapSearchMatch[] = [];

  for (const page of appMap.pages) {
    if (
      includesFolded(page.path, needle) ||
      includesFolded(page.title, needle) ||
      includesFolded(page.description, needle)
    ) {
      matches.push({
        kind: 'page',
        path: page.path,
        name: page.title || page.path,
        snippet: `${page.path} — ${page.description}`,
      });
    }

    for (const surface of page.surfaces ?? []) {
      if (
        includesFolded(surface.name, needle) ||
        includesFolded(surface.description, needle)
      ) {
        matches.push({
          kind: 'surface',
          path: page.path,
          name: surface.name,
          snippet: `${page.path} > ${surface.name}: ${surface.description}`,
        });
      }

      for (const element of surface.elements ?? []) {
        if (includesFolded(element, needle)) {
          matches.push({
            kind: 'element',
            path: page.path,
            name: element,
            snippet: `${page.path} > ${surface.name} > ${element}`,
          });
        }
      }
    }
  }

  for (const action of appMap.actions) {
    if (
      includesFolded(action.name, needle) ||
      includesFolded(action.description, needle)
    ) {
      matches.push({
        kind: 'action',
        name: action.name,
        snippet: `${action.name}: ${action.description}`,
      });
    }
  }

  return {
    ok: true,
    result: {
      query,
      matches: matches.slice(0, limit),
      ...(matches.some((m) => m.kind === 'element') ? { note: MAP_STALENESS_NOTE } : {}),
    },
  };
}

/**
 * Looks up a page by exact path and resolves its referenced AppMapAction definitions.
 */
export function inspectPage(
  appMap: AppMap,
  path: string,
): ToolResult<AppMapPage & { resolvedActions: AppMapAction[] }> {
  if (typeof path !== 'string' || !path.trim()) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: 'inspect_page requires a non-empty string "path" argument.',
    };
  }

  const targetPath = path.trim();
  const page = appMap.pages.find((candidate) => candidate.path === targetPath);
  if (!page) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: `Unknown page path "${path}". Use search_map to find available pages.`,
    };
  }

  const actionByName = new Map(appMap.actions.map((action) => [action.name, action]));
  const seenNames = new Set<string>();
  const resolvedActions: AppMapAction[] = [];

  const collectActionNames = [
    ...(page.actions ?? []),
    ...(page.surfaces ?? []).flatMap((surface) => surface.actions ?? []),
  ];

  for (const actionName of collectActionNames) {
    if (seenNames.has(actionName)) {
      continue;
    }
    seenNames.add(actionName);
    const resolved = actionByName.get(actionName);
    if (resolved) {
      resolvedActions.push(resolved);
    }
  }

  return {
    ok: true,
    result: {
      ...page,
      resolvedActions,
    },
  };
}
