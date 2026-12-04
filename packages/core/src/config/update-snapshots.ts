/** The `updateSnapshots` config key and `--update-snapshots [mode]`: which stored screenshots a run writes. */

import { ConfigurationError } from '../internal/errors.ts';
import type { UpdateSnapshotsMode } from '../types.ts';
import { describeValue } from './validate.ts';

export const UPDATE_SNAPSHOTS_MODES: readonly UpdateSnapshotsMode[] = ['all', 'changed', 'missing', 'none'];

/** Whether `value` names an update mode. */
export function isUpdateSnapshotsMode(value: unknown): value is UpdateSnapshotsMode {
  return (UPDATE_SNAPSHOTS_MODES as readonly unknown[]).includes(value);
}

/**
 * The run's update mode: the flag over the config, else `missing`, or `none`
 * in CI, whose checkout is thrown away. The config value is checked with or
 * without the flag.
 */
export function resolveUpdateSnapshots(configured: unknown, flag: unknown, ci: boolean): UpdateSnapshotsMode {
  const fromConfig = mode(configured, 'updateSnapshots');
  return mode(flag, '--update-snapshots') ?? fromConfig ?? (ci ? 'none' : 'missing');
}

/** A present value that is not a mode is a config error naming the key or the flag. */
function mode(value: unknown, label: string): UpdateSnapshotsMode | undefined {
  if (value === undefined || isUpdateSnapshotsMode(value)) return value;
  throw new ConfigurationError('INVALID_CONFIG', `${label} must be one of ${UPDATE_SNAPSHOTS_MODES.join(', ')}, got ${describeValue(value)}`);
}
