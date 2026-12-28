import type {ApprovalPolicy, NetworkAccess} from '@n8n-werk/protocol';

import {ChipSelect} from '@/components/chip-select';
import {NETWORK_OPTIONS, POLICIES} from '@/features/settings';

/** What a picker that can follow a setting from elsewhere offers first: e.g. "App's (Ask first)". */
interface Inherit<T> {
  /** Whose setting it follows, e.g. "App's". */
  label: string;
  /** What that setting is now, shown in brackets and as the icon. */
  value: T;
}

const policyOf = (v: ApprovalPolicy) =>
  POLICIES.find(p => p.value === v) ?? POLICIES[0]!;

const networkOf = (v: NetworkAccess) =>
  NETWORK_OPTIONS.find(n => n.value === v) ?? NETWORK_OPTIONS[0]!;

/**
 * The approvals picker of the composer, used everywhere approvals are chosen. With `inherit`, it offers "follow
 * that setting" first and reports it as null.
 */
export function ApprovalsPicker({
  value,
  onChange,
  heading = "How should Boxy's actions be approved?",
  inherit,
  iconOnly,
  align = 'start',
}: {
  /** Null only with `inherit`: following that setting. */
  value: ApprovalPolicy | null;
  onChange: (value: ApprovalPolicy | null) => void;
  heading?: string;
  inherit?: Inherit<ApprovalPolicy>;
  /** Only the icon on the trigger, as in the composer's footer. */
  iconOnly?: boolean;
  align?: 'start' | 'end';
}) {
  const shown = policyOf(value ?? inherit?.value ?? 'ask');

  return (
    <ChipSelect
      icon={<shown.icon size={12} />}
      iconOnly={iconOnly}
      align={align}
      tooltip={iconOnly ? 'Approvals' : undefined}
      label={
        value === null && inherit
          ? `${inherit.label} (${shown.label})`
          : shown.label
      }
      value={value ?? ''}
      aria-label="Approval policy"
      heading={heading}
      onValueChange={v => onChange(v ? (v as ApprovalPolicy) : null)}
      options={[
        ...(inherit
          ? [
              {
                value: '',
                label: `${inherit.label} (${policyOf(inherit.value).label})`,
                description: 'Follows it when it changes.',
                icon: (() => {
                  const P = policyOf(inherit.value);

                  return <P.icon size={12} />;
                })(),
              },
            ]
          : []),
        ...POLICIES.map(p => ({
          value: p.value,
          label: p.label,
          description: p.detail,
          danger: p.value === 'yolo',
          icon: <p.icon size={12} />,
        })),
      ]}
    />
  );
}

/**
 * The network picker of the composer, used everywhere command network access is chosen. With `inherit`, it offers
 * "follow that setting" first and reports it as null.
 */
export function NetworkPicker({
  value,
  onChange,
  heading = 'Internet access for commands',
  inherit,
  iconOnly,
  align = 'start',
}: {
  /** Null only with `inherit`: following that setting. */
  value: NetworkAccess | null;
  onChange: (value: NetworkAccess | null) => void;
  heading?: string;
  inherit?: Inherit<NetworkAccess>;
  iconOnly?: boolean;
  align?: 'start' | 'end';
}) {
  const shown = networkOf(value ?? inherit?.value ?? 'off');

  return (
    <ChipSelect
      icon={<shown.icon size={12} />}
      iconOnly={iconOnly}
      align={align}
      tooltip={iconOnly ? 'Network' : undefined}
      label={
        value === null && inherit
          ? `${inherit.label} (${shown.label})`
          : shown.label
      }
      value={value ?? ''}
      aria-label="Network for commands"
      heading={heading}
      onValueChange={v => onChange(v ? (v as NetworkAccess) : null)}
      options={[
        ...(inherit
          ? [
              {
                value: '',
                label: `${inherit.label} (${networkOf(inherit.value).label})`,
                description: 'Follows it when it changes.',
                singleLineDescription: true,
                icon: (() => {
                  const N = networkOf(inherit.value);

                  return <N.icon size={12} />;
                })(),
              },
            ]
          : []),
        ...NETWORK_OPTIONS.map(n => ({
          value: n.value,
          label: n.label,
          description: n.detail,
          singleLineDescription: true,
          icon: <n.icon size={12} />,
        })),
      ]}
    />
  );
}
