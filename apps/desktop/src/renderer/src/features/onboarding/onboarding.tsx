import type {AppSettings} from '@n8n-werk/protocol/host-api/types';
import {ArrowLeftIcon} from 'lucide-react';
import {useEffect} from 'react';

import {AppearanceStep} from './appearance-step';
import {ConnectStep} from './connect-step';
import {ImportStep} from './import-step';
import {ModelStep} from './model-step';
import {Progress} from './progress';
import type {StepId} from './steps';
import {ToolsStep} from './tools-step';
import {useOnboarding} from './use-onboarding';
import {WelcomeStep} from './welcome-step';

/**
 * First-run setup: pick appearance, connect an AI provider (auto-selecting a default model for major providers),
 * optionally connect curated MCP apps, and bring over what other coding agents on this computer have set up.
 * Writes through the same calls as Settings, so leaving halfway keeps what was set up.
 */
export function Onboarding({
  settings,
  onSettings,
  onDone,
  initialStep = 'welcome',
}: {
  settings: AppSettings;
  onSettings: (s: AppSettings) => void;
  onDone: () => void;
  /** Where setup opens; previews jump straight to a step. */
  initialStep?: StepId;
}) {
  const ob = useOnboarding({settings, onSettings, onDone, initialStep});
  const {busy, current, advanceFrom, goBack} = ob;

  // Keyboard navigation: Enter advances on welcome/appearance, Esc steps back (closing subviews first).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (busy) return;

      if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;

        if (current === 'welcome') {
          e.preventDefault();
          void advanceFrom('welcome');
        } else if (current === 'appearance') {
          e.preventDefault();
          void advanceFrom('appearance');
        }
      } else if (e.key === 'Escape' && current !== 'welcome') {
        e.preventDefault();
        goBack();
      }
    };

    window.addEventListener('keydown', onKeyDown);

    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, current, advanceFrom, goBack]);

  const isLastStep = ob.stepIndex === ob.steps.length - 1;

  const skipStep =
    ob.current === 'connect' && !ob.connected
      ? () =>
          void ob.run(() =>
            ob.advanceFrom('connect', undefined, {skipped: true}),
          )
      : ob.current === 'tools'
        ? () =>
            void ob.run(() =>
              ob.advanceFrom('tools', undefined, {skipped: true}),
            )
        : ob.current === 'import'
          ? () =>
              void ob.run(() =>
                ob.advanceFrom('import', undefined, {skipped: true}),
              )
          : null;

  return (
    <div className="relative flex h-full flex-col overflow-hidden text-ink [background:var(--color-canvas)]">
      {/* Subtle Linear-style top luminance */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[360px]"
        style={{
          background:
            ob.mode === 'dark'
              ? 'radial-gradient(50% 60% at 50% 0%, rgba(255,255,255,0.055) 0%, rgba(255,255,255,0) 100%)'
              : 'radial-gradient(50% 60% at 50% 0%, rgba(0,0,0,0.035) 0%, rgba(0,0,0,0) 100%)',
        }}
      />

      {/* Clean drag region: kept clear of macOS traffic lights, compact on mobile */}
      <header className="relative z-10 h-6 shrink-0 pt-[env(safe-area-inset-top)] [-webkit-app-region:drag] sm:h-12" />

      {/* Main centered stage */}
      <main className="relative z-10 flex min-h-0 flex-1 flex-col items-center overflow-x-hidden overflow-y-auto px-4 pb-8 sm:px-6">
        <div className="my-auto flex w-full flex-col items-center">
          {ob.current === 'welcome' && (
            <WelcomeStep onStart={() => void ob.advanceFrom('welcome')} />
          )}

          {ob.current === 'appearance' && (
            <AppearanceStep
              mode={ob.mode}
              preference={ob.themePref}
              onPick={ob.pickTheme}
              onNext={() => void ob.advanceFrom('appearance')}
            />
          )}

          {ob.current === 'connect' && (
            <ConnectStep
              provider={ob.provider}
              providerName={ob.providerInfo.name}
              keyUrl={ob.providerInfo.keyUrl}
              shownTabs={ob.shownTabs}
              allProviders={ob.allProviders}
              authMode={ob.authMode}
              onAuthModeChange={ob.handleAuthModeChange}
              apiKey={ob.apiKey}
              baseURL={ob.baseURL}
              showOthers={ob.showOthers}
              onShowOthersChange={ob.setShowOthers}
              onPickProvider={id => ob.pickProvider(id)}
              onKeyChange={ob.handleKeyChange}
              onBaseURLChange={ob.handleBaseURLChange}
              connected={ob.connected}
              connectedModel={ob.connectedModel}
              connectedProviders={ob.connectedProviders}
              connectedAccount={ob.connectedAccount}
              detectedClaudeSession={ob.detectedClaudeSession}
              busy={ob.busy}
              locked={ob.locked}
              error={ob.error}
              errorInfo={ob.errorInfo}
              manualChatGpt={ob.manualChatGpt}
              manualCallbackUrl={ob.manualCallbackUrl}
              onManualCallbackUrlChange={ob.setManualCallbackUrl}
              onConnect={() => void ob.connect()}
              onCancelSignIn={ob.cancelSignIn}
              onContinue={() => {
                const meta = {
                  provider: ob.provider,
                  authMode: ob.effectiveAuthMode,
                };

                if (ob.needsModel) {
                  void ob.advanceFrom('connect', undefined, meta);
                } else {
                  void ob.run(async () => {
                    await ob.makeConnectionDefault();
                    await ob.advanceFrom('connect', undefined, meta);
                  });
                }
              }}
            />
          )}

          {ob.current === 'model' && (
            <ModelStep
              provider={ob.provider}
              catalog={ob.catalog}
              modelId={ob.modelId}
              setModelId={ob.setModelId}
              busy={ob.busy}
              error={ob.error}
              onNext={() => void ob.chooseModel()}
            />
          )}

          {ob.current === 'tools' && (
            <ToolsStep
              entries={ob.mcpEntries}
              view={ob.mcpView}
              onSaveServer={ob.saveMcpServer}
              onSignInServer={ob.signInMcpServer}
              onCancelSignIn={ob.cancelMcpSignIn}
              onRestartServer={ob.restartMcpServer}
              onSignOutServer={ob.signOutMcpServer}
              onRemoveServer={ob.removeMcpServer}
              onImportSignInFile={ob.importSignInFile}
              isLastStep={isLastStep}
              busy={ob.busy}
              onContinue={() => void ob.run(() => ob.advanceFrom('tools'))}
            />
          )}

          {ob.current === 'import' && ob.scan && (
            <div
              key="import"
              className="flex w-full max-w-[480px] flex-col animate-in fade-in slide-in-from-bottom-2 duration-200"
            >
              <ImportStep
                scan={ob.scan}
                onFinish={(importedFrom, options) =>
                  ob.advanceFrom('import', importedFrom, options)
                }
              />
            </div>
          )}
        </div>
      </main>

      {/* Column-width footer: Back | Progress dots | Skip this step aligned to the centered stage */}
      <footer className="relative z-10 flex min-h-14 shrink-0 items-center justify-center px-4 pb-[env(safe-area-inset-bottom)] sm:px-6">
        <div className="grid w-full max-w-[460px] grid-cols-3 items-center gap-2">
          <div className="flex items-center justify-start">
            {ob.current !== 'welcome' && (
              <button
                type="button"
                disabled={ob.busy}
                onClick={goBack}
                className="-ml-2 inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-[13px] text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink disabled:opacity-50"
              >
                <ArrowLeftIcon className="size-3.5 shrink-0" />
                Back
              </button>
            )}
          </div>
          <div className="flex items-center justify-center">
            <Progress
              steps={ob.steps}
              index={ob.stepIndex}
              disabled={ob.busy}
              onSelect={step => ob.setCurrent(step)}
            />
          </div>
          <div className="flex items-center justify-end">
            {skipStep && (
              <button
                type="button"
                disabled={ob.busy}
                onClick={skipStep}
                className="-mr-2 whitespace-nowrap rounded-md px-2 py-1 text-[13px] text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink disabled:opacity-50"
              >
                Skip this step
              </button>
            )}
          </div>
        </div>
      </footer>
    </div>
  );
}
