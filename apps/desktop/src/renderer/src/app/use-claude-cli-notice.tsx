import type {LocalApi} from '@n8n-werk/protocol/host-api/ipc';
import {useEffect} from 'react';

import {ipcErrorMessage} from '@/lib/ipc-error';
import {dismissNotice, showNotice} from '@/lib/notify';

import {
  type ClaudeCliNoticePreference,
  isClaudeCliUpdateVerified,
  parseClaudeCliNoticePreference,
  serializeClaudeCliNoticePreference,
  shouldShowClaudeCliNotice,
  SNOOZE_30_DAYS_MS,
  SNOOZE_7_DAYS_MS,
} from './claude-cli-notice-logic';
import {
  refreshClaudeCliStatus,
  runClaudeCliUpdate,
} from './claude-cli-update-store';
import {ClaudeCliWhyTooltip} from './claude-cli-why-tooltip';

export const CLAUDE_CLI_NOTICE_ID = 'claude-cli-update';
const NOTICE_PREF_STORAGE_KEY = 'n8n-werk:claude-cli-dismissed-version';

/** The version offered in this session so switching threads does not re-trigger the notice. */
let offeredVersion: string | undefined;

function readNoticePreference(): ClaudeCliNoticePreference {
  try {
    return parseClaudeCliNoticePreference(
      localStorage.getItem(NOTICE_PREF_STORAGE_KEY),
    );
  } catch {
    return {};
  }
}

function saveNoticePreference(preference: ClaudeCliNoticePreference): void {
  try {
    localStorage.setItem(
      NOTICE_PREF_STORAGE_KEY,
      serializeClaudeCliNoticePreference(preference),
    );
  } catch {
    // Ignore storage errors (e.g. private mode / quota).
  }
}

/**
 * Quietly notifies the user once per Claude CLI release when they are using a Claude subscription model
 * and a newer Claude CLI is available. Users can dismiss this version, snooze for 7 or 30 days, or
 * disable the notice permanently.
 */
export function useClaudeCliNotice(
  local: LocalApi | undefined,
  claudeSubscriptionCredentialId: string | null,
): void {
  useEffect(() => {
    if (!local || !claudeSubscriptionCredentialId) return;

    let cancelled = false;

    const runUpdate = async (credentialId: string, targetVersion: string) => {
      showNotice({
        id: CLAUDE_CLI_NOTICE_ID,
        sticky: true,
        tone: 'busy',
        title: 'Updating Claude CLI…',
        lines: ['This may take a moment.'],
      });

      try {
        const next = await runClaudeCliUpdate(credentialId);

        if (
          !isClaudeCliUpdateVerified({
            installedVersion: next.installedVersion,
            targetVersion,
            updateAvailable: next.updateAvailable,
          })
        ) {
          offeredVersion = undefined;
          showNotice({
            id: CLAUDE_CLI_NOTICE_ID,
            sticky: true,
            tone: 'warning',
            title: next.installedVersion
              ? 'Claude CLI is still out of date'
              : 'Could not verify Claude CLI update',
            lines: [
              next.installedVersion
                ? `Still on v${next.installedVersion}. Try running "claude update" in your terminal.`
                : 'Could not verify the installed Claude CLI version.',
            ],
            actions: [
              {
                label: 'Dismiss',
                quiet: true,
                onClick: () => dismissNotice(CLAUDE_CLI_NOTICE_ID),
              },
            ],
          });

          return;
        }

        offeredVersion =
          next.latestVersion ?? next.installedVersion ?? undefined;

        if (next.modelsRefreshed === false) {
          showNotice({
            id: CLAUDE_CLI_NOTICE_ID,
            sticky: true,
            tone: 'warning',
            title: `Claude CLI updated to v${next.installedVersion}`,
            lines: [
              next.refreshError
                ? `Could not refresh models: ${next.refreshError}`
                : 'Could not refresh models automatically. Refresh in Settings › Models › Claude subscription.',
            ],
            actions: [
              {
                label: 'Dismiss',
                quiet: true,
                onClick: () => dismissNotice(CLAUDE_CLI_NOTICE_ID),
              },
            ],
          });

          return;
        }

        showNotice({
          id: CLAUDE_CLI_NOTICE_ID,
          tone: 'done',
          title: `Claude CLI updated to v${next.installedVersion}`,
          lines: ['Available Claude models have been refreshed.'],
        });
      } catch (err: unknown) {
        let handledErrorDismiss = false;
        showNotice({
          id: CLAUDE_CLI_NOTICE_ID,
          sticky: true,
          tone: 'error',
          title: 'Could not update Claude CLI',
          lines: [ipcErrorMessage(err)],
          actions: [
            {
              label: 'Dismiss',
              quiet: true,
              onClick: () => {
                handledErrorDismiss = true;
                saveNoticePreference({dismissedVersion: targetVersion});
                dismissNotice(CLAUDE_CLI_NOTICE_ID);
              },
            },
          ],
          onDismiss: () => {
            if (!handledErrorDismiss) {
              saveNoticePreference({dismissedVersion: targetVersion});
            }
          },
        });
      }
    };

    void refreshClaudeCliStatus()
      .then(status => {
        if (cancelled || !status) return;

        const latest = status.latestVersion;
        const preference = readNoticePreference();

        if (
          !latest ||
          !shouldShowClaudeCliNotice({
            updateAvailable: status.updateAvailable,
            latestVersion: latest,
            preference,
            offeredVersion,
          })
        ) {
          return;
        }

        offeredVersion = latest;

        let handledDismiss = false;

        const dismissWith = (nextPreference: ClaudeCliNoticePreference) => {
          handledDismiss = true;
          saveNoticePreference(nextPreference);
          dismissNotice(CLAUDE_CLI_NOTICE_ID);
        };

        showNotice({
          id: CLAUDE_CLI_NOTICE_ID,
          sticky: true,
          tone: 'info',
          title: 'Claude CLI update available',
          lines: [
            <span key="claude-cli-version">
              {status.installedVersion
                ? `v${status.installedVersion} → v${latest}`
                : `Update to v${latest}`}
              <ClaudeCliWhyTooltip />
            </span>,
          ],
          actions: [
            {
              label: 'Update',
              primary: true,
              onClick: () => {
                handledDismiss = true;
                void runUpdate(claudeSubscriptionCredentialId, latest);
              },
            },
            {
              label: 'Dismiss',
              quiet: true,
              onClick: () => dismissWith({dismissedVersion: latest}),
              menu: [
                {
                  label: 'Hide for 7 days',
                  onClick: () =>
                    dismissWith({snoozeUntil: Date.now() + SNOOZE_7_DAYS_MS}),
                },
                {
                  label: 'Hide for 30 days',
                  onClick: () =>
                    dismissWith({snoozeUntil: Date.now() + SNOOZE_30_DAYS_MS}),
                },
                {
                  label: 'Never show again',
                  onClick: () => dismissWith({neverShow: true}),
                },
              ],
            },
          ],
          onDismiss: () => {
            if (!handledDismiss) {
              saveNoticePreference({dismissedVersion: latest});
            }
          },
        });
      })
      .catch(() => {
        // Non-fatal: version check fails quietly when offline.
      });

    return () => {
      cancelled = true;
    };
  }, [local, claudeSubscriptionCredentialId]);
}
