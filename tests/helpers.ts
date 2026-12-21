import type { CoreAdapter } from '../src/types.js';

export interface FakeCoreRecorder {
  readonly core: CoreAdapter;
  readonly outputs: Record<string, string>;
  readonly states: Record<string, string>;
  readonly secrets: string[];
  readonly infos: string[];
  readonly notices: string[];
  readonly warnings: string[];
  readonly errors: string[];
  readonly failed: string[];
}

export function createFakeCore(
  inputs: Record<string, string> = {},
  initialStates: Record<string, string> = {},
): FakeCoreRecorder {
  const outputs: Record<string, string> = {};
  const states: Record<string, string> = { ...initialStates };
  const secrets: string[] = [];
  const infos: string[] = [];
  const notices: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const failed: string[] = [];

  const core: CoreAdapter = {
    getInput: (name) => inputs[name] ?? '',
    setOutput: (name, value) => {
      outputs[name] = value;
    },
    setSecret: (secret) => {
      secrets.push(secret);
    },
    saveState: (name, value) => {
      states[name] = value;
    },
    getState: (name) => states[name] ?? '',
    info: (message) => {
      infos.push(message);
    },
    notice: (message) => {
      notices.push(message);
    },
    warning: (message) => {
      warnings.push(message);
    },
    error: (message) => {
      errors.push(message);
    },
    setFailed: (message) => {
      failed.push(message);
    },
  };

  return { core, outputs, states, secrets, infos, notices, warnings, errors, failed };
}
