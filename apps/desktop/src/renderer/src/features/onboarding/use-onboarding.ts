import type {McpCatalogEntry} from '@n8n-werk/protocol';
import type {ImportScan} from '@n8n-werk/protocol/host-api/imports';
import type {AppSettings} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

import {useMcpCatalogWithStatus} from '@/features/mcp/use-mcp-catalog';
import {useMcpView} from '@/features/mcp/use-mcp-view';
import {host, local} from '@/lib/host';
import {telemetry} from '@/lib/telemetry';
import {
  type ColorMode,
  getColorMode,
  getThemePreference,
  setThemePreference,
  subscribeTheme,
  type ThemePreference,
} from '@/lib/theme';

import {hasNewItems} from './import-choices';
import {computeSteps, nextStep, prevStep, type StepId} from './steps';
import {useModelConnect} from './use-model-connect';

export function useOnboarding({
  settings,
  onSettings,
  onDone,
  initialStep = 'welcome',
}: {
  settings: AppSettings;
  onSettings: (s: AppSettings) => void;
  onDone: () => void;
  initialStep?: StepId;
}) {
  const mc = useModelConnect({settings, onSettings});
  const {busy, run, credentialId, needsModel, showOthers, setShowOthers} = mc;

  /** What other coding agents here have to bring over; looked up at once, so it's known by the time a model is set. */
  const [scan, setScan] = useState<ImportScan | null>(null);
  const [scanLoaded, setScanLoaded] = useState(() => !local());
  const [current, setCurrent] = useState<StepId>(initialStep);

  const [mode, setMode] = useState<ColorMode>(getColorMode);
  const [themePref, setThemePref] =
    useState<ThemePreference>(getThemePreference);

  const mcp = useMcpView();
  const {catalog: mcpCatalog, loaded: mcpCatalogLoaded} =
    useMcpCatalogWithStatus({});

  const mcpEntries = useMemo(
    () => mcpCatalog?.entries ?? [],
    [mcpCatalog?.entries],
  );

  const mountedRef = useRef(true);
  const startedTrackedRef = useRef(false);
  const lastViewedStepRef = useRef<StepId | null>(null);
  const completedTrackedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Stay in sync with OS color scheme changes when preference is 'system'.
  useEffect(
    () =>
      subscribeTheme(() => {
        setMode(getColorMode());
        setThemePref(getThemePreference());
      }),
    [],
  );

  // Look up the local import scan on mount.
  useEffect(() => {
    const api = local();
    if (!api) return;
    let active = true;

    void api
      .scanImports()
      .then(result => {
        if (active) setScan(result);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setScanLoaded(true);
      });

    return () => {
      active = false;
    };
  }, []);

  const pickTheme = useCallback((pref: ThemePreference) => {
    setThemePreference(pref);
    setThemePref(pref);
    setMode(getColorMode());
  }, []);

  const canImport = scan !== null && hasNewItems(scan);
  const showTools = useMemo(
    () => mcpEntries.some(e => e.source === 'curated' && !e.config.command),
    [mcpEntries],
  );

  // Only include the model picker step once a non-major provider is actually connected (so "Set up later" skips it).
  const steps = useMemo(
    () =>
      computeSteps({
        needsModel:
          (needsModel && credentialId !== null) || current === 'model',
        showTools,
        canImport,
      }),
    [needsModel, credentialId, current, showTools, canImport],
  );

  const stepIndex = steps.indexOf(current);

  const readyForStart = scanLoaded && mcpCatalogLoaded;

  const trackStarted = useCallback(() => {
    if (startedTrackedRef.current) return;
    startedTrackedRef.current = true;
    telemetry.track('onboarding_started', {
      initial_step: initialStep,
      step_count: steps.length,
    });
  }, [initialStep, steps.length]);

  const trackCurrentStepViewed = useCallback(() => {
    if (lastViewedStepRef.current === current) return;
    lastViewedStepRef.current = current;
    telemetry.track('onboarding_step_viewed', {
      step: current,
      step_index: stepIndex,
    });
  }, [current, stepIndex]);

  useEffect(() => {
    if (!readyForStart) return;
    trackStarted();
  }, [readyForStart, trackStarted]);

  useEffect(() => {
    if (!startedTrackedRef.current || completedTrackedRef.current) return;
    trackCurrentStepViewed();
  }, [readyForStart, trackCurrentStepViewed]);

  /**
   * Opens the Personal workspace (making it when missing) and hands over to Home. A remote host has no folder of its own
   * for one (its projects are git repositories), so there Home starts with no project.
   */
  const finish = useCallback(
    async (importedFrom?: string) => {
      if (!completedTrackedRef.current) {
        trackStarted();
        trackCurrentStepViewed();
        completedTrackedRef.current = true;

        telemetry.track('onboarding_completed', {
          imported_from: importedFrom || 'none',
          providers_configured_count: settings.credentials.length,
          mcp_servers_count: mcp.view?.servers.length ?? 0,
        });
      }

      if (local()) await host.createPersonalWorkspace();
      if (mountedRef.current) onDone();
    },
    [
      trackStarted,
      trackCurrentStepViewed,
      onDone,
      settings.credentials.length,
      mcp.view?.servers.length,
    ],
  );

  const advanceFrom = useCallback(
    async (
      from: StepId,
      importedFrom?: string,
      options?: {skipped?: boolean; provider?: string; authMode?: string},
    ) => {
      trackStarted();
      trackCurrentStepViewed();
      telemetry.track('onboarding_step_completed', {
        step: from,
        ...(options?.skipped ? {skipped: true} : {}),
        ...(options?.provider ? {provider: options.provider} : {}),
        ...(options?.authMode ? {auth_mode: options.authMode} : {}),
      });

      const next = nextStep(steps, from);
      if (next) setCurrent(next);
      else await finish(importedFrom);
    },
    [trackStarted, trackCurrentStepViewed, steps, finish],
  );

  const connect = useCallback(async () => {
    const outcome = await mc.connect();
    if (!mountedRef.current) return;
    const stepMeta = {provider: mc.provider, authMode: mc.effectiveAuthMode};

    if (outcome === 'pick-model') {
      telemetry.track('onboarding_step_completed', {
        step: 'connect',
        provider: stepMeta.provider,
        auth_mode: stepMeta.authMode,
      });

      setCurrent('model');
    } else if (outcome === 'done') {
      await run(() => advanceFrom('connect', undefined, stepMeta));
    }
  }, [mc, run, advanceFrom]);

  const chooseModel = useCallback(async () => {
    if (await mc.chooseModel()) await run(() => advanceFrom('model'));
  }, [mc, run, advanceFrom]);

  const saveMcpServer = useCallback(
    async (entry: McpCatalogEntry) => {
      await mcp.send({
        type: 'mcp.save',
        name: entry.server,
        config: entry.config,
      });
    },
    [mcp],
  );

  const signInMcpServer = useCallback(
    async (name: string) => {
      await mcp.send({type: 'mcp.signIn', name});
    },
    [mcp],
  );

  const cancelMcpSignIn = useCallback(
    async (name: string) => {
      await mcp.send({type: 'mcp.cancelSignIn', name});
    },
    [mcp],
  );

  const restartMcpServer = useCallback(
    async (name: string) => {
      await mcp.send({type: 'mcp.restart', name});
    },
    [mcp],
  );

  const signOutMcpServer = useCallback(
    async (name: string) => {
      await mcp.send({type: 'mcp.signOut', name});
    },
    [mcp],
  );

  const removeMcpServer = useCallback(
    async (name: string) => {
      await mcp.send({type: 'mcp.remove', name});
    },
    [mcp],
  );

  const importSignInFile = useCallback(
    async (file: string) => {
      await mcp.send({type: 'mcp.importClients', file});
    },
    [mcp],
  );

  const goBack = useCallback(() => {
    if (busy) return;

    if (current === 'connect' && showOthers) {
      setShowOthers(false);

      return;
    }

    const prev = prevStep(steps, current);
    if (prev) setCurrent(prev);
  }, [busy, current, showOthers, setShowOthers, steps]);

  return {
    // Steps
    steps,
    stepIndex,
    current,
    setCurrent,
    goBack,
    advanceFrom,
    finish,

    // Theme
    mode,
    themePref,
    pickTheme,

    // Connect & Model
    ...mc,
    connect,
    chooseModel,

    // Tools (MCP)
    mcpEntries,
    mcpView: mcp.view,
    saveMcpServer,
    signInMcpServer,
    cancelMcpSignIn,
    restartMcpServer,
    signOutMcpServer,
    removeMcpServer,
    importSignInFile,

    // Import
    scan,
  };
}
