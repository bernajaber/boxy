import type {ModArtifactContribution} from '@n8n-werk/protocol/host-api/mods';
import {useCallback, useMemo} from 'react';

import {isTabOf, useKeptByKey} from '@/lib/kept-tabs';

export interface ModArtifactTab {
  kind: 'mod-artifact';
  id: string;
  modId: string;
  artifactId: string;
  title: string;
  icon?: string;
  instanceKey?: string;
  params?: Record<string, unknown>;
}

const PREFIX = 'mod-artifact:';

function modArtifactTabId(
  modId: string,
  artifactId: string,
  instanceKey?: string,
): string {
  return instanceKey
    ? `${PREFIX}${modId}:${artifactId}:${instanceKey}`
    : `${PREFIX}${modId}:${artifactId}`;
}

export function isModArtifactTabId(id: string): boolean {
  return id.startsWith(PREFIX);
}

const isModArtifactTab = (v: unknown): v is ModArtifactTab =>
  isTabOf('mod-artifact')(v) &&
  typeof (v as ModArtifactTab).modId === 'string' &&
  typeof (v as ModArtifactTab).artifactId === 'string';

export interface OpenModArtifactInput {
  modId: string;
  artifactId: string;
  title?: string;
  icon?: string;
  instanceKey?: string;
  params?: Record<string, unknown>;
}

/**
 * Thread-scoped mod artefact tabs kept per explorerKey (thread or workspace),
 * matching the persistence model of built-in artifact and file tabs.
 */
export function useModArtifactTabs(
  explorerKey: string | null,
  available: readonly ModArtifactContribution[],
) {
  const [byKey, setByKey] = useKeptByKey(
    'rokura.modArtifactTabs',
    isModArtifactTab,
  );

  const update = useCallback(
    (fn: (tabs: ModArtifactTab[]) => ModArtifactTab[]) => {
      if (!explorerKey) return;
      setByKey(prev =>
        new Map(prev).set(explorerKey, fn(prev.get(explorerKey) ?? [])),
      );
    },
    [explorerKey, setByKey],
  );

  const kept = useMemo(
    () => (explorerKey ? (byKey.get(explorerKey) ?? []) : []),
    [byKey, explorerKey],
  );

  const availableByKey = useMemo(
    () => new Map(available.map(a => [`${a.modId}:${a.id}`, a])),
    [available],
  );

  const tabs = useMemo(
    () =>
      kept
        .filter(t => availableByKey.has(`${t.modId}:${t.artifactId}`))
        .map(t => {
          const def = availableByKey.get(`${t.modId}:${t.artifactId}`);

          return def
            ? {...t, icon: t.icon ?? def.icon, title: t.title || def.title}
            : t;
        }),
    [kept, availableByKey],
  );

  const has = useCallback((id: string) => kept.some(t => t.id === id), [kept]);

  const open = useCallback(
    (input: OpenModArtifactInput): string => {
      const def = availableByKey.get(`${input.modId}:${input.artifactId}`);
      const id = modArtifactTabId(
        input.modId,
        input.artifactId,
        input.instanceKey,
      );

      const tab: ModArtifactTab = {
        kind: 'mod-artifact',
        id,
        modId: input.modId,
        artifactId: input.artifactId,
        title: input.title ?? def?.title ?? input.artifactId,
        icon: input.icon ?? def?.icon,
        ...(input.instanceKey ? {instanceKey: input.instanceKey} : {}),
        ...(input.params ? {params: input.params} : {}),
      };

      update(list =>
        list.some(t => t.id === id)
          ? list.map(t => (t.id === id ? tab : t))
          : [...list, tab],
      );

      return id;
    },
    [availableByKey, update],
  );

  const close = useCallback(
    (id: string) => update(list => list.filter(t => t.id !== id)),
    [update],
  );

  const adopt = useCallback(
    (from: string, to: string) => {
      setByKey(prev => {
        const moving = prev.get(from);
        if (!moving?.length) return prev;
        const next = new Map(prev);
        next.delete(from);
        const keptTarget = prev.get(to) ?? [];
        const existingIds = new Set(keptTarget.map(t => t.id));

        return next.set(to, [
          ...moving.filter(t => !existingIds.has(t.id)),
          ...keptTarget,
        ]);
      });
    },
    [setByKey],
  );

  return {tabs, open, close, adopt, has};
}
